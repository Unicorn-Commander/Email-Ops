import { HttpException } from '@nestjs/common';
import { EmailMessageStatus, EmailMode, AgentInboxKind, AgentInboxState } from '@prisma/client';
import { EmailService } from './email.service';
import {
  SEND_EXCEEDS_CAP_CODE,
  WORKSPACE_SEND_CAP_CODE,
  assertWorkspaceSendCap,
  isSendCapLockTimeoutError,
  isWorkspaceSendCapError,
  workspaceDailySendCap,
} from './workspace-send-cap';

/**
 * AUD-EO-9: with NO mailbox, a send is refused with an actionable reason
 * ("connect a mailbox first"); the recipient (or anyone else) is never used as
 * the From. Covers compose mode=send (the ungoverned path that used
 * `fromAddress ?? input.toAddress`) and approving a mailbox-less staged draft.
 * Drafts may still be staged without a mailbox (existing behaviour).
 * Stateful in-memory DB + mocked transport; fictional example.test data only.
 */

const WS_A = '00000000-0000-4000-8000-00000000090a';
const WS_B = '00000000-0000-4000-8000-00000000090b';
const UC_UID = 'uc-uid-fictional-caller';

type Row = Record<string, unknown>;

interface FakeMailbox extends Row {
  id: string;
  workspaceId: string;
  emailAddress: string;
}

function mailbox(workspaceId: string, id: string, emailAddress: string): FakeMailbox {
  return {
    id,
    workspaceId,
    emailAddress,
    displayName: 'Fictional Desk',
    isDefault: true,
    active: true,
    // SHARED so the per-user mailbox fence (mayActThroughMailbox) passes for any
    // caller without a user lookup; the idempotent-hit path re-checks it.
    ownerKind: 'SHARED',
    ownerKey: null,
    postmarkLane: true,
    provider: 'jmap',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}

/** A stateful in-memory stand-in for the DB models composeEmail touches. */
function makeFakeDb(mailboxes: FakeMailbox[]) {
  const emailMessages: Row[] = [];
  const agentInboxItems: Row[] = [];
  const mailRuleForwards: Row[] = [];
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
    $queryRaw: jest.fn().mockResolvedValue([{ v: '0' }]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    $executeRawUnsafe: jest.fn().mockResolvedValue(1),
    // resolveMailboxScope: no membership => ungoverned legacy scope (all mailboxes).
    user: { findFirst: jest.fn().mockResolvedValue(null) },
    membership: { findUnique: jest.fn().mockResolvedValue(null) },
    workspace: {
      findUnique: jest.fn().mockResolvedValue({ agentsPaused: false, approvalKeywords: null }),
    },
    agent: { findFirst: jest.fn().mockResolvedValue(null) },
    mailboxAccount: {
      findMany: jest.fn(async ({ where }: { where?: Row }) =>
        mailboxes.filter((m) => matches(m, where ?? {})),
      ),
      findFirst: jest.fn(
        async ({ where }: { where?: Row }) =>
          mailboxes.find((m) => matches(m, where ?? {})) ?? null,
      ),
    },
    emailMessage: {
      // The idempotency lookup, run for real against the persisted rows.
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
          providerMessageId: null,
          sentAt: null,
          ...data,
        };
        emailMessages.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const row = emailMessages.find((r) => r.id === where.id);
        if (!row) throw new Error('emailMessage.update: no such row');
        Object.assign(row, data);
        return row;
      }),
    },
    agentInboxItem: {
      create: jest.fn(async ({ data }: { data: Row }) => {
        const row: Row = {
          id: `item-${++itemSeq}`,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          ...data,
        };
        agentInboxItems.push(row);
        return row;
      }),
    },
    mailContact: { upsert: jest.fn().mockResolvedValue({}) },
    agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
    // EO-FWD-1 r2: FORWARD_COPY claims count against the cap too; the compose
    // path never writes one, so tests seed this array to simulate prior forwards.
    mailRuleForward: {
      count: jest.fn(
        async ({ where }: { where: Row }) =>
          mailRuleForwards.filter(
            (r) =>
              r.workspaceId === where.workspaceId &&
              (r.createdAt as Date) >= (where.createdAt as { gte: Date }).gte,
          ).length,
      ),
    },
  };

  return { tx, emailMessages, agentInboxItems, mailRuleForwards };
}

