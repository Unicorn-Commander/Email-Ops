import { randomUUID } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';

/**
 * EO-UNSUB-S1: recipient_opt_outs is workspace-scoped. A runtime connection
 * resolved into workspace A must not see B's opt-outs and must not write
 * opt-out rows into B, even though the table is fence-able only by the
 * Postgres RLS policy (S1 has no service-level list or remove method yet:
 * migration and pure rule only). Copies the shape of the ISO-EO-9
 * suppressions.cross-tenant spec, exercised as the NOBYPASSRLS runtime role
 * the way the other RLS integration specs do it.
 *
 * Guards under test:
 *   - ENABLE + FORCE ROW LEVEL SECURITY + the workspace_isolation policy on
 *     recipient_opt_outs: a workspace A read never contains B's rows and a
 *     workspace A write never lands in B (the RLS policy rejects it with
 *     "new row violates row-level security policy"); the positive control is
 *     an A-scoped create of A's own row, which succeeds.
 *   - A no-GUC read returns zero rows (fail-closed): the policy predicate
 *     current_workspace_id() is NULL outside a workspace context.
 *   - The normalized-email CHECK (M1) refuses untrimmed / upper case inserts.
 *   - The additive columns read back their defaults: a pre-migration shaped
 *     email_messages row (inserted with no category) comes back UNSPECIFIED,
 *     and an agent_send_kits / unsubscribe_tokens row comes back PRODUCT.
 */
