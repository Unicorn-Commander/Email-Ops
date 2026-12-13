import { createHash } from 'crypto';
import { ConflictException } from '@nestjs/common';
import {
  AgentInboxKind,
  AgentInboxState,
  EmailMode,
  EmailMessageStatus,
  Prisma,
} from '@prisma/client';
import { MailboxOwnerKind } from '@prisma/client';
import { EmailService } from '../email/email.service';
import { AgentInboxController } from './agent-inbox.controller';

/**
 * Agent-inbox approve: the send-once contract of the human-in-the-loop SEND.
 *
 * The approve flow lives in EmailService.approveAgentInboxItem (phase 1 claims
 * the staged draft inside a withWorkspace tx, phase 2 hands the draft to the
 * mail engine via callEngine, phase 3 stamps the message SENT). Both the REST
 * front door (AgentInboxController.approve) and the MCP tool delegate to it,
 * so this spec pins the service itself:
 *
 *   (1) approving a pending draft queues delivery exactly once and marks the
 *       item approved + the message sent;
 *   (2) approving the same item again (double click / retry) is a no-op that
 *       returns the current approved/sent state and never re-sends;
 *   (3) two concurrent approves of the same item send once: one claims the
 *       PENDING row and the other returns its current state;
 *   (4) a failed send restores PENDING so a later approval can retry;
 *   (5) rejecting an approved item is refused (non-pending no-op) and the
 *       message stays SENT: a reject can never unsend;
 *   (6) a caller from another workspace cannot approve the item: the
 *       workspaceId fence makes it resolve to null (-> 404 at the controller)
 *       and no send leaves.
 *
 * Mocks are the same seams the sibling specs use: the PrismaService (a
 * simulated withWorkspace over in-memory rows, the DB layer) and callEngine
 * (the transport seam the engine/provider sits behind). The approve service
 * under test is real: every other service is unused for this item's paths.
 * Fictional people and hosts (example.com) only; no network, no live engine.
 */

const WS_A = '0190a000-7e57-7000-8000-00000000a101';
const WS_B = '0190a000-7e57-7000-8000-00000000a102';
const UID_A = 'kc-sub-reviewer-a';
const UID_B = 'kc-sub-reviewer-b';

const DRAFT = 'Hello Ada,\r\nYour Tuesday appointment is confirmed.\n';
const hash = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex');

function makeRow(
  itemId: string,
  workspaceId: string,
  opts: { state?: AgentInboxState; messageStatus?: EmailMessageStatus } = {},
) {
  return {
    id: itemId,
    workspaceId,
    messageId: `message-${itemId}`,
    kind: AgentInboxKind.EMAIL,
    approvalTier: 'MAILBOX_OWNER',
    approvalReason: null,
    state: opts.state ?? AgentInboxState.PENDING,
    draftedBy: 'fictional-agent',
    summary: 'Appointment confirmation',
    payload: null as Prisma.JsonValue,
    bodySha256: hash(DRAFT),
    sentBodySha256: null,
    editedBeforeSend: null,
    factualCorrection: null,
    reviewedByUcUid: null,
    reviewedAt: null,
    reviewNote: null,
    createdAt: new Date('2026-11-01T12:00:00.000Z'),
    message: {
      id: `message-${itemId}`,
      workspaceId,
      mailboxAccountId: null,
      kitId: null,
      sendAt: null as Date | null,
      threadId: null,
      status: opts.messageStatus ?? EmailMessageStatus.PENDING_APPROVAL,
      mode: EmailMode.DRAFT,
      direction: 'SENT',
      externalSource: null,
      externalRef: null,
      fromAddress: 'reviewer-a@example.com',
      toAddress: 'ada@example.com',
      toAddresses: ['ada@example.com'],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Appointment confirmation',
      body: DRAFT,
      preview: null,
      bodyHtml: null,
      attachments: null,
      inReplyToThreadId: null,
      providerMessageId: null,
      outboundMessageId: '<stable@example.com>',
      sendAttempts: 0,
      sendFailureReason: null as string | null,
      sentAt: null,
      createdAt: new Date('2026-11-01T12:00:00.000Z'),
    },
  };
}