/** The outbound transport mock: records every engine send. */
function makeTransport() {
  const sendCalls: Array<{ req: Row; transactional: boolean }> = [];
  const stalwart: any = {
    isConfigured: () => true,
    send: jest.fn(async (_from: string, req: Row, transactional: boolean) => {
      sendCalls.push({ req, transactional });
      return {
        accepted: true,
        providerMessageId: `prov-${sendCalls.length}`,
        threadId: req.inReplyToThreadId ?? `thread-${sendCalls.length}`,
        lane: transactional ? 'postmark' : 'stalwart',
      };
    }),
  };
  return { stalwart, sendCalls };
}

function setup(mailboxes: FakeMailbox[]) {
  const { tx, emailMessages, agentInboxItems, mailRuleForwards } = makeFakeDb(mailboxes);
  const { stalwart, sendCalls } = makeTransport();
  const prisma: any = {
    withWorkspace: jest.fn(async (_ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
      fn(tx),
    ),
    user: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const mailProvider: any = { handles: () => false };
  const service = new EmailService(prisma, stalwart, {} as never, mailProvider as never);
  return { service, tx, emailMessages, agentInboxItems, mailRuleForwards, sendCalls };
}

const send = {
  contactId: null,
  toAddress: 'jane@example.test',
  cc: ['cc@example.test'],
  subject: 'Following up',
  body: 'Hi Jane, checking in.',
  mode: 'send' as const,
  externalSource: 'customer-ops',
  externalRef: 'cap-1',
};
const SENT_ROWS = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    toAddress: `r${i}@example.test`,
    toAddresses: [`r${i}@example.test`],
    ccAddresses: [],
    bccAddresses: [],
  }));