describe('RecipientOptOut RLS + category defaults (EO-UNSUB-S1, Postgres)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });
  const A = randomUUID();
  const B = randomUUID();

  beforeAll(async () => {
    await prisma.$connect();
    for (const id of [A, B]) {
      await prisma.workspace.create({
        data: { id, slug: id, displayName: 'Unsubscribe S1 workspace' },
      });
    }
  });

  afterAll(async () => {
    try {
      await prisma.recipientOptOut.deleteMany({ where: { workspaceId: { in: [A, B] } } });
      await prisma.emailMessage.deleteMany({ where: { workspaceId: { in: [A, B] } } });
      await prisma.agentSendKit.deleteMany({ where: { workspaceId: { in: [A, B] } } });
      await prisma.unsubscribeToken.deleteMany({ where: { workspaceId: { in: [A, B] } } });
      await prisma.workspace.deleteMany({ where: { id: { in: [A, B] } } });
    } finally {
      await prisma.$disconnect();
    }
  });

  // Seed/cleanup use the administrator connection. Every assertion about row
  // access runs as the real NOBYPASSRLS runtime role in a local transaction.
  function asRuntime<T>(
    workspace: string | null,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ) {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL ROLE email_ops_app`;
      expect(
        await tx.$queryRaw`
          SELECT current_user AS role, rolsuper, rolbypassrls
          FROM pg_roles WHERE rolname = current_user
        `,
      ).toEqual([{ role: 'email_ops_app', rolsuper: false, rolbypassrls: false }]);
      await tx.$executeRaw`SELECT set_config('app.current_workspace', ${workspace ?? ''}, true)`;
      return fn(tx);
    });
  }

  it('enables and forces RLS and grants runtime DML plus reporting SELECT', async () => {
    const [security] = await prisma.$queryRaw<
      { relrowsecurity: boolean; relforcerowsecurity: boolean; runtime: boolean; reporting: boolean }[]
    >`
      SELECT relrowsecurity, relforcerowsecurity,
        has_table_privilege('email_ops_app', oid, 'SELECT')
          AND has_table_privilege('email_ops_app', oid, 'INSERT')
          AND has_table_privilege('email_ops_app', oid, 'UPDATE')
          AND has_table_privilege('email_ops_app', oid, 'DELETE') AS runtime,
        has_table_privilege('email_ops_ro', oid, 'SELECT') AS reporting
      FROM pg_class WHERE oid = 'recipient_opt_outs'::regclass
    `;
    expect(security).toEqual({
      relrowsecurity: true,
      relforcerowsecurity: true,
      runtime: true,
      reporting: true,
    });
  });

  it('A never sees B opt-outs; an A-scoped write never lands in B', async () => {
    const onlyInB = `b-${randomUUID().slice(0, 8)}@uns1.test`;
    const [seeded] = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO "recipient_opt_outs"
        ("id", "workspaceId", "email", "category", "source", "createdAt")
      VALUES (gen_random_uuid(), ${B}, ${onlyInB}, 'PRODUCT', 'one-click', now())
      RETURNING "id"
    `;

    const listA = await asRuntime(A, (tx) => tx.recipientOptOut.findMany());
    expect(listA.map((v) => v.email)).not.toContain(onlyInB);
    const listB = await asRuntime(B, (tx) => tx.recipientOptOut.findMany());
    expect(listB.map((v) => v.email)).toContain(onlyInB);

    // A workspace A write of B's address is rejected by the RLS policy WITH
    // CHECK clause: the row cannot be written into another workspace.
    await expect(
      asRuntime(A, (tx) =>
        tx.recipientOptOut.create({
          data: { workspaceId: B, email: onlyInB, category: 'PRODUCT', source: 'one-click' },
        }),
      ),
    ).rejects.toThrow('new row violates row-level security policy');

    // Positive control: an A-scoped create of A's own row succeeds, so the
    // refusal above is the workspace fence, not a broken insert.
    const ownEmail = `a-${randomUUID().slice(0, 8)}@uns1.test`;
    const own = await asRuntime(A, (tx) =>
      tx.recipientOptOut.create({
        data: { workspaceId: A, email: ownEmail, category: 'PRODUCT', source: 'one-click' },
      }),
    );
    expect(own.email).toBe(ownEmail);
    await asRuntime(A, (tx) => tx.recipientOptOut.delete({ where: { id: own.id } }));
    await prisma.$executeRaw`DELETE FROM "recipient_opt_outs" WHERE "id" = ${seeded.id}`;
  });

  it('the normalized-email CHECK refuses untrimmed / upper case inserts (M1)', async () => {
    // As the NOBYPASSRLS runtime role inside workspace A: a stored opt-out
    // email must already be normalized (lower case, no surrounding blanks),
    // so the unique key stays one row per address per workspace.
    const upper = `Reader@Example.test`;
    await expect(
      asRuntime(A, (tx) =>
        tx.recipientOptOut.create({
          data: { workspaceId: A, email: upper, category: 'PRODUCT', source: 'one-click' },
        }),
      ),
    ).rejects.toThrow('recipient_opt_outs_email_normalized_check');

    const blanked = `  reader-blank@example.test  `;
    await expect(
      asRuntime(A, (tx) =>
        tx.recipientOptOut.create({
          data: { workspaceId: A, email: blanked, category: 'PRODUCT', source: 'one-click' },
        }),
      ),
    ).rejects.toThrow('recipient_opt_outs_email_normalized_check');

    // The normalized form is accepted: the S3 writer normalizes before insert.
    const lower = `reader@example.test`;
    const own = await asRuntime(A, (tx) =>
      tx.recipientOptOut.create({
        data: { workspaceId: A, email: lower, category: 'PRODUCT', source: 'one-click' },
      }),
    );
    expect(own.email).toBe(lower);
    await asRuntime(A, (tx) => tx.recipientOptOut.delete({ where: { id: own.id } }));
  });

  it('a no-GUC read of recipient_opt_outs returns zero rows (fail-closed)', async () => {
    await asRuntime(null, async (tx) => {
      expect(await tx.$queryRaw`SELECT current_workspace_id() AS workspace`).toEqual([
        { workspace: null },
      ]);
      expect(await tx.recipientOptOut.findMany()).toEqual([]);
    });
  });

  it('a pre-migration email_messages row reads back category UNSPECIFIED', async () => {
    // Insert the exact pre-migration column set (no category, no
    // categorySource): the additive NOT NULL DEFAULT must fill in.
    const [row] = await prisma.$queryRaw<
      { category: string; categorySource: string | null }[]
    >`INSERT INTO "email_messages"
        (id, "workspaceId", mode, status, direction, "toAddress", "updatedAt")
      VALUES (gen_random_uuid(), ${A}, 'SEND', 'QUEUED', 'SENT', 'legacy@example.com', now())
      RETURNING "category", "categorySource"`;
    expect(row.category).toBe('UNSPECIFIED');
    expect(row.categorySource).toBeNull();
  });

  it('agent_send_kits and unsubscribe_tokens rows read back category PRODUCT', async () => {
    const [kit] = await prisma.$queryRaw<{ category: string }[]>`INSERT INTO "agent_send_kits"
        ("kitId", "workspaceId", "state", title, "templateSha256", "bodyTemplate",
         "placeholderRules", "optionalLines", subjects, recipients, "recipientHashes",
         "fromAddress", "capPerDay", "expiresAt")
      VALUES (gen_random_uuid(), ${B}, 'APPROVED', 'fictional kit', 'fictional-sha', 'fictional body',
         '{}'::jsonb, '{}'::jsonb, ARRAY['fictional subject'], ARRAY['kit@example.com'],
         ARRAY['fictional-hash'], 'sender@example.com', 1, now() + interval '1 day')
      RETURNING "category"`;
    expect(kit.category).toBe('PRODUCT');

    const [token] = await prisma.$queryRaw<{ category: string }[]>`INSERT INTO "unsubscribe_tokens"
        (id, "workspaceId", "tokenHash", email)
      VALUES (gen_random_uuid(), ${B}, ${`fictional-token-hash-${randomUUID()}`}, 'token@example.com')
      RETURNING "category"`;
    expect(token.category).toBe('PRODUCT');
  });
});
