/**
 * EO-STATUS-GUARD-1 (OPT) on REAL Postgres: expireSendKitOnRead claims the
 * lazy PROPOSED/APPROVED → EXPIRED flip conditionally.
 *
 *   - an expired kit materializes as EXPIRED on read (expiredFromState keeps
 *     the state it expired from) — the lazy-expiry behavior;
 *   - a read racing a concurrent REJECTION must NOT clobber it: the claim
 *     (state IN [PROPOSED, APPROVED] + still past expiry) matches 0 rows and
 *     the fresh row (REJECTED, with its metadata) is returned — the unguarded
 *     bare update would have flipped the rejected kit to EXPIRED with a stale
 *     expiredFromState.
 *
 *   - a read whose kit row is DELETED between the read and the claim reports
 *     the EXPIRED view this read was going to produce — never the pre-expiry
 *     row, which would claim a state the kit no longer has (reviewer P3-3).
 *
 * Deterministic: a SELECT ... FOR UPDATE barrier pins the kit row while the
 * claim UPDATE parks on the lock, then commits the competing rejection.
 * Fictional data only.
 */
import { randomUUID } from 'crypto';
import { AgentSendKitState, MailboxOwnerKind, MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from './email.service';

describe('expireSendKitOnRead conditional claim (EO-STATUS-GUARD-1 OPT, real Postgres)', () => {
  let prisma: PrismaService;
  let service: EmailService;
  let user: User;
  const workspaceId = randomUUID();
  const ucUid = `sg1-kit-${randomUUID()}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    user = await prisma.user.create({
      data: {
        id: randomUUID(),
        keycloakId: ucUid,
        email: `sg1-kit-${randomUUID()}@example.com`,
        username: `sg1-kit-${randomUUID()}`,
      },
    });
    await prisma.workspace.create({
      data: { id: workspaceId, slug: `sg1-kit-${workspaceId}`, displayName: 'SG1 kit fixture' },
    });
    await prisma.membership.create({
      data: {
        userKey: ucUid,
        workspaceId,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
      },
    });
    service = new EmailService(prisma, {} as never, {} as never, {} as never);
  });

  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: workspaceId } }); // cascades kits
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  });

  async function kitFixture(state: AgentSendKitState, expiresAt: Date): Promise<string> {
    const mailbox = await prisma.mailboxAccount.create({
      data: {
        workspaceId,
        emailAddress: `sg1-agent-${randomUUID()}@example.com`,
        provider: 'james',
        kind: 'james',
        ownerKind: MailboxOwnerKind.AGENT,
      },
    });
    const kitId = `kit-sg1-${randomUUID()}`;
    await prisma.agentSendKit.create({
      data: {
        kitId,
        workspaceId,
        state,
        title: 'Fictional send kit',
        proposedBy: ucUid,
        proposedAt: new Date(),
        templateSha256: 'a'.repeat(64),
        bodyTemplate: 'Fictional body {{name}}',
        placeholderRules: {},
        optionalLines: [],
        subjects: ['Fictional subject'],
        recipients: [],
        recipientHashes: [],
        fromAddress: mailbox.emailAddress,
        capPerDay: 10,
        expiresAt,
      },
    });
    return kitId;
  }

  it('an expired kit materializes as EXPIRED on read (expiredFromState kept)', async () => {
    const kitId = await kitFixture(AgentSendKitState.APPROVED, new Date(Date.now() - 60_000));

    const view = await service.getSendKit(workspaceId, ucUid, kitId);

    expect(view).not.toBeNull();
    expect(view?.state).toBe(AgentSendKitState.EXPIRED);

    const row = await prisma.agentSendKit.findUnique({ where: { kitId } });
    expect(row?.state).toBe(AgentSendKitState.EXPIRED);
    expect(row?.expiredFromState).toBe(AgentSendKitState.APPROVED);
  });

  it('a read racing a concurrent rejection never clobbers REJECTED', async () => {
    const kitId = await kitFixture(AgentSendKitState.PROPOSED, new Date(Date.now() - 60_000));
    const rival = `sg1-kit-rival-${randomUUID()}`;

    // Barrier: pin the kit row; while the claim UPDATE is parked on this lock,
    // commit the competing rejection and release.
    let lockHeld!: () => void;
    const lockHeldAt = new Promise<void>((resolve) => (lockHeld = resolve));
    const barrier = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "kitId" FROM "agent_send_kits" WHERE "kitId" = ${kitId} FOR UPDATE`;
        lockHeld();
        await new Promise((resolve) => setTimeout(resolve, 400));
        await tx.agentSendKit.update({
          where: { kitId },
          data: {
            state: AgentSendKitState.REJECTED,
            rejectedBy: rival,
            rejectedAt: new Date(),
          },
        });
      },
      { timeout: 15_000 },
    );

    const viewPromise = (async () => {
      await lockHeldAt; // the barrier owns the kit row lock before the read starts
      return service.getSendKit(workspaceId, ucUid, kitId);
    })();

    await barrier;
    const view = await viewPromise;

    // The fresh state is reported — the rejected kit was NOT expired.
    expect(view).not.toBeNull();
    expect(view?.state).toBe(AgentSendKitState.REJECTED);

    const row = await prisma.agentSendKit.findUnique({ where: { kitId } });
    expect(row?.state).toBe(AgentSendKitState.REJECTED);
    expect(row?.rejectedBy).toBe(rival);
    expect(row?.expiredFromState).toBeNull(); // no stale expiry attribution
  });

  it('a read whose kit row is deleted before the claim reports the EXPIRED view, never the stale row', async () => {
    const kitId = await kitFixture(AgentSendKitState.APPROVED, new Date(Date.now() - 60_000));

    // Barrier: pin the kit row; the reader's initial read sees the APPROVED
    // row, and while its claim UPDATE parks on this lock we delete the kit and
    // release.
    let lockHeld!: () => void;
    const lockHeldAt = new Promise<void>((resolve) => (lockHeld = resolve));
    const barrier = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "kitId" FROM "agent_send_kits" WHERE "kitId" = ${kitId} FOR UPDATE`;
        lockHeld();
        // Let the reader's initial read complete and its claim UPDATE park.
        await new Promise((resolve) => setTimeout(resolve, 400));
        await tx.agentSendKit.delete({ where: { kitId } });
      },
      { timeout: 15_000 },
    );

    const viewPromise = (async () => {
      await lockHeldAt; // the barrier owns the kit row lock before the read starts
      return service.getSendKit(workspaceId, ucUid, kitId);
    })();

    await barrier;
    const view = await viewPromise;

    // The kit no longer exists: the read reports the terminal EXPIRED state
    // (what it was going to produce), never the stale pre-expiry row that
    // `fresh ?? row` used to hand back.
    expect(view).not.toBeNull();
    expect(view?.state).toBe(AgentSendKitState.EXPIRED);
    const row = await prisma.agentSendKit.findUnique({ where: { kitId } });
    expect(row).toBeNull();
  });
});