describe('EO-ABUSE-1b workspace daily send cap', () => {
  afterEach(() => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '0';
  });

  it('env parsing: unset=500, 0=off, junk=500', () => {
    expect(workspaceDailySendCap({})).toBe(500);
    expect(workspaceDailySendCap({ EO_WORKSPACE_DAILY_SEND_CAP: '0' })).toBe(0);
    expect(workspaceDailySendCap({ EO_WORKSPACE_DAILY_SEND_CAP: '12' })).toBe(12);
    expect(workspaceDailySendCap({ EO_WORKSPACE_DAILY_SEND_CAP: 'x' })).toBe(500);
  });

  it('compose (REST + MCP chokepoint): under the cap sends', async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '10';
    const { service, tx, sendCalls } = setup([mailbox(WS_A, 'mb-a', 'desk@example.test')]);
    tx.emailMessage.findMany = jest.fn().mockResolvedValue(SENT_ROWS(8));
    await service.composeEmail(WS_A, UC_UID, send); // 8 + 2 recipients = 10
    expect(sendCalls).toHaveLength(1);
  });

  it('compose: over the cap is 429 with a code, no row, no send (recipients counted)', async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '10';
    const { service, tx, emailMessages, sendCalls } = setup([
      mailbox(WS_A, 'mb-a', 'desk@example.test'),
    ]);
    tx.emailMessage.findMany = jest.fn().mockResolvedValue(SENT_ROWS(9));
    const err: any = await service.composeEmail(WS_A, UC_UID, send).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse().code).toBe(WORKSPACE_SEND_CAP_CODE);
    expect(emailMessages).toHaveLength(0);
    expect(sendCalls).toHaveLength(0);
  });

  it('EO-FWD-1 r2: compose is refused when FORWARD_COPY claims alone fill the cap', async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '2';
    const { service, tx, emailMessages, mailRuleForwards, sendCalls } = setup([
      mailbox(WS_A, 'mb-a', 'desk@example.test'),
    ]);
    tx.emailMessage.findMany = jest.fn().mockResolvedValue([]);
    // Two mail-rule forward claims in the window (one recipient each) — no
    // emailMessage rows at all. The cap read must see them; compose is refused.
    mailRuleForwards.push(
      { workspaceId: WS_A, createdAt: new Date() },
      { workspaceId: WS_A, createdAt: new Date() },
    );
    const err: any = await service.composeEmail(WS_A, UC_UID, send).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse().code).toBe(WORKSPACE_SEND_CAP_CODE);
    expect(emailMessages).toHaveLength(0);
    expect(sendCalls).toHaveLength(0);
  });

  it('N2: compose bigger than the whole cap is a 400 with a clear code, no row, no send', async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '1';
    const { service, tx, emailMessages, sendCalls } = setup([
      mailbox(WS_A, 'mb-a', 'desk@example.test'),
    ]);
    tx.emailMessage.findMany = jest.fn().mockResolvedValue([]);
    const err: any = await service.composeEmail(WS_A, UC_UID, send).catch((e: unknown) => e);
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse().code).toBe(SEND_EXCEEDS_CAP_CODE);
    expect(emailMessages).toHaveLength(0);
    expect(sendCalls).toHaveLength(0);
  });

  it('compose draft is not capped (nothing leaves)', async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '1';
    const { service, tx, emailMessages } = setup([mailbox(WS_A, 'mb-a', 'desk@example.test')]);
    tx.emailMessage.findMany = jest.fn().mockResolvedValue(SENT_ROWS(5));
    await service.composeEmail(WS_A, UC_UID, { ...send, mode: 'draft' as const });
    expect(emailMessages).toHaveLength(1);
  });

  function stagedApprove(sent: number, cap: string) {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = cap;
    const h = setup([mailbox(WS_A, 'mb-a', 'desk@example.test')]);
    const message = {
      id: 'msg-x',
      workspaceId: WS_A,
      mailboxAccountId: 'mb-a',
      fromAddress: 'desk@example.test',
      toAddress: 'jane@example.test',
      toAddresses: ['jane@example.test'],
      ccAddresses: ['cc@example.test'],
      bccAddresses: [],
      subject: 'Following up',
      body: 'Hi Jane',
      bodyHtml: null,
      kitId: null,
      sendAt: null,
      status: EmailMessageStatus.PENDING_APPROVAL,
      mode: EmailMode.DRAFT,
      sendAttempts: 0,
      outboundMessageId: null,
      attachments: null,
    };
    h.emailMessages.push(message);
    const item = {
      id: 'item-x',
      workspaceId: WS_A,
      messageId: 'msg-x',
      kind: AgentInboxKind.EMAIL,
      state: AgentInboxState.PENDING,
      payload: null,
      bodySha256: null,
      message,
    };
    h.tx.emailMessage.findMany = jest.fn().mockResolvedValue(SENT_ROWS(sent));
    h.tx.agentInboxItem.findFirst = jest.fn().mockResolvedValue(item);
    h.tx.agentInboxItem.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    h.tx.agentInboxItem.update = jest
      .fn()
      .mockResolvedValue({ ...item, state: AgentInboxState.APPROVED, message });
    h.tx.emailMessage.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    return { ...h, item };
  }

  it('agent-inbox approve: over the cap is 429, item stays PENDING, nothing sent', async () => {
    const { service, tx, sendCalls, item } = stagedApprove(9, '10');
    const err: any = await service
      .approveAgentInboxItem(WS_A, UC_UID, 'item-x', {})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse().code).toBe(WORKSPACE_SEND_CAP_CODE);
    expect(sendCalls).toHaveLength(0);
    expect(tx.agentInboxItem.updateMany).not.toHaveBeenCalled();
    expect(item.state).toBe(AgentInboxState.PENDING);
  });

  it('agent-inbox approve: under the cap sends', async () => {
    const { service, sendCalls } = stagedApprove(8, '10');
    await service.approveAgentInboxItem(WS_A, UC_UID, 'item-x', {});
    expect(sendCalls).toHaveLength(1);
  });
});