function harness(rows: ReturnType<typeof makeRow>[]) {
  // Simulated DB: the withWorkspace tx resolves against the in-memory rows.
  // findFirst honors the workspaceId predicate (the tenant fence), so a row in
  // another workspace is invisible here exactly as it is under RLS.
  const tx = {
    membership: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    user: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    mailboxAccount: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    agentSendKit: { findMany: jest.fn().mockResolvedValue([]) },
    emailMessage: {
      updateMany: jest.fn().mockImplementation(({ where, data }) => {
        const row = rows.find(
          (r) => r.message.id === where.id && r.workspaceId === where.workspaceId,
        );
        if (!row || row.message.status !== where.status) return Promise.resolve({ count: 0 });
        const previousAttempts = row.message.sendAttempts;
        Object.assign(row.message, data);
        if (typeof data.sendAttempts === 'object') row.message.sendAttempts = previousAttempts + 1;
        return Promise.resolve({ count: 1 });
      }),
      findUnique: jest.fn().mockImplementation(({ where }) => Promise.resolve(rows.find((r) => r.message.id === where.id)?.message ?? null)),
      update: jest
        .fn()
        .mockImplementation(
          ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            const row = rows.find((r) => r.message.id === where.id);
            if (!row) return Promise.resolve(null);
            const previousAttempts = row.message.sendAttempts;
            Object.assign(row.message, data);
            if (typeof data.sendAttempts === 'object') row.message.sendAttempts = previousAttempts + 1;
            return Promise.resolve(row.message);
          },
        ),
    },
    agentInboxItem: {
      updateMany: jest.fn().mockImplementation(({ where, data }) => {
        const row = rows.find((r) => r.id === where.id && r.workspaceId === where.workspaceId);
        if (!row || row.state !== where.state) return Promise.resolve({ count: 0 });
        Object.assign(row, data);
        return Promise.resolve({ count: 1 });
      }),
      findFirst: jest
        .fn()
        .mockImplementation(({ where }: { where: { id?: string; workspaceId?: string } }) =>
          Promise.resolve(
            (() => {
              const row = rows.find(
                (r) =>
                  (!where.id || r.id === where.id) &&
                  (!where.workspaceId || r.workspaceId === where.workspaceId),
              );
              return row ? { ...row, message: { ...row.message } } : null;
            })(),
          ),
        ),
      update: jest
        .fn()
        .mockImplementation(
          ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
            const row = rows.find((r) => r.id === where.id);
            if (!row) return Promise.resolve(null);
            Object.assign(row, data);
            return Promise.resolve(row);
          },
        ),
    },
    agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    withWorkspace: jest.fn((_ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
      Promise.resolve().then(() => fn(tx)),
    ),
  } as unknown as ConstructorParameters<typeof EmailService>[0];
  const service = new EmailService(prisma, {} as never, {} as never, {} as never);
  const engine = jest.fn<
    Promise<{
      accepted: boolean;
      providerMessageId: string | null;
      threadId: string | null;
      lane: string | null;
      reason: string | null;
    }>,
    [unknown, unknown]
  >(async (_mailbox, _req) => ({
    accepted: true,
    providerMessageId: 'fictional-provider-message',
    threadId: 'fictional-thread',
    lane: 'fictional',
    reason: null,
  }));
  (service as unknown as { callEngine: unknown }).callEngine = engine;
  return { rows, tx, service, engine, prisma };
}

