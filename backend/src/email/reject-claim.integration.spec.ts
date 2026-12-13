/**
 * EO-STATUS-GUARD-1 (S1) on REAL Postgres: rejectAgentInboxItem claims
 * PENDING → REJECTED conditionally, the same way the approve path claims.
 *
 *   - two concurrent rejects of the same PENDING draft: the loser either 409s
 *     (lost the claim) or reads the winner's REJECTED row and returns it
 *     idempotently — BOTH are valid answers for the same logical event; the
 *     guard's invariants are that the row ends REJECTED, exactly ONE REJECTED
 *     audit row is recorded (a bare flip on main would flip twice and audit
 *     twice), and any rejection is a ConflictException;
 *   - a reject whose read saw PENDING but whose claim lost to a concurrent
 *     approve (item APPROVED + message QUEUED) 409s and must NOT clobber the
 *     winner: the message stays QUEUED, the item stays APPROVED, no audit.
 *
 * The second scenario pins the row with SELECT ... FOR UPDATE so the reject's
 * claim UPDATE parks on the lock while the competing approve commits —
 * deterministic, no timing luck. Fictional example.com data only.
 */
import { randomUUID } from 'crypto';
import { ConflictException } from '@nestjs/common';
import {
  AgentActionKind,
  AgentInboxKind,
  AgentInboxState,
  EmailMessageStatus,
  MailboxOwnerKind,
  MembershipStatus,
  User,
  WorkspaceRole,
} from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from './email.service';

describe('rejectAgentInboxItem conditional claim (EO-STATUS-GUARD-1 S1, real Postgres)', () => {
  let prisma: PrismaService;
  let service: EmailService;
  let user: User;
  const workspaceId = randomUUID();
  const ucUid = `sg1-reject-${randomUUID()}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    user = await prisma.user.create({
      data: {
        id: randomUUID(),
        keycloakId: ucUid,
        email: `sg1-reject-${randomUUID()}@example.com`,
        username: `sg1-reject-${randomUUID()}`,
      },
    });
    await prisma.workspace.create({
      data: { id: workspaceId, slug: `sg1-reject-${workspaceId}`, displayName: 'SG1 reject fixture' },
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
    await prisma.workspace.delete({ where: { id: workspaceId } }); // cascades items/messages
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  });

  async function noticeItem(): Promise<string> {
    const row = await prisma.agentInboxItem.create({
      data: {
        workspaceId,
        kind: AgentInboxKind.NOTICE,
        draftedBy: 'fictional-notice-agent',
        summary: 'Fictional notice',
        payload: {},
      },
    });
    return row.id;
  }

  async function emailFixture(): Promise<{ itemId: string; messageId: string }> {
    const mailbox = await prisma.mailboxAccount.create({
      data: {
        workspaceId,
        emailAddress: `sg1-agent-${randomUUID()}@example.com`,
        provider: 'james',
        kind: 'james',
        ownerKind: MailboxOwnerKind.AGENT,
      },
    });
    const message = await prisma.emailMessage.create({
      data: {
        workspaceId,
        mailboxAccountId: mailbox.id,
        mode: 'SEND',
        status: EmailMessageStatus.PENDING_APPROVAL,
        direction: 'SENT',
        fromAddress: mailbox.emailAddress,
        toAddress: 'lead@example.com',
        subject: 'Fictional draft',
        body: 'Fictional body',
        threadId: `sg1-thread-${randomUUID()}`,
      },
    });
    const item = await prisma.agentInboxItem.create({
      data: {
        workspaceId,
        kind: AgentInboxKind.EMAIL,
        messageId: message.id,
        draftedBy: 'fictional-email-agent',
        summary: 'Fictional draft',
        payload: {},
      },
    });
    return { itemId: item.id, messageId: message.id };
  }

  it('two concurrent rejects: row REJECTED, exactly ONE REJECTED audit, loser never clobbers', async () => {
    const itemId = await noticeItem();

    const results = await Promise.allSettled([
      service.rejectAgentInboxItem(workspaceId, ucUid, itemId, 'note-a'),
      service.rejectAgentInboxItem(workspaceId, ucUid, itemId, 'note-b'),
    ]);

    // Timing decides the loser's answer — its read lands before or after the
    // winner commits: it either 409s (lost the claim) or reads the winner's
    // REJECTED row and returns it idempotently. Both are valid for the same
    // logical event, so assert the invariants instead of the split (the
    // old "exactly one 409" assertion raced: a loser whose read saw the
    // committed REJECTED row took the idempotent early return).
    const rejected = results.filter((r) => r.status === 'rejected');
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(ConflictException);
      expect((r.reason as Error).message).toBe('This approval is no longer pending.');
    }
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);

    const row = await prisma.agentInboxItem.findUnique({ where: { id: itemId } });
    expect(row?.state).toBe(AgentInboxState.REJECTED);
    expect(row?.reviewedByUcUid).toBe(ucUid);

    // Exactly ONE REJECTED audit row (the loser never records an audit).
    const audits = await prisma.agentActionEvent.findMany({
      where: { workspaceId, kind: AgentActionKind.REJECTED },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toBe('Fictional notice');
  });

  it('a reject that lost its claim to a concurrent approve 409s and never clobbers the winner', async () => {
    const { itemId, messageId } = await emailFixture();

    // Barrier: pin the item row, then — while the reject's claim UPDATE is
    // parked on this lock — commit the competing approve (item APPROVED,
    // message QUEUED) and release.
    let lockHeld!: () => void;
    const lockHeldAt = new Promise<void>((resolve) => (lockHeld = resolve));
    const barrier = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "agent_inbox_items" WHERE id = ${itemId} FOR UPDATE`;
        lockHeld();
        // Let the reject reach (and park on) its claim UPDATE.
        await new Promise((resolve) => setTimeout(resolve, 400));
        await tx.agentInboxItem.update({
          where: { id: itemId },
          data: { state: AgentInboxState.APPROVED },
        });
        await tx.emailMessage.update({
          where: { id: messageId },
          data: { status: EmailMessageStatus.QUEUED },
        });
      },
      { timeout: 15_000 },
    );

    const rejectPromise = (async () => {
      await lockHeldAt; // the barrier owns the item row lock before the reject starts
      return service.rejectAgentInboxItem(workspaceId, ucUid, itemId, 'late reject');
    })();

    await barrier;

    await expect(rejectPromise).rejects.toThrow(ConflictException);
    await expect(rejectPromise).rejects.toThrow('This approval is no longer pending.');

    // The winner's result is intact: the queued message was NOT marked REJECTED
    // and the item was NOT re-flipped to REJECTED.
    const message = await prisma.emailMessage.findUnique({ where: { id: messageId } });
    expect(message?.status).toBe(EmailMessageStatus.QUEUED);
    const row = await prisma.agentInboxItem.findUnique({ where: { id: itemId } });
    expect(row?.state).toBe(AgentInboxState.APPROVED);
    const audits = await prisma.agentActionEvent.findMany({
      where: { workspaceId, kind: AgentActionKind.REJECTED, messageId },
    });
    expect(audits).toHaveLength(0);
  });
});
