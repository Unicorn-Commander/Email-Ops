import { randomUUID } from 'crypto';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { InboundWatcherService } from './inbound-watcher.service';

/**
 * EO168-R2-P2-1 on real Postgres: inbound_processed_messages is a tenant
 * table. The watcher's claim runs as the NOBYPASSRLS runtime role
 * (email_ops_app), not the harness superuser: a missing grant would make the
 * claim throw 42501 and stop every mailbox, and a missing policy would let one
 * workspace see another's claim rows.
 */
describe('inbound_processed_messages RLS + grants (integration)', () => {
  const ws = randomUUID();
  const otherWs = randomUUID();
  let admin: PrismaService;
  let runtime: PrismaService;
  let mailboxId: string;
  let otherMailboxId: string;

  /** withWorkspace, but every transaction drops to the runtime role first. */
  class RuntimeRolePrisma extends PrismaService {
    override withWorkspace<T>(
      workspaceId: string,
      ucUid: string | null | undefined,
      fn: Parameters<PrismaService['withWorkspace']>[2],
      options?: Parameters<PrismaService['withWorkspace']>[3],
    ): Promise<T> {
      return super.withWorkspace(
        workspaceId,
        ucUid,
        async (tx) => {
          await tx.$executeRaw`SET LOCAL ROLE email_ops_app`;
          return (fn as (t: typeof tx) => Promise<T>)(tx);
        },
        options,
      );
    }
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    admin = new PrismaService();
    runtime = new RuntimeRolePrisma();
    await admin.$connect();
    await runtime.$connect();
    for (const id of [ws, otherWs]) {
      await admin.workspace.create({ data: { id, slug: `inbrls-${id.slice(0, 8)}`, displayName: 'Inbound RLS' } });
    }
    const mk = (workspaceId: string) =>
      admin.mailboxAccount.create({
        data: {
          workspaceId,
          emailAddress: `agent-${workspaceId.slice(0, 8)}@example.com`,
          ownerKind: 'AGENT',
          provider: 'stalwart',
        },
      });
    mailboxId = (await mk(ws)).id;
    otherMailboxId = (await mk(otherWs)).id;
    await admin.inboundProcessedMessage.create({
      data: { workspaceId: otherWs, mailboxId: otherMailboxId, messageKey: 'id:other-1' },
    });
  });

  afterAll(async () => {
    try {
      await admin.inboundProcessedMessage.deleteMany({ where: { workspaceId: { in: [ws, otherWs] } } });
      await admin.mailboxAccount.deleteMany({ where: { workspaceId: { in: [ws, otherWs] } } });
      await admin.workspace.deleteMany({ where: { id: { in: [ws, otherWs] } } });
    } finally {
      await runtime.$disconnect();
      await admin.$disconnect();
    }
  });

  it('enables and forces RLS and grants runtime DML plus reporting SELECT', async () => {
    const [row] = await admin.$queryRaw<
      { relrowsecurity: boolean; relforcerowsecurity: boolean; runtime: boolean; reporting: boolean }[]
    >`
      SELECT relrowsecurity, relforcerowsecurity,
        has_table_privilege('email_ops_app', oid, 'SELECT')
          AND has_table_privilege('email_ops_app', oid, 'INSERT')
          AND has_table_privilege('email_ops_app', oid, 'UPDATE')
          AND has_table_privilege('email_ops_app', oid, 'DELETE') AS runtime,
        has_table_privilege('email_ops_ro', oid, 'SELECT') AS reporting
      FROM pg_class WHERE oid = 'inbound_processed_messages'::regclass
    `;
    expect(row).toEqual({ relrowsecurity: true, relforcerowsecurity: true, runtime: true, reporting: true });
  });

  it('the watcher claims a message as email_ops_app, and another workspace row is invisible', async () => {
    const svc = new InboundWatcherService(runtime, {} as never, {} as never, {} as never, {} as never, {} as never);
    const mb = await admin.mailboxAccount.findUniqueOrThrow({ where: { id: mailboxId } });
    const claim = (svc as unknown as {
      claimMessage: (m: unknown, k: string) => Promise<{ state: string }>;
    }).claimMessage.bind(svc);

    // EO-168-G-1: the claim result now also carries the attempt count the
    // rules-apply backoff is derived from.
    expect(await claim(mb, 'id:m1')).toEqual({ state: 'claimed', rulesDone: false, attempts: 1 });
    // A second claim of the same key reads the row back through the policy.
    expect(await claim(mb, 'id:m1')).toEqual({ state: 'busy' });

    const seen = await runtime.withWorkspace(ws, 'spec', async (tx) => {
      const [who] = await tx.$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
      expect(who.role).toBe('email_ops_app');
      return tx.inboundProcessedMessage.findMany({ select: { messageKey: true, workspaceId: true } });
    });
    expect(seen).toEqual([{ messageKey: 'id:m1', workspaceId: ws }]);

    // The other workspace's row exists (admin view) but not to this workspace.
    expect(await admin.inboundProcessedMessage.count({ where: { mailboxId: otherMailboxId } })).toBe(1);
    const leaked = await runtime.withWorkspace(ws, 'spec', (tx) =>
      tx.inboundProcessedMessage.findMany({ where: { mailboxId: otherMailboxId } }),
    );
    expect(leaked).toEqual([]);
    // And a write into the other workspace is refused by WITH CHECK.
    await expect(
      runtime.withWorkspace(ws, 'spec', (tx) =>
        tx.inboundProcessedMessage.create({
          data: { workspaceId: otherWs, mailboxId: otherMailboxId, messageKey: 'id:forged' },
        }),
      ),
    ).rejects.toThrow();
  });
});