describe('agent-inbox approve: sends exactly once (service-level)', () => {
  it('approving a pending draft queues delivery exactly once and marks it approved + sent', async () => {
    const { rows, tx, service, engine } = harness([makeRow('item-1', WS_A)]);

    const out = await service.approveAgentInboxItem(WS_A, UID_A, 'item-1', { note: 'lgtm', trustRecipients: false });

    expect(engine).toHaveBeenCalledTimes(1);
    expect(engine).toHaveBeenCalledWith(
      null,
      expect.objectContaining({
        fromAddress: 'reviewer-a@example.com',
        toAddress: 'ada@example.com',
        subject: 'Appointment confirmation',
        body: DRAFT,
      }),
    );
    expect(rows[0]).toMatchObject({
      state: AgentInboxState.APPROVED,
      reviewedByUcUid: UID_A,
      reviewNote: 'lgtm',
    });
    expect(rows[0].message).toMatchObject({
      status: EmailMessageStatus.SENT,
      providerMessageId: 'fictional-provider-message',
    });
    expect(out).toMatchObject({
      inbox: expect.objectContaining({ state: 'approved', review_note: 'lgtm' }),
      message: expect.objectContaining({ status: 'sent' }),
    });
    expect(tx.agentInboxItem.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.agentInboxItem.update).toHaveBeenCalledTimes(1);
    expect(tx.agentActionEvent.create).toHaveBeenCalledTimes(1);
  });

  it('approving the same approved item again is a no-op: no second send, current state returned', async () => {
    const { rows, service, engine } = harness([makeRow('item-1', WS_A)]);

    const first = await service.approveAgentInboxItem(WS_A, UID_A, 'item-1', { note: 'lgtm', trustRecipients: false });
    expect(engine).toHaveBeenCalledTimes(1);

    const second = await service.approveAgentInboxItem(WS_A, UID_A, 'item-1', {
      note: 'double click',
      trustRecipients: false,
    });
    expect(engine).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second).toMatchObject({
      inbox: expect.objectContaining({ state: 'approved', review_note: 'lgtm' }),
      message: expect.objectContaining({ status: 'sent' }),
    });
  });

  it('two concurrent approves claim once and enter the send lane once', async () => {
    const { rows, tx, service, engine } = harness([makeRow('item-1', WS_A)]);
    const read = tx.agentInboxItem.findFirst.getMockImplementation()!;
    let reads = 0;
    let releaseReads!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    tx.agentInboxItem.findFirst.mockImplementation(async (args: unknown) => {
      const snapshot = await read(args);
      if (++reads <= 2) {
        if (reads === 2) releaseReads();
        await bothRead;
      }
      return snapshot;
    });
    let releaseSend!: () => void;
    let enteredSend!: () => void;
    const parked = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enteredSend = resolve;
    });
    engine.mockImplementation(async () => {
      enteredSend();
      await parked;
      return {
        accepted: true,
        providerMessageId: 'fictional-provider-message',
        threadId: 'fictional-thread',
        lane: 'fictional',
        reason: null,
      };
    });

    const calls = [
      service.approveAgentInboxItem(WS_A, UID_A, 'item-1'),
      service.approveAgentInboxItem(WS_A, UID_A, 'item-1'),
    ];
    await entered;
    const loser = await Promise.race(calls);
    expect(loser).toMatchObject({
      inbox: expect.objectContaining({ state: 'approved' }),
      message: expect.objectContaining({ status: 'queued' }),
    });
    expect(engine).toHaveBeenCalledTimes(1);
    releaseSend();
    const results = await Promise.all(calls);
    expect(tx.agentInboxItem.updateMany).toHaveBeenCalledTimes(2);
    expect(results).toHaveLength(2);
    expect(engine).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ state: AgentInboxState.APPROVED });
  }, 15000);

  it('a failed send restores the claim so approval can be retried', async () => {
    const { rows, service, engine } = harness([makeRow('item-1', WS_A)]);
    engine.mockResolvedValueOnce({
      accepted: false,
      providerMessageId: null,
      threadId: null,
      lane: 'fictional',
      reason: 'Fictional send failure',
    });
    await expect(service.approveAgentInboxItem(WS_A, UID_A, 'item-1')).rejects.toThrow(
      'Fictional send failure',
    );
    expect(rows[0].state).toBe(AgentInboxState.PENDING);
    expect(rows[0].message.status).toBe(EmailMessageStatus.FAILED);
    const retry = await service.approveAgentInboxItem(WS_A, UID_A, 'item-1');
    expect(engine).toHaveBeenCalledTimes(2);
    expect(retry).toMatchObject({ message: expect.objectContaining({ status: 'sent' }) });
  });

  it('a thrown engine error requires explicit confirmation before retry', async () => {
    const { rows, service, engine } = harness([makeRow('item-1', WS_A)]);
    engine.mockRejectedValueOnce(new Error('Fictional engine error'));
    await expect(service.approveAgentInboxItem(WS_A, UID_A, 'item-1')).rejects.toThrow('may have been sent');
    expect(rows[0].state).toBe(AgentInboxState.PENDING);
    expect(rows[0].message.status).toBe(EmailMessageStatus.UNKNOWN_OUTCOME);
    await expect(service.approveAgentInboxItem(WS_A, UID_A, 'item-1')).rejects.toThrow('Check Sent');
    expect(engine).toHaveBeenCalledTimes(1);
    await service.approveAgentInboxItem(WS_A, UID_A, 'item-1', {
      note: null,
      trustRecipients: false,
      agentPrincipal: false,
      confirmUnknownOutcome: true,
    });
    expect(engine).toHaveBeenCalledTimes(2);
    expect(engine.mock.calls[0][1]).toMatchObject({ headers: expect.arrayContaining([{ name: 'Message-ID', value: '<stable@example.com>' }]) });
    expect(engine.mock.calls[1][1]).toMatchObject({ headers: expect.arrayContaining([{ name: 'Message-ID', value: '<stable@example.com>' }]) });
  });

  it('two workers send a due scheduled approval only once', async () => {
    const row = makeRow('item-1', WS_A, { state: AgentInboxState.APPROVED });
    row.message.sendAt = new Date('2026-11-01T12:00:00.000Z');
    row.payload = { sends_at: row.message.sendAt.toISOString() };
    const { service, engine } = harness([row]);
    let releaseSend!: () => void;
    let enteredSend!: () => void;
    const parked = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enteredSend = resolve;
    });
    engine.mockImplementation(async () => {
      enteredSend();
      await parked;
      return {
        accepted: true,
        providerMessageId: 'fictional-provider-message',
        threadId: 'fictional-thread',
        lane: 'fictional',
        reason: null,
      };
    });

    const first = service.approveAgentInboxItem(WS_A, UID_A, row.id);
    await entered;
    const second = await service.approveAgentInboxItem(WS_A, UID_A, row.id);
    expect(second?.message?.status).toBe('queued');
    releaseSend();
    await first;
    expect(engine).toHaveBeenCalledTimes(1);
    expect(row.message.status).toBe(EmailMessageStatus.SENT);
  });

  it('retries a clean scheduled failure at 5 and 15 minutes, then stops after three attempts', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-12T12:00:00Z'));
    try {
      const row = makeRow('scheduled', WS_A, { state: AgentInboxState.APPROVED });
      row.message.sendAt = new Date('2026-11-12T11:59:00Z');
      row.payload = { sends_at: row.message.sendAt.toISOString() };
      const { service, engine } = harness([row]);
      engine.mockResolvedValue({ accepted: false, providerMessageId: null, threadId: null,
        lane: 'fictional', reason: 'Rejected before submission' });
      for (const [attempt, delay] of [[1, 5], [2, 15], [3, 0]]) {
        await expect(service.approveAgentInboxItem(WS_A, UID_A, row.id)).rejects.toThrow('Rejected before submission');
        expect(row.message.sendAttempts).toBe(attempt);
        expect(row.message.status).toBe(EmailMessageStatus.FAILED);
        if (delay) {
          expect(row.message.sendAt?.getTime()).toBe(Date.now() + delay * 60_000);
          jest.advanceTimersByTime(delay * 60_000);
        }
      }
      expect(row.state).toBe(AgentInboxState.PENDING);
      expect(engine).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('backs off a deferred pending draft after a clean failure', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-12T12:00:00Z'));
    try {
      const row = makeRow('deferred', WS_A);
      row.message.sendAt = new Date('2026-11-12T11:59:00Z');
      row.payload = { sends_at: row.message.sendAt.toISOString() };
      const { service, engine } = harness([row]);
      engine.mockResolvedValue({ accepted: false, providerMessageId: null, threadId: null,
        lane: 'fictional', reason: 'Rejected before submission' });

      await expect(service.approveAgentInboxItem(WS_A, UID_A, row.id)).rejects.toThrow('Rejected before submission');
      expect(row.state).toBe(AgentInboxState.APPROVED);
      expect(row.message.status).toBe(EmailMessageStatus.FAILED);
      expect(row.message.sendAttempts).toBe(1);
      expect(row.message.sendAt?.getTime()).toBe(Date.now() + 5 * 60_000);
      expect(row.payload).toMatchObject({ sends_at: row.message.sendAt?.toISOString() });
      await service.approveAgentInboxItem(WS_A, UID_A, row.id);
      expect(engine).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejecting an approved item does not unsend: refused with a 409, message stays sent', async () => {
    const { rows, service, engine } = harness([makeRow('item-1', WS_A)]);

    await service.approveAgentInboxItem(WS_A, UID_A, 'item-1', { note: 'lgtm', trustRecipients: false });
    expect(engine).toHaveBeenCalledTimes(1);
    expect(rows[0].message).toMatchObject({ status: EmailMessageStatus.SENT });

    // A reject that lost the race to the approve must not report success over
    // an APPROVED draft (P3-1): it conflicts, and the sent message is untouched.
    await expect(
      service.rejectAgentInboxItem(WS_A, UID_A, 'item-1', 'second thoughts'),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(engine).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ state: AgentInboxState.APPROVED, reviewNote: 'lgtm' });
    expect(rows[0].message).toMatchObject({
      status: EmailMessageStatus.SENT,
      providerMessageId: 'fictional-provider-message',
    });
  });

  it('a caller from another workspace cannot approve the item: no send, no state change', async () => {
    const { rows, service, engine } = harness([makeRow('item-1', WS_A)]);

    const out = await service.approveAgentInboxItem(WS_B, UID_B, 'item-1');

    expect(out).toBeNull();
    expect(engine).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({
      state: AgentInboxState.PENDING,
      reviewedByUcUid: null,
    });
    expect(rows[0].message).toMatchObject({ status: EmailMessageStatus.PENDING_APPROVAL });

    const rejectOut = await service.rejectAgentInboxItem(WS_B, UID_B, 'item-1');
    expect(rejectOut).toBeNull();
    expect(rows[0]).toMatchObject({ state: AgentInboxState.PENDING });
  });
});

