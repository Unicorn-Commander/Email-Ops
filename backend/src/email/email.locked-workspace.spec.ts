import { ForbiddenException } from '@nestjs/common';
import { AgentInboxState, EmailMessageStatus } from '@prisma/client';
import { EmailService } from './email.service';

/**
 * EO-STATE-1: the compose / approve send choke point.
 *
 * A suspended / archived / deleting workspace is LOCKED: no compose leaves it
 * in EITHER mode, and a queued draft cannot be approved into the transport.
 * These specs run the REAL EmailService.composeEmail / approveAgentInboxItem
 * against a stateful fake DB (the same withWorkspace(tx) seam the other email
 * specs mock) and a mocked transport, so "no row written, transport never
 * called" is proven, not asserted.
 *
 * Fictional data only (example.test). No network, no database.
 */

const WS = '00000000-0000-4000-8000-00000000000a';
const UC_UID = 'uc-uid-fictional';
const LOCKED = ['suspended', 'archived', 'deleting'] as const;

type Row = Record<string, unknown>;

function makeFakeDb(
  workspaceStatus: string | undefined,
  opts: { handoffStatus?: string } = {},
) {
  const emailMessages: Row[] = [];
  const agentInboxItems: Row[] = [];
  let msgSeq = 0;
  let itemSeq = 0;

  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, want]) => {
      if (want && typeof want === 'object' && 'in' in (want as Record<string, unknown>)) {
        return ((want as { in: unknown[] }).in as unknown[]).includes(row[key]);
      }
      return row[key] === want;
    });

  const tx: any = {
    user: { findFirst: jest.fn().mockResolvedValue(null) },
    membership: { findUnique: jest.fn().mockResolvedValue(null) },
    workspace: {
      findUnique: jest.fn().mockResolvedValue({
        agentsPaused: false,
        approvalKeywords: null,
        // The real Workspace.status is a non-null enum; undefined only models a
        // legacy double that never set it (treated as active by the gate).
        ...(workspaceStatus === undefined ? {} : { status: workspaceStatus }),
      }),
    },
    agent: { findFirst: jest.fn().mockResolvedValue(null) },
    mailboxAccount: {
      findMany: jest.fn(async ({ where }: { where?: Row }) =>
        [
          {
            id: 'mb-1',
            workspaceId: WS,
            emailAddress: 'desk@example.test',
            isDefault: true,
            active: true,
            ownerKind: 'SHARED',
            ownerKey: null,
            provider: 'stalwart',
          },
        ].filter((m) => matches(m, where ?? {})),
      ),
      findFirst: jest.fn(async ({ where }: { where?: Row }) =>
        [
          {
            id: 'mb-1',
            workspaceId: WS,
            emailAddress: 'desk@example.test',
            isDefault: true,
            active: true,
            ownerKind: 'SHARED',
            ownerKey: null,
            provider: 'stalwart',
          },
        ].find((m) => matches(m, where ?? {})),
      ),
    },
    emailMessage: {
      findUnique: jest.fn(async ({ where }: { where: Row }) => {
        const key = where.workspaceId_externalSource_externalRef as Row | undefined;
        if (key) {
          return (
            emailMessages.find(
              (r) =>
                r.workspaceId === key.workspaceId &&
                r.externalSource === key.externalSource &&
                r.externalRef === key.externalRef,
            ) ?? null
          );
        }
        if (where.id) return emailMessages.find((r) => r.id === where.id) ?? null;
        return null;
      }),
      create: jest.fn(async ({ data }: { data: Row }) => {
        const row: Row = {
          id: `msg-${++msgSeq}`,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          threadId: null,
          providerMessageId: null,
          sentAt: null,
          ...data,
        };
        emailMessages.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const row = emailMessages.find((r) => r.id === where.id);
        if (row) {
          for (const [key, value] of Object.entries(data)) {
            const inc = (value as { increment?: number } | null)?.increment;
            row[key] =
              typeof inc === 'number' ? ((row[key] as number) ?? 0) + inc : value;
          }
        }
        return row;
      }),
    },
    agentInboxItem: {
      create: jest.fn(async ({ data }: { data: Row }) => {
        const msg = emailMessages.find((m) => m.id === data.messageId);
        const row: Row = {
          id: `item-${++itemSeq}`,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          reviewedByUcUid: null,
          approvalReason: null,
          kind: 'EMAIL',
          ...data,
          message: msg ? { ...msg } : null,
        };
        agentInboxItems.push(row);
        return { ...row };
      }),
      findFirst: jest.fn(async ({ where }: { where: Row }) => {
        const row = agentInboxItems.find((r) => matches(r, where ?? {}));
        return row ? { ...row, message: { ...(row.message ?? {}) } } : null;
      }),
      update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const row = agentInboxItems.find((r) => r.id === where.id);
        if (row) Object.assign(row, data);
        return row ? { ...row, message: { ...(row.message ?? {}) } } : null;
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const hit = agentInboxItems.filter((r) => matches(r, where ?? {}));
        hit.forEach((row) => Object.assign(row, data));
        return { count: hit.length };
      }),
    },
    mailContact: { upsert: jest.fn().mockResolvedValue({}) },
    agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
    trustedCorrespondent: { findMany: jest.fn().mockResolvedValue([]) },
    mailDomain: { findMany: jest.fn().mockResolvedValue([]) },
  };
  return { tx, emailMessages, agentInboxItems };
}

