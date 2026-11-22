import { ForbiddenException } from '@nestjs/common';
import { AgentInboxKind, AgentInboxState } from '@prisma/client';
import { AgentInboxController } from './agent-inbox.controller';
import { EmailService } from '../email/email.service';

/**
 * REST approve must treat a PAT as an agent principal even when
 * EXTERNAL_IMAP_SEND_ENABLED is off. Otherwise the caller can approve its own
 * staged external draft with no standing approval and no kit.
 */
describe('REST approve agent principal', () => {
  const previousSend = process.env.EXTERNAL_IMAP_SEND_ENABLED;
  const workspaceId = 'ws-fictional';
  const body = 'Hello from a staged draft.';
  const message = {
    id: 'message-1',
    workspaceId,
    mailboxAccountId: 'mailbox-1',
    status: 'PENDING_APPROVAL',
    fromAddress: 'team@example.com',
    toAddress: 'pilot@example.com',
    toAddresses: ['pilot@example.com'],
    ccAddresses: [],
    bccAddresses: [],
    subject: 'Staged',
    body,
    bodyHtml: null,
    attachments: [],
    sendAt: null,
    kitId: null,
    outboundMessageId: '<staged@example.com>',
    externalSource: 'desk-agent',
    mode: 'DRAFT',
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
  };
  const item = {
    id: 'item-1',
    workspaceId,
    messageId: message.id,
    kind: AgentInboxKind.EMAIL,
    state: AgentInboxState.PENDING,
    approvalTier: 'MAILBOX_OWNER',
    draftedBy: 'desk-agent',
    summary: 'Staged external draft',
    payload: null,
    bodySha256: null,
    message,
  };

  beforeEach(() => {
    delete process.env.EXTERNAL_IMAP_SEND_ENABLED;
  });

  afterEach(() => {
    if (previousSend === undefined) delete process.env.EXTERNAL_IMAP_SEND_ENABLED;
    else process.env.EXTERNAL_IMAP_SEND_ENABLED = previousSend;
  });

  function harness() {
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      user: { findFirst: jest.fn().mockResolvedValue(null) },
      mailboxAccount: {
        findMany: jest.fn().mockResolvedValue([{ id: 'mailbox-1', ownerKind: 'SHARED' }]),
        findFirst: jest.fn().mockResolvedValue({
          id: 'mailbox-1',
          emailAddress: 'team@example.com',
          ownerKind: 'SHARED',
          displayName: 'Team',
        }),
      },
      agentInboxItem: {
        findFirst: jest.fn().mockResolvedValue(item),
        findMany: jest.fn().mockResolvedValue([item]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({ ...item, state: AgentInboxState.APPROVED }),
      },
      mailDomain: { findMany: jest.fn().mockResolvedValue([]) },
      trustedCorrespondent: { findMany: jest.fn().mockResolvedValue([]) },
      agentSendKit: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      emailMessage: {
        update: jest.fn().mockResolvedValue(message),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const prisma: any = {
      withWorkspace: jest.fn((_workspace: string, _uid: string, fn: (value: unknown) => unknown) =>
        fn(tx),
      ),
    };
    const service = new EmailService(prisma, {} as never, {} as never, {} as never);
    const engine = jest.spyOn(service as any, 'callEngine').mockResolvedValue({
      accepted: true,
      providerMessageId: 'provider-1',
      threadId: null,
      lane: 'test',
      reason: null,
    });
    jest.spyOn(service as any, 'stampSendResult').mockResolvedValue(message);
    jest.spyOn(service as any, 'reconcileMirroredDraft').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'recordAction').mockResolvedValue(undefined);
    const controller = new AgentInboxController(service, {
      assertCanReviewInbox: jest.fn().mockResolvedValue(undefined),
    } as any);
    const pat = {
      id: 'pat-user',
      __ucUid: 'fictional-pat',
      __entitlements: ['email-ops'],
      __humanSession: true,
      __patAuth: {
        id: 'pat-row-1',
        scopes: ['agent-inbox:approve'],
        expiresAt: null,
        revokedAt: null,
      },
    };
    return { controller, engine, pat, tx };
  }

  it('refuses a PAT approving its own staged external draft without a standing approval or kit', async () => {
    const { controller, engine, pat } = harness();
    try {
      await controller.approve(workspaceId, pat as any, item.id, {});
      throw new Error('expected refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({ reason: 'kit_missing' });
    }
    expect(engine).not.toHaveBeenCalled();
  });

  it('refuses the same PAT on bulk approve without scheduling delivery', async () => {
    const { controller, engine, pat, tx } = harness();
    const result = await controller.bulkApprove(workspaceId, pat as any, { item_ids: [item.id] });
    expect(result.items).toEqual([
      expect.objectContaining({ item_id: item.id, status: 'refused', reason: 'kit_missing' }),
    ]);
    expect(engine).not.toHaveBeenCalled();
    expect(tx.agentInboxItem.updateMany).not.toHaveBeenCalled();
  });
});