describe('agent-inbox approve: the REST front door (controller over the real service)', () => {
  const savedEnv = process.env.UC_ENTITLEMENT_MODE;
  beforeAll(() => {
    process.env.UC_ENTITLEMENT_MODE = 'enforce';
  });
  afterAll(() => {
    process.env.UC_ENTITLEMENT_MODE = savedEnv;
  });

  const userA = { __humanSession: true, __ucUid: UID_A, __entitlements: ['email-ops'], __workspaceClaim: WS_A } as never;
  const userB = { __humanSession: true, __ucUid: UID_B, __entitlements: ['email-ops'], __workspaceClaim: WS_B } as never;

  function controllerFor(rows: ReturnType<typeof makeRow>[]) {
    const { service, engine } = harness(rows);
    const controller = new AgentInboxController(service, {
      assertCanReviewInbox: jest.fn().mockResolvedValue(WS_A),
    } as never);
    return { controller, service, engine };
  }

  it('approves with send_at, then recovers the due send with the same Message-ID', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-12T12:00:00Z'));
    try {
      const row = makeRow('scheduled-recovery', WS_A);
      const { controller, service, engine } = controllerFor([row]);
      const sendAt = new Date(Date.now() + 60_000);

      await controller.approve(WS_A, userA, row.id, { send_at: sendAt.toISOString() });
      expect(engine).not.toHaveBeenCalled();
      expect(row.state).toBe(AgentInboxState.APPROVED);
      expect(row.message.sendAt).toEqual(sendAt);
      expect(row.payload).toMatchObject({ sends_at: sendAt.toISOString() });

      jest.advanceTimersByTime(60_000);
      engine.mockRejectedValueOnce(new Error('Fictional timeout after submit'));
      await expect(service.approveAgentInboxItem(WS_A, UID_A, row.id)).rejects.toThrow('may have been sent');
      expect(row.message.status).toBe(EmailMessageStatus.UNKNOWN_OUTCOME);
      await expect(service.approveAgentInboxItem(WS_A, UID_A, row.id)).rejects.toThrow('Check Sent');
      expect(engine).toHaveBeenCalledTimes(1);

      await controller.approve(WS_A, userA, row.id, { confirmUnknownOutcome: true });
      expect(row.message.status).toBe(EmailMessageStatus.SENT);
      expect(engine).toHaveBeenCalledTimes(2);
      for (const [, request] of engine.mock.calls) {
        expect(request).toMatchObject({
          headers: [{ name: 'Message-ID', value: row.message.outboundMessageId }],
        });
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('approve: the controller 200s with the approved item and the message queued to the send lane once', async () => {
    const rows = [makeRow('item-1', WS_A)];
    const { controller, engine } = controllerFor(rows);

    const out = await controller.approve(WS_A, userA, 'item-1', { note: 'lgtm' });

    expect(engine).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ state: AgentInboxState.APPROVED });
    expect(rows[0].message).toMatchObject({ status: EmailMessageStatus.SENT });
    expect(out).toMatchObject({
      inbox: expect.objectContaining({ state: 'approved' }),
      message: expect.objectContaining({ status: 'sent' }),
    });
  });

  it('approve twice: the second call returns the current approved state, the engine is called once in total', async () => {
    const rows = [makeRow('item-1', WS_A)];
    const { controller, engine } = controllerFor(rows);

    const first = await controller.approve(WS_A, userA, 'item-1', {});
    const second = await controller.approve(WS_A, userA, 'item-1', {});

    expect(engine).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(second).toMatchObject({ inbox: expect.objectContaining({ state: 'approved' }) });
  });

  it('approve from another workspace: 404 before any send, item untouched', async () => {
    const rows = [makeRow('item-1', WS_A)];
    const { controller, engine } = controllerFor(rows);

    await expect(controller.approve(WS_B, userB, 'item-1', {})).rejects.toMatchObject({
      status: 404,
    });

    expect(engine).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ state: AgentInboxState.PENDING });
    expect(rows[0].message).toMatchObject({ status: EmailMessageStatus.PENDING_APPROVAL });
  });
});