function setup(workspaceStatus: string | undefined, opts: { handoffStatus?: string } = {}) {
  const { tx, emailMessages, agentInboxItems } = makeFakeDb(workspaceStatus, opts);
  const sendCalls: Row[] = [];
  const stalwart: any = {
    isConfigured: () => true,
    send: jest.fn(async (_from: string, req: Row) => {
      sendCalls.push(req);
      return {
        accepted: true,
        providerMessageId: `prov-${sendCalls.length}`,
        threadId: req.inReplyToThreadId ?? `thread-${sendCalls.length}`,
        lane: 'stalwart',
      };
    }),
  };
  const prisma: any = {
    withWorkspace: jest.fn(async (_ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
      fn(tx),
    ),
    user: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  if (opts.handoffStatus !== undefined) {
    // The EO-STATE r2-1 hand-off re-check seam: the FOR SHARE read answers with
    // the CURRENT status (the flip: phase 1 saw workspaceStatus, the transport
    // door now sees handoffStatus).
    prisma.$queryRaw = jest.fn(async () => [{ status: opts.handoffStatus }]);
  }
  const mailProvider: any = { handles: () => false };
  const service = new EmailService(prisma, stalwart, {} as never, mailProvider as never);
  return { service, emailMessages, agentInboxItems, sendCalls, stalwart };
}

function composeInput(mode: 'send' | 'draft', ref: string) {
  return {
    contactId: null,
    toAddress: 'reader@example.test',
    subject: 'Fictional subject',
    body: 'Fictional body',
    mode,
    externalSource: 'email-ops-client',
    externalRef: ref,
  } as never;
}

describe('EO-STATE-1 composeEmail refuses a locked workspace', () => {
  it.each(LOCKED)(
    'mode=send in a %s workspace: 403 problem, no EmailMessage row, transport never called',
    async (status) => {
      const { service, emailMessages, sendCalls, stalwart } = setup(status);
      await expect(service.composeEmail(WS, UC_UID, composeInput('send', `send-${status}`))).rejects.toMatchObject(
        {
          response: expect.objectContaining({
            type: expect.stringContaining('/problems/workspace-inactive'),
            status: 403,
            workspace_status: status,
          }),
        },
      );
      expect(emailMessages).toHaveLength(0);
      expect(stalwart.send).not.toHaveBeenCalled();
      expect(sendCalls).toHaveLength(0);
    },
  );

  it.each(LOCKED)(
    'mode=draft in a %s workspace: refused too (no staged draft to approve later)',
    async (status) => {
      const { service, emailMessages, agentInboxItems, stalwart } = setup(status);
      await expect(service.composeEmail(WS, UC_UID, composeInput('draft', `draft-${status}`))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(emailMessages).toHaveLength(0);
      expect(agentInboxItems).toHaveLength(0);
      expect(stalwart.send).not.toHaveBeenCalled();
    },
  );

  it('an ACTIVE workspace still sends', async () => {
    const { service, emailMessages, sendCalls, stalwart } = setup('active');
    const result = await service.composeEmail(WS, UC_UID, composeInput('send', 'send-active'));
    expect(result.status).toBe('sent');
    expect(emailMessages.length).toBeGreaterThan(0);
    expect(stalwart.send).toHaveBeenCalledTimes(1);
    expect(sendCalls).toHaveLength(1);
  });
});

describe('EO-STATE-1 approveAgentInboxItem refuses a locked workspace', () => {
  it.each(LOCKED)(
    'approving a queued draft in a %s workspace is refused, transport never called',
    async (status) => {
      const { service, agentInboxItems, sendCalls, stalwart } = setup(status);
      // Seed a PENDING queued draft directly (a locked workspace cannot stage
      // one via compose, which is the point). The lock check runs before the
      // item is even loaded, so the draft stays PENDING and nothing is sent.
      agentInboxItems.push({
        id: 'item-seed',
        workspaceId: WS,
        state: AgentInboxState.PENDING,
        kind: 'EMAIL',
        draftedBy: null,
        approvalTier: 'MEMBER',
        reviewedByUcUid: null,
        message: {
          id: 'msg-seed',
          workspaceId: WS,
          status: EmailMessageStatus.PENDING_APPROVAL,
          toAddress: 'reader@example.test',
          subject: 'Fictional',
          body: 'Fictional',
          sendAttempts: 0,
        },
      });
      await expect(
        service.approveAgentInboxItem(WS, UC_UID, 'item-seed', { note: 'fictional' }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          type: expect.stringContaining('/problems/workspace-inactive'),
          status: 403,
          workspace_status: status,
        }),
      });
      expect(stalwart.send).not.toHaveBeenCalled();
      expect(sendCalls).toHaveLength(0);
      const item = agentInboxItems.find((r) => r.id === 'item-seed');
      expect(item?.state).toBe(AgentInboxState.PENDING);
    },
  );
});

describe('EO-STATE r2-1: a lock that lands between prepare and transport hand-off', () => {
  it('compose send: status flips to suspended after the prepare tx -> refused, transport never called, row parked FAILED workspace_inactive', async () => {
    const { service, emailMessages, sendCalls, stalwart } = setup('active', {
      handoffStatus: 'suspended',
    });
    await expect(
      service.composeEmail(WS, UC_UID, composeInput('send', 'flip-send')),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        type: expect.stringContaining('/problems/workspace-inactive'),
        status: 403,
        workspace_status: 'suspended',
      }),
    });
    expect(stalwart.send).not.toHaveBeenCalled();
    expect(sendCalls).toHaveLength(0);
    const row = emailMessages.find((r) => r.externalRef === 'flip-send');
    expect(row?.status).toBe(EmailMessageStatus.FAILED);
    expect(row?.sendFailureReason).toBe('workspace_inactive');
  });

  it('approve: status flips to suspended after the claim tx -> refused, transport never called, message parked FAILED, draft released to PENDING', async () => {
    const { service, emailMessages, agentInboxItems, sendCalls, stalwart } = setup('active', {
      handoffStatus: 'suspended',
    });
    emailMessages.push({
      id: 'msg-probe',
      workspaceId: WS,
      status: EmailMessageStatus.PENDING_APPROVAL,
      mailboxAccountId: 'mb-1',
      fromAddress: 'desk@example.test',
      toAddress: 'reader@example.test',
      toAddresses: [],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Fictional',
      body: 'Fictional',
      sendAttempts: 0,
    });
    agentInboxItems.push({
      id: 'item-probe',
      workspaceId: WS,
      state: AgentInboxState.PENDING,
      kind: 'EMAIL',
      draftedBy: null,
      approvalTier: 'MEMBER',
      reviewedByUcUid: null,
      payload: {},
      message: { ...emailMessages[0] },
    });
    await expect(
      service.approveAgentInboxItem(WS, UC_UID, 'item-probe', { note: 'fictional' }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        type: expect.stringContaining('/problems/workspace-inactive'),
        status: 403,
        workspace_status: 'suspended',
      }),
    });
    expect(stalwart.send).not.toHaveBeenCalled();
    expect(sendCalls).toHaveLength(0);
    const msg = emailMessages.find((r) => r.id === 'msg-probe');
    expect(msg?.status).toBe(EmailMessageStatus.FAILED);
    expect(msg?.sendFailureReason).toBe('workspace_inactive');
    const item = agentInboxItems.find((r) => r.id === 'item-probe');
    expect(item?.state).toBe(AgentInboxState.PENDING);
  });
});

describe('EO-STATE r2-6: idempotent retry of an existing tuple in a locked workspace', () => {
  it.each(LOCKED)(
    'a %s workspace refuses the retry with the shared 403 instead of returning the prior view',
    async (status) => {
      const { service, emailMessages, sendCalls, stalwart } = setup(status);
      // A tuple recorded while the workspace was still active.
      emailMessages.push({
        id: 'msg-prior',
        workspaceId: WS,
        externalSource: 'email-ops-client',
        externalRef: 'retry-1',
        status: EmailMessageStatus.SENT,
        mailboxAccountId: null,
        threadId: 'thread-1',
        createdAt: new Date('2026-02-01T00:00:00.000Z'),
      });
      await expect(
        service.composeEmail(WS, UC_UID, composeInput('send', 'retry-1')),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          type: expect.stringContaining('/problems/workspace-inactive'),
          status: 403,
          workspace_status: status,
        }),
      });
      expect(stalwart.send).not.toHaveBeenCalled();
      expect(sendCalls).toHaveLength(0);
      expect(emailMessages).toHaveLength(1);
    },
  );
});