describe('EO-ABUSE-1-F5: assertWorkspaceSendCap lock path (cap set)', () => {
  const prior = process.env.EO_WORKSPACE_DAILY_SEND_CAP;
  afterEach(() => {
    if (prior === undefined) delete process.env.EO_WORKSPACE_DAILY_SEND_CAP;
    else process.env.EO_WORKSPACE_DAILY_SEND_CAP = prior;
  });
  const fakeTx = (lockError?: Error, prevTimeout = '0') => {
    const order: string[] = [];
    const tx = {
      $executeRawUnsafe: jest.fn(async (sql: string) => void order.push(sql)),
      $queryRaw: jest.fn(async () => [{ v: prevTimeout }]),
      $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...vals: unknown[]) => {
        if (/set_config/.test(strings.join(''))) {
          order.push(`restore:${String(vals[0])}`);
          return;
        }
        order.push('advisory-lock');
        if (lockError) throw lockError;
      }),
      emailMessage: { findMany: jest.fn().mockResolvedValue([]) },
      // EO-FWD-1 r2: the forward-claim read runs under the same lock; record
      // when it happens relative to the advisory lock.
      mailRuleForward: {
        count: jest.fn(async () => {
          order.push('forward-count');
          return 0;
        }),
      },
    };
    return { tx, order };
  };

  it('bounds the wait, takes the lock, then restores the timeout before counting', async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '5';
    const { tx, order } = fakeTx();
    await assertWorkspaceSendCap(tx as never, 'ws', 1);
    expect(order).toEqual([
      "SET LOCAL lock_timeout = '5000ms'",
      'advisory-lock',
      'restore:0',
      'forward-count',
    ]);
    expect(tx.emailMessage.findMany).toHaveBeenCalledTimes(1);
    expect(tx.mailRuleForward.count).toHaveBeenCalledTimes(1);
  });

  it("NEW5: restores the caller's previous lock_timeout, not a hard 0", async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '5';
    const { tx, order } = fakeTx(undefined, '7s');
    await assertWorkspaceSendCap(tx as never, 'ws', 1);
    // The lock block is SET → lock → restore; the usage reads (emailMessage,
    // EO-FWD-1 r2 forward-count) follow it.
    expect(order.slice(0, 3)).toEqual([
      "SET LOCAL lock_timeout = '5000ms'",
      'advisory-lock',
      'restore:7s',
    ]);
    expect(order).toContain('forward-count');
  });

  it('a lock-wait timeout throws its own 503 code, not the cap code, and counts nothing', async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '5';
    const { tx } = fakeTx(new Error('canceling statement due to lock timeout'));
    const err = await assertWorkspaceSendCap(tx as never, 'ws', 1).catch((e) => e);
    expect(isSendCapLockTimeoutError(err)).toBe(true);
    expect(isWorkspaceSendCapError(err)).toBe(false);
    expect(err.getStatus()).toBe(503);
    expect(tx.emailMessage.findMany).not.toHaveBeenCalled();
  });

  it('any other lock error propagates unchanged', async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '5';
    const { tx } = fakeTx(new Error('connection reset'));
    await expect(assertWorkspaceSendCap(tx as never, 'ws', 1)).rejects.toThrow('connection reset');
  });

  it('takes no lock when the cap is 0 (disabled)', async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '0';
    const { tx, order } = fakeTx();
    await assertWorkspaceSendCap(tx as never, 'ws', 1);
    expect(order).toEqual([]);
  });
});
