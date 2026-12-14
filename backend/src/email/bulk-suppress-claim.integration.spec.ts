/**
 * EO-STATUS-GUARD-1 (S4) on REAL Postgres: bulkApproveAgentInboxItems'
 * suppression hold claims the draft conditionally.
 *
 *   - the hold (sendAt → null + summary/payload/approvalReason rewrite) must
 *     only land while the item is STILL PENDING and the message still
 *     pre-send; a concurrent approve that claimed the draft in the meantime
 *     wins: the hold is skipped, nothing is clobbered (message keeps its
 *     post-approval status, the item keeps its APPROVED state and clean
 *     summary), and the per-item result reports the ACTUAL state
 *     ('already_approved') instead of the stale 'refused'.
 *
 * Deterministic: the fake suppression store commits the competing approve
 * (item APPROVED + message QUEUED) while the hold lookup is "in flight", so
 * the guarded updateMany deterministically matches 0 rows. A bare update on
 * main would stamp the hold over the approved draft. Fictional data only.
 */
import { randomUUID } from 'crypto';
import {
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

describe('bulkApprove suppression hold claim (EO-STATUS-GUARD-1 S4, real Postgres)', () => {
  let prisma: PrismaService;
  let user: User;
  const workspaceId = randomUUID();
  const ucUid = `sg1-bulk-${randomUUID()}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    user = await prisma.user.create({
      data: {
        id: randomUUID(),
        keycloakId: ucUid,
        email: `sg1-bulk-${randomUUID()}@example.com`,
        username: `sg1-bulk-${randomUUID()}`,
      },
    });
    await prisma.workspace.create({
      data: { id: workspaceId, slug: `sg1-bulk-${workspaceId}`, displayName: 'SG1 bulk fixture' },
    });
    await prisma.membership.create({
      data: {
        userKey: ucUid,
        workspaceId,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
      },
    });
  });

  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: workspaceId } }); // cascades
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  });

  async function scheduledEmailFixture(): Promise<{ itemId: string; messageId: string }> {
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
        sendAt: new Date(Date.now() + 3_600_000),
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

  it('hold skips a concurrently approved draft: no clobber, truthful already_approved', async () => {
    const { itemId, messageId } = await scheduledEmailFixture();

    // Barrier: the suppression lookup "runs" while a racing approve commits
    // (item APPROVED, message QUEUED). The hold's claims must then miss.
    const suppressions = {
      findSuppressedInTx: jest.fn(async () => {
        await prisma.agentInboxItem.update({
          where: { id: itemId },
          data: {
            state: AgentInboxState.APPROVED,
            reviewedByUcUid: ucUid,
            reviewedAt: new Date(),
          },
        });
        await prisma.emailMessage.update({
          where: { id: messageId },
          data: { status: EmailMessageStatus.QUEUED, sendAt: null },
        });
        return { id: 'supp-1', workspaceId, email: 'lead@example.com' } as never;
      }),
    };
    const service = new EmailService(
      prisma,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      suppressions as never,
    );

    const result = await service.bulkApproveAgentInboxItems(workspaceId, ucUid, [itemId]);
    const entry = result.items.find((e) => e.item_id === itemId);

    // Truthful per-item result: the racing approve won, so this is
    // 'already_approved' — not the stale 'refused' the pre-race read implied.
    expect(entry).toBeDefined();
    expect(entry?.status).toBe('already_approved');

    // No clobber: the approved draft keeps its state, summary, and the message
    // keeps its post-approval status (the hold never landed).
    const item = await prisma.agentInboxItem.findUnique({ where: { id: itemId } });
    expect(item?.state).toBe(AgentInboxState.APPROVED);
    expect(item?.approvalReason).toBeNull();
    expect(item?.summary).not.toContain('refused');

    const message = await prisma.emailMessage.findUnique({ where: { id: messageId } });
    expect(message?.status).toBe(EmailMessageStatus.QUEUED);
  });

  it('hold lands on a still-pending draft: refused/suppressed, sendAt cleared', async () => {
    const { itemId, messageId } = await scheduledEmailFixture();

    const suppressions = { findSuppressedInTx: jest.fn(async () => 'lead@example.com') };
    const service = new EmailService(
      prisma,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      suppressions as never,
    );

    const result = await service.bulkApproveAgentInboxItems(workspaceId, ucUid, [itemId]);
    const entry = result.items.find((e) => e.item_id === itemId);
    expect(entry?.status).toBe('refused');

    // The hold applied: the draft stays PENDING, marked as recipient-suppressed,
    // and its schedule was cleared.
    const item = await prisma.agentInboxItem.findUnique({ where: { id: itemId } });
    expect(item?.state).toBe(AgentInboxState.PENDING);
    expect(item?.approvalReason).toBe('recipient_suppressed');
    const message = await prisma.emailMessage.findUnique({ where: { id: messageId } });
    expect(message?.sendAt).toBeNull();
    expect(message?.status).toBe(EmailMessageStatus.PENDING_APPROVAL);
  });
});
