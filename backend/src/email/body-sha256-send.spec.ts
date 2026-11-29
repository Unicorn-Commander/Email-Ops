import { createHash } from 'crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  AgentInboxKind,
  AgentInboxState,
  EmailMessageStatus,
  EmailMode,
} from '@prisma/client';
import { EmailService } from './email.service';

const WS = 'fictional-workspace';
const UID = 'fictional-reviewer';
const DRAFT = 'Hello from the staged draft.\n';
const hash = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex');

function pendingItem() {
  return {
    id: 'item-1',
    workspaceId: WS,
    messageId: 'message-1',
    kind: AgentInboxKind.EMAIL,
    approvalTier: 'MAILBOX_OWNER',
    approvalReason: null as string | null,
    state: AgentInboxState.PENDING,
    draftedBy: 'desk-agent',
    summary: 'Staged',
    payload: { sends_at: '2030-01-01T00:00:00.000Z' } as Record<string, unknown> | null,
    bodySha256: hash(DRAFT) as string | null,
    message: {
      id: 'message-1',
      workspaceId: WS,
      mailboxAccountId: null as string | null,
      kitId: null,
      sendAt: null as Date | null,
      sendAttempts: 0,
      sendFailureReason: null as string | null,
      fromAddress: 'sender@example.com',
      toAddress: 'reader@example.com',
      toAddresses: ['reader@example.com'],
      ccAddresses: [] as string[],
      bccAddresses: [] as string[],
      subject: 'Staged',
      body: DRAFT,
      bodyHtml: null,
      attachments: null,
      mode: EmailMode.DRAFT,
      status: EmailMessageStatus.PENDING_APPROVAL as EmailMessageStatus,
      outboundMessageId: '<staged@example.com>',
      createdAt: new Date('2026-11-01T12:00:00.000Z'),
    },
  };
}

function harness(item = pendingItem()) {
  const tx = {
    mailboxAccount: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    user: { findFirst: jest.fn().mockResolvedValue(null) },
    mailDomain: { findMany: jest.fn().mockResolvedValue([]) },
    trustedCorrespondent: { findMany: jest.fn().mockResolvedValue([]) },
    agentSendKit: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    emailMessage: {
      update: jest.fn().mockImplementation(({ data }) => Object.assign(item.message, data)),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    },
    agentInboxItem: {
      findFirst: jest.fn().mockResolvedValue(item),
      findMany: jest.fn().mockResolvedValue([item]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockImplementation(({ data }) => Object.assign(item, data)),
    },
    agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    withWorkspace: jest.fn(async (_ws: string, _uid: string, fn: (value: unknown) => unknown) =>
      fn(tx),
    ),
  } as any;
  const service = new EmailService(prisma, {} as never, {} as never, {} as never);
  const send = jest.spyOn(service as any, 'callEngine').mockResolvedValue({
    accepted: true,
    providerMessageId: 'fictional-provider-message',
    threadId: null,
    lane: 'test',
    reason: null,
  });
  jest.spyOn(service as any, 'stampSendResult').mockResolvedValue(item.message);
  jest.spyOn(service as any, 'reconcileMirroredDraft').mockResolvedValue(undefined);
  jest.spyOn(service as any, 'recordAction').mockResolvedValue(undefined);
  return { item, tx, service, send };
}

describe('staged body hash at send', () => {
  it('refuses the send and marks it when the stored body no longer matches the staged hash', async () => {
    const { item, service, send } = harness();
    item.message.body = 'Tampered body that was not staged.';

    try {
      await service.approveAgentInboxItem(WS, UID, item.id, { note: null, trustRecipients: false });
      throw new Error('expected refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        reason: 'body_sha256_mismatch',
      });
    }

    expect(send).not.toHaveBeenCalled();
    expect(item.message.status).toBe(EmailMessageStatus.FAILED);
    expect(item.message.sendFailureReason).toBe('body_sha256_mismatch');
    expect(item.message.sendAt).toBeNull();
    expect(item.message.sendAttempts).toBe(3);
    expect(item.approvalReason).toBe('body_sha256_mismatch');
    expect(item.payload?.sends_at).toBeUndefined();
  });

  it('still sends when the stored body matches the staged hash', async () => {
    const { service, send } = harness();
    await service.approveAgentInboxItem(WS, UID, 'item-1', { note: null, trustRecipients: false });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('refuses a human edit when the stored body was already changed', async () => {
    const { item, service, send } = harness();
    item.message.body = 'Tampered before the approver edited it.';
    await expect(
      service.approveAgentInboxItem(WS, UID, item.id, {
        note: null,
        trustRecipients: false,
        approvedBody: 'A deliberate replacement.',
      }),
    ).rejects.toMatchObject({ response: { reason: 'body_sha256_mismatch' } });
    expect(send).not.toHaveBeenCalled();
  });

  it('updates the staged hash when a human defers an intentional edit of a matching body', async () => {
    const { item, service, send } = harness();
    const edited = 'Hello from the staged draft, confirmed.\n';
    const sendAt = new Date(Date.now() + 15 * 60_000);
    await service.approveAgentInboxItem(WS, UID, item.id, {
      note: null,
      trustRecipients: false,
      approvedBody: edited,
      sendAt,
    });
    expect(send).not.toHaveBeenCalled();
    expect(item.message.body).toBe(edited);
    expect(item.bodySha256).toBe(hash(edited));
  });

  it('refuses a bulk approve of a tampered body without scheduling it', async () => {
    const { item, service, send } = harness();
    item.message.body = 'Tampered bulk body.';
    const result = await service.bulkApproveAgentInboxItems(WS, UID, [item.id], null, false, false);
    expect(result.items).toEqual([
      expect.objectContaining({
        item_id: item.id,
        status: 'refused',
        reason: 'body_sha256_mismatch',
      }),
    ]);
    expect(send).not.toHaveBeenCalled();
    expect(item.message.status).toBe(EmailMessageStatus.FAILED);
    expect(item.message.sendFailureReason).toBe('body_sha256_mismatch');
  });

  it('skips the check when the staged row has no body hash', async () => {
    const item = pendingItem();
    item.bodySha256 = null;
    item.message.body = 'Legacy body with no hash.';
    const { service, send } = harness(item);
    await service.approveAgentInboxItem(WS, UID, item.id, { note: null, trustRecipients: false });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('ERR-EO-2: an engine throw stores a fixed reason, never the raw upstream message', async () => {
    const { item, service, send } = harness();
    send.mockRejectedValue(new Error('connect ECONNREFUSED db-01.internal:5432 SECRET-TOKEN-abc'));
    const stamp = jest.spyOn(service as any, 'stampSendResult').mockResolvedValue(item.message);
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

    await expect(
      service.approveAgentInboxItem(WS, UID, 'item-1', { note: null, trustRecipients: false }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // The persisted send result carries the fixed category, not the raw message.
    const stamped = stamp.mock.calls.map((c) => c[2]).find((r: any) => r && 'reason' in r) as any;
    expect(stamped.reason).toBe('engine_send_failed');
    expect(JSON.stringify(stamped)).not.toContain('db-01.internal');
    expect(JSON.stringify(stamped)).not.toContain('SECRET-TOKEN-abc');
    // The raw detail went to the log (truncated), never to the stored reason.
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('engine threw');
    expect(logged).toContain('db-01.internal');
  });
});
