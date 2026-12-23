import {
  CLAIM_TTL_MS,
  DRAFT_TIMEOUT_MS,
  InboundWatcherService,
  MAX_ATTEMPTS,
  draftBackoffMs,
  rulesApplyBackoffMs,
} from './inbound-watcher.service';
import { BUSINESS_TIME_ZONE } from '../common/business-time';
import { WORKER_HEARTBEAT_NAMES, WorkerHeartbeatRegistry } from '../health/worker-heartbeats';

/**
 * Pure-unit coverage (no DB): flag-gating, per-message classify, cursor advance
 * (incl. baseline), degrade-clean, and per-mailbox isolation of failures.
 */
describe('InboundWatcherService', () => {
  it('registers the polling cron with the business zone', () => {
    const options = Reflect.getMetadata(
      'SCHEDULE_CRON_OPTIONS',
      InboundWatcherService.prototype.scheduledSweep,
    ) as { timeZone?: string };

    expect(options.timeZone).toBe(BUSINESS_TIME_ZONE);
  });

  it('marks the heartbeat off by default and on when the flag is on (boot honesty)', () => {
    const saved = process.env.INBOUND_WATCHER_ENABLED;
    const registryFor = (flag: string | undefined): WorkerHeartbeatRegistry => {
      if (flag === undefined) delete process.env.INBOUND_WATCHER_ENABLED;
      else process.env.INBOUND_WATCHER_ENABLED = flag;
      const registry = new WorkerHeartbeatRegistry();
      // Only the registry is exercised here; the first six deps are unused.
      new InboundWatcherService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        registry,
      );
      return registry;
    };
    try {
      const off = registryFor(undefined).snapshot()[WORKER_HEARTBEAT_NAMES.inboundWatcher];
      expect(off.off).toBe(true);
      expect(off.stale).toBe(false); // not a broken sweep, just switched off

      const on = registryFor('true').snapshot()[WORKER_HEARTBEAT_NAMES.inboundWatcher];
      expect(on.off).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.INBOUND_WATCHER_ENABLED;
      else process.env.INBOUND_WATCHER_ENABLED = saved;
    }
  });

  /** In-memory inbound_processed_messages (the real-PG spec covers the SQL). */
  function claimStore() {
    const rows = new Map<string, any>();
    const k = (w: any) => `${w.mailboxId}|${w.messageKey}`;
    return {
      rows,
      createMany: jest.fn(async ({ data }: any) => {
        let count = 0;
        for (const d of data) {
          if (rows.has(k(d))) continue;
          rows.set(k(d), {
            id: k(d),
            rulesAppliedAt: null,
            processedAt: null,
            attempts: 0,
            draftStatus: null,
            draftAttempts: 0,
            draftRetryAt: null,
            draftMessage: null,
            ...d,
          });
          count += 1;
        }
        return { count };
      }),
      findUnique: jest.fn(
        async ({ where }: any) => rows.get(k(where.mailboxId_messageKey)) ?? null,
      ),
      // Only the pending-draft query shape the watcher issues. Rows are COPIED
      // (like Prisma returns): a later write to the row never mutates what the
      // reader already saw.
      findMany: jest.fn(async ({ where }: any) =>
        [...rows.values()]
          .filter(
            (r) =>
              r.mailboxId === where.mailboxId &&
              r.draftStatus === where.draftStatus &&
              r.draftRetryAt != null &&
              r.draftRetryAt.getTime() <= where.draftRetryAt.lte.getTime(),
          )
          .map((r) => ({ ...r })),
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const r of rows.values()) {
          if (where.id && r.id !== where.id) continue;
          if (where.mailboxId && r.mailboxId !== where.mailboxId) continue;
          if (where.messageKey && r.messageKey !== where.messageKey) continue;
          if (where.processedAt === null && r.processedAt != null) continue;
          if (where.claimedAt && r.claimedAt.getTime() !== where.claimedAt.getTime()) continue;
          if (where.draftStatus && r.draftStatus !== where.draftStatus) continue;
          if (where.draftRetryAt && r.draftRetryAt?.getTime() !== where.draftRetryAt.getTime())
            continue;
          for (const [f, v] of Object.entries(data)) {
            r[f] = v && typeof v === 'object' && 'increment' in v ? r[f] + (v as any).increment : v;
          }
          count += 1;
        }
        return { count };
      }),
    };
  }

  function make(opts: {
    mailboxes: any[];
    poll: (mb: string, since: string | null) => any;
    providerPoll?: (mb: any, since: string | null) => any;
    rules?: any[];
    rulesFindMany?: jest.Mock;
    applyInbound?: jest.Mock;
    draftReplyForInbound?: jest.Mock;
  }) {
    const classifyInbound = jest.fn().mockResolvedValue({});
    const update = jest.fn().mockResolvedValue({});
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    const findMany = jest.fn().mockResolvedValue(opts.mailboxes);
    const rulesFindMany = opts.rulesFindMany ?? jest.fn().mockResolvedValue(opts.rules ?? []);
    const applyInbound =
      opts.applyInbound ?? jest.fn().mockResolvedValue({ matched: 0, applied: 0 });
    const draftReplyForInbound =
      opts.draftReplyForInbound ?? jest.fn().mockResolvedValue({ status: 'staged', id: 'drafted' });
    const claims = claimStore();
    const prisma = {
      systemClient: { mailboxAccount: { findMany }, mailRule: { findMany: rulesFindMany } },
      withWorkspace: jest.fn((_ws: string, _uc: string, cb: any) =>
        cb({
          mailboxAccount: { update, updateMany },
          inboundProcessedMessage: claims,
        }),
      ),
    };
    const stalwart = { pollInbound: jest.fn(opts.poll) };
    // handles() is provider-aware: sovereign/undefined-provider mailboxes take
    // the stalwart path; gmail/microsoft take the provider pollInbound path.
    const mailProvider = {
      handles: jest.fn((mb: any) => mb?.provider === 'gmail' || mb?.provider === 'microsoft'),
      pollInbound: jest.fn(opts.providerPoll ?? (async () => null)),
    };
    const svc = new InboundWatcherService(
      prisma as any,
      stalwart as any,
      mailProvider as any,
      { classifyInbound } as any,
      { applyInbound } as any,
      { draftReplyOutcome: draftReplyForInbound } as any,
    );
    return {
      svc,
      claims,
      classifyInbound,
      update,
      updateMany,
      findMany,
      stalwart,
      mailProvider,
      rulesFindMany,
      applyInbound,
      draftReplyForInbound,
    };
  }

  afterEach(() => {
    delete process.env.INBOUND_WATCHER_ENABLED;
    delete process.env.INBOUND_WATCHER_EXTERNAL_ENABLED;
  });

  it('classifies each new message and advances the cursor to the high-water mark', async () => {
    const { svc, classifyInbound, update } = make({
      mailboxes: [
        {
          id: 'mb1',
          workspaceId: 'ws1',
          emailAddress: 'a@x.test',
          inboundCursor: '2026-01-01T00:00:00Z',
          ownerKind: 'SHARED',
        },
      ],
      poll: async () => ({
        cursor: '2026-02-01T00:00:00Z',
        newMessages: [
          {
            threadId: 't1',
            fromAddress: 'p@q.test',
            subject: 'hi',
            receivedAt: '2026-01-15T00:00:00Z',
          },
          { threadId: 't2', fromAddress: null, subject: null, receivedAt: '2026-02-01T00:00:00Z' },
        ],
      }),
    });
    expect(await svc.runSweep()).toBe(2);
    expect(classifyInbound).toHaveBeenCalledTimes(2);
    expect(classifyInbound).toHaveBeenCalledWith('ws1', 'inbound-watcher', {
      threadId: 't1',
      fromAddress: 'p@q.test',
      subject: 'hi',
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: 'mb1' },
      data: { inboundCursor: '2026-02-01T00:00:00Z' },
    });
  });

  it('gates external polling behind INBOUND_WATCHER_EXTERNAL_ENABLED (default → sovereign-only query)', async () => {
    // F2: the sweep query admits stamped mailboxes again once their stamp is
    // older than the recheck window (null OR needsReconnectAt < now-60min).
    const reconnectWhere = (extra: Record<string, unknown> = {}) => ({
      active: true,
      ...extra,
      OR: [{ needsReconnectAt: null }, { needsReconnectAt: { lt: expect.any(Date) } }],
    });
    const { svc, findMany } = make({
      mailboxes: [],
      poll: async () => ({ cursor: null, newMessages: [] }),
    });
    await svc.runSweep();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: reconnectWhere({ provider: 'stalwart' }),
      }),
    );
    findMany.mockClear();
    process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = 'true';
    await svc.runSweep();
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: reconnectWhere() }));
  });

  it('polls an EXTERNAL (gmail/microsoft) mailbox through the provider port, not James', async () => {
    process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = 'true';
    const { svc, classifyInbound, update, stalwart, mailProvider } = make({
      mailboxes: [
        {
          id: 'mbx',
          workspaceId: 'ws1',
          emailAddress: 'aaron@x.tech',
          provider: 'gmail',
          inboundCursor: '2026-01-01T00:00:00Z',
          ownerKind: 'HUMAN',
        },
      ],
      poll: async () => ({ cursor: null, newMessages: [] }), // sovereign path (unused here)
      providerPoll: async () => ({
        // The provider's cursor fence is the NEWEST message's id/time, not a
        // separate epoch: the message below carries the cursor forward.
        cursor: '2026-01-20T00:00:00Z',
        newMessages: [
          {
            threadId: 'tg',
            fromAddress: 'sender@ext.com',
            subject: 'ext',
            receivedAt: '2026-01-20T00:00:00Z',
          },
        ],
      }),
    });
    expect(await svc.runSweep()).toBe(1);
    // The external mailbox was polled via the provider, NOT the sovereign engine.
    expect(mailProvider.pollInbound).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'gmail', id: 'mbx' }),
      '2026-01-01T00:00:00Z',
    );
    expect(stalwart.pollInbound).not.toHaveBeenCalled();
    expect(classifyInbound).toHaveBeenCalledWith('ws1', 'inbound-watcher', {
      threadId: 'tg',
      fromAddress: 'sender@ext.com',
      subject: 'ext',
    });
    // The cursor advances to the newest PROCESSED message (the per-message
    // claim makes a mid-batch crash re-deliver at most the unprocessed tail).
    expect(update).toHaveBeenCalledWith({
      where: { id: 'mbx' },
      data: { inboundCursor: '2026-01-20T00:00:00Z' },
    });
  });

  it('an EXTERNAL broker outage (5xx) keeps the historical warn + retry: no stamp, the next sweep re-polls', async () => {
    process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = 'true';
    const { svc, updateMany, mailProvider } = make({
      mailboxes: [
        {
          id: 'mbx',
          workspaceId: 'ws1',
          emailAddress: 'aaron@x.tech',
          provider: 'gmail',
          inboundCursor: null,
          ownerKind: 'HUMAN',
        },
      ],
      poll: async () => ({ cursor: null, newMessages: [] }),
      providerPoll: async () => {
        throw new Error('broker unavailable');
      },
    });
    // First sweep: the per-mailbox catch warns and moves on; a transient fault
    // is NOT a needs-reconnect verdict, so nothing is stamped.
    expect(await svc.runSweep()).toBe(0);
    expect(updateMany).not.toHaveBeenCalled();
    // Next sweep: the same mailbox is polled again (retry, not skip).
    expect(await svc.runSweep()).toBe(0);
    expect(mailProvider.pollInbound).toHaveBeenCalledTimes(2);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('baselines a fresh mailbox: advances the cursor, classifies nothing', async () => {
    const { svc, classifyInbound, update } = make({
      mailboxes: [
        {
          id: 'mb1',
          workspaceId: 'ws1',
          emailAddress: 'a@x.test',
          inboundCursor: null,
          ownerKind: 'SHARED',
        },
      ],
      poll: async () => ({ cursor: '2026-02-01T00:00:00Z', newMessages: [] }),
    });
    expect(await svc.runSweep()).toBe(0);
    expect(classifyInbound).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      where: { id: 'mb1' },
      data: { inboundCursor: '2026-02-01T00:00:00Z' },
    });
  });

  it('still classifies mail delivered to an AGENT mailbox (reply-routing seam)', async () => {
    const { svc, classifyInbound } = make({
      mailboxes: [
        {
          id: 'mba',
          workspaceId: 'ws1',
          emailAddress: 'agent@x.test',
          inboundCursor: 'c',
          ownerKind: 'AGENT',
        },
      ],
      poll: async () => ({
        cursor: 'd',
        newMessages: [
          { threadId: 'ta', fromAddress: 'human@x.test', subject: 'help', receivedAt: 'd' },
        ],
      }),
    });
    expect(await svc.runSweep()).toBe(1);
    expect(classifyInbound).toHaveBeenCalledWith('ws1', 'inbound-watcher', {
      threadId: 'ta',
      fromAddress: 'human@x.test',
      subject: 'help',
    });
  });

  // ------------------------------------------------- agent-reply runtime wiring

  it('hands an AGENT-mailbox message to the agent-reply runtime', async () => {
    const { svc, draftReplyForInbound } = make({
      mailboxes: [
        {
          id: 'mba',
          workspaceId: 'ws1',
          emailAddress: 'agent@x.test',
          inboundCursor: 'c',
          ownerKind: 'AGENT',
        },
      ],
      poll: async () => ({
        cursor: 'd',
        newMessages: [
          { threadId: 'ta', fromAddress: 'human@x.test', subject: 'help', receivedAt: 'd' },
        ],
      }),
    });
    expect(await svc.runSweep()).toBe(1);
    expect(draftReplyForInbound).toHaveBeenCalledWith(
      'ws1',
      { id: 'mba', emailAddress: 'agent@x.test', workspaceId: 'ws1' },
      expect.objectContaining({ threadId: 'ta', fromAddress: 'human@x.test', subject: 'help' }),
      expect.any(AbortSignal),
    );
  });

  it('does NOT hand spam delivered to an AGENT mailbox to the reply runtime', async () => {
    const { svc, classifyInbound, draftReplyForInbound } = make({
      mailboxes: [
        {
          id: 'mba',
          workspaceId: 'ws1',
          emailAddress: 'contact@x.test',
          inboundCursor: 'c',
          ownerKind: 'AGENT',
        },
      ],
      poll: async () => ({
        cursor: 'd',
        newMessages: [
          {
            threadId: 'spam-thread',
            fromAddress: 'bulk@spam.test',
            subject: 'buy now',
            receivedAt: 'd',
          },
        ],
      }),
    });
    classifyInbound.mockResolvedValueOnce({ disposition: 'SPAM' });

    expect(await svc.runSweep()).toBe(1);
    expect(draftReplyForInbound).not.toHaveBeenCalled();
  });

  it('does NOT invoke the agent-reply runtime for non-AGENT mailboxes', async () => {
    const { svc, draftReplyForInbound } = make({
      mailboxes: [
        {
          id: 'mb1',
          workspaceId: 'ws1',
          emailAddress: 'a@x.test',
          inboundCursor: 'c',
          ownerKind: 'SHARED',
        },
      ],
      poll: async () => ({
        cursor: 'd',
        newMessages: [{ threadId: 't1', fromAddress: 'p@q.test', subject: 'hi', receivedAt: 'd' }],
      }),
    });
    expect(await svc.runSweep()).toBe(1);
    expect(draftReplyForInbound).not.toHaveBeenCalled();
  });

  it('an agent-reply failure parks the draft and still advances the cursor (EO168-R3-P2-1)', async () => {
    const messages = [
      {
        threadId: 'ta',
        fromAddress: 'human@x.test',
        subject: 'help',
        receivedAt: '2026-06-01T00:00:00Z',
      },
    ];
    const classifyInbound = jest.fn().mockResolvedValue({});
    const update = jest.fn().mockResolvedValue({});
    const prisma = makeDedupePrisma(
      [
        {
          id: 'mba',
          workspaceId: 'ws1',
          emailAddress: 'agent@x.test',
          inboundCursor: '2026-05-01T00:00:00Z',
          ownerKind: 'AGENT',
        },
      ],
      update,
    );
    const draftReplyForInbound = jest.fn().mockRejectedValue(new Error('llm exploded'));
    const svc = new InboundWatcherService(
      prisma as any,
      {
        pollInbound: jest
          .fn()
          .mockResolvedValue({ cursor: '2026-06-01T00:00:00Z', newMessages: messages }),
      } as any,
      { handles: jest.fn().mockReturnValue(false) } as any,
      { classifyInbound } as any,
      { applyInbound: jest.fn() } as any,
      { draftReplyOutcome: draftReplyForInbound } as any,
    );
    expect(await svc.runSweep()).toBe(1);
    expect(classifyInbound).toHaveBeenCalledTimes(1);
    // Triage ran, so the message finishes and the cursor moves; the draft is
    // parked for a later retry instead of holding the mailbox.
    expect(update).toHaveBeenCalledWith({
      where: { id: 'mba' },
      data: { inboundCursor: '2026-06-01T00:00:00Z' },
    });
    expect(draftReplyForInbound).toHaveBeenCalledTimes(1);
    const row = [...prisma.claims.rows.values()][0];
    expect(row).toMatchObject({ draftStatus: 'pending', draftAttempts: 1 });
    expect(row.processedAt).not.toBeNull();
  });

  it('degrade-clean: a null poll classifies nothing and leaves the cursor untouched', async () => {
    const { svc, classifyInbound, update } = make({
      mailboxes: [
        {
          id: 'mb1',
          workspaceId: 'ws1',
          emailAddress: 'a@x.test',
          inboundCursor: 'c',
          ownerKind: 'SHARED',
        },
      ],
      poll: async () => null,
    });
    await svc.runSweep();
    expect(classifyInbound).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  function makeDedupePrisma(mailboxes: any[], update: jest.Mock, rules: any[] = []) {
    const claims = claimStore();
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    return {
      claims,
      updateMany,
      systemClient: {
        mailboxAccount: { findMany: jest.fn().mockResolvedValue(mailboxes) },
        mailRule: { findMany: jest.fn().mockResolvedValue(rules) },
      },
      withWorkspace: jest.fn((_ws: string, _uc: string, cb: any) =>
        cb({ mailboxAccount: { update, updateMany }, inboundProcessedMessage: claims }),
      ),
    };
  }

  it('one failing mailbox does not fail the whole sweep', async () => {
    const classifyInbound = jest.fn().mockResolvedValue({});
    const update = jest.fn().mockResolvedValue({});
    const prisma = makeDedupePrisma(
      [
        {
          id: 'mb1',
          workspaceId: 'ws1',
          emailAddress: 'bad@x.test',
          inboundCursor: '2026-03-01T00:00:00Z',
          ownerKind: 'SHARED',
        },
        {
          id: 'mb2',
          workspaceId: 'ws2',
          emailAddress: 'ok@x.test',
          inboundCursor: '2026-03-01T00:00:00Z',
          ownerKind: 'SHARED',
        },
      ],
      update,
    );
    const stalwart = {
      pollInbound: jest
        .fn()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({
          cursor: '2026-03-01T00:00:00Z',
          newMessages: [
            {
              threadId: 't9',
              fromAddress: 'z@z.test',
              subject: 's',
              receivedAt: '2026-03-01T00:00:00Z',
            },
          ],
        }),
    };
    const svc = new InboundWatcherService(
      prisma as any,
      stalwart as any,
      { handles: jest.fn().mockReturnValue(false), pollInbound: jest.fn() } as any,
      { classifyInbound } as any,
      { applyInbound: jest.fn() } as any,
      { draftReplyOutcome: jest.fn().mockResolvedValue({ status: 'skipped' }) } as any,
    );
    expect(await svc.runSweep()).toBe(1);
    expect(classifyInbound).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('a re-sweep of a half-processed batch does not re-draft the claimed message (Kit F92)', async () => {
    const messages = [
      {
        threadId: 'ta',
        messageId: 'msg-1',
        fromAddress: 'human@x.test',
        subject: 'help',
        receivedAt: '2026-06-01T00:00:00Z',
      },
    ];
    const classifyInbound = jest.fn().mockResolvedValue({});
    const update = jest.fn().mockResolvedValue({});
    const prisma = makeDedupePrisma(
      [
        {
          id: 'mba',
          workspaceId: 'ws1',
          emailAddress: 'agent@x.test',
          inboundCursor: '2026-05-01T00:00:00Z',
          ownerKind: 'AGENT',
        },
      ],
      update,
    );
    const draftReplyForInbound = jest.fn().mockResolvedValue({ status: 'staged', id: 'drafted' });
    const svc = new InboundWatcherService(
      prisma as any,
      {
        pollInbound: jest
          .fn()
          .mockResolvedValue({ cursor: '2026-06-01T00:00:00Z', newMessages: messages }),
      } as any,
      { handles: jest.fn().mockReturnValue(false) } as any,
      { classifyInbound } as any,
      { applyInbound: jest.fn() } as any,
      { draftReplyOutcome: draftReplyForInbound } as any,
    );
    expect(await svc.runSweep()).toBe(1);
    expect(draftReplyForInbound).toHaveBeenCalledTimes(1);
    // The crash-recovery re-sweep delivers the SAME message again (the cursor
    // only advanced after a clean batch, so a mid-batch crash re-delivers it).
    // The durable claim makes the re-run a no-op: no re-draft, no re-triage.
    expect(await svc.runSweep()).toBe(0);
    expect(draftReplyForInbound).toHaveBeenCalledTimes(1);
    expect(classifyInbound).toHaveBeenCalledTimes(1);
  });

  it('scheduledSweep is INERT while INBOUND_WATCHER_ENABLED is off', async () => {
    const { svc, findMany } = make({ mailboxes: [], poll: async () => null });
    await svc.scheduledSweep();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('scheduledSweep runs the sweep when the flag is on', async () => {
    process.env.INBOUND_WATCHER_ENABLED = 'true';
    const { svc, findMany } = make({ mailboxes: [], poll: async () => null });
    await svc.scheduledSweep();
    expect(findMany).toHaveBeenCalled();
  });

  // ------------------------------------------------------------- rules wiring

  const ruleRow = {
    id: 'r1',
    workspaceId: 'ws1',
    mailboxId: 'mb1',
    enabled: true,
    priority: 10,
    match: { all: [{ field: 'fromDomain', op: 'equals', value: 'q.test' }] },
    actions: [{ type: 'ARCHIVE' }],
  };

  it('preloads enabled rules ONCE per sweep and applies the mailbox group per new message', async () => {
    const { svc, applyInbound, rulesFindMany } = make({
      mailboxes: [
        {
          id: 'mb1',
          workspaceId: 'ws1',
          emailAddress: 'a@x.test',
          inboundCursor: 'c',
          ownerKind: 'SHARED',
        },
        {
          id: 'mb2',
          workspaceId: 'ws2',
          emailAddress: 'b@y.test',
          inboundCursor: 'c',
          ownerKind: 'SHARED',
        },
      ],
      rules: [ruleRow],
      poll: async (mb: string) => ({
        cursor: 'd',
        newMessages: [
          { threadId: `t-${mb}`, fromAddress: 'p@q.test', subject: 'hi', receivedAt: 'd' },
        ],
      }),
    });

    expect(await svc.runSweep()).toBe(2);
    // ONE cross-tenant enabled-rules load for the whole sweep (systemClient doctrine).
    expect(rulesFindMany).toHaveBeenCalledTimes(1);
    expect(rulesFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { enabled: true } }),
    );
    // Applied ONLY for the mailbox that has rules, with the preloaded group passed through.
    expect(applyInbound).toHaveBeenCalledTimes(1);
    expect(applyInbound).toHaveBeenCalledWith(
      'ws1',
      'mb1',
      'a@x.test',
      expect.objectContaining({ threadId: 't-a@x.test', fromAddress: 'p@q.test', subject: 'hi' }),
      [ruleRow],
      expect.objectContaining({ id: 'mb1' }),
    );
  });

  it('zero-rules mailboxes do no rules work at all', async () => {
    const { svc, applyInbound, classifyInbound } = make({
      mailboxes: [
        {
          id: 'mb1',
          workspaceId: 'ws1',
          emailAddress: 'a@x.test',
          inboundCursor: 'c',
          ownerKind: 'SHARED',
        },
      ],
      rules: [],
      poll: async () => ({
        cursor: 'd',
        newMessages: [{ threadId: 't1', fromAddress: 'p@q.test', subject: 'hi', receivedAt: 'd' }],
      }),
    });
    expect(await svc.runSweep()).toBe(1);
    expect(classifyInbound).toHaveBeenCalledTimes(1);
    expect(applyInbound).not.toHaveBeenCalled();
  });

  it('a rules failure does NOT advance the cursor past its message', async () => {
    const classifyInbound = jest.fn().mockResolvedValue({});
    const update = jest.fn().mockResolvedValue({});
    const prisma = makeDedupePrisma(
      [
        {
          id: 'mb1',
          workspaceId: 'ws1',
          emailAddress: 'a@x.test',
          inboundCursor: '2026-03-01T00:00:00Z',
          ownerKind: 'SHARED',
        },
      ],
      update,
      [ruleRow],
    );
    const svc = new InboundWatcherService(
      prisma as any,
      {
        pollInbound: jest.fn().mockResolvedValue({
          cursor: '2026-04-01T00:00:00Z',
          newMessages: [
            {
              threadId: 't1',
              fromAddress: 'p@q.test',
              subject: 'hi',
              receivedAt: '2026-04-01T00:00:00Z',
            },
          ],
        }),
      } as any,
      { handles: jest.fn().mockReturnValue(false) } as any,
      { classifyInbound } as any,
      { applyInbound: jest.fn().mockRejectedValue(new Error('rules exploded')) } as any,
      { draftReplyOutcome: jest.fn() } as any,
    );
    expect(await svc.runSweep()).toBe(0);
    expect(classifyInbound).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  // ------------------------------------------------- EO-168-G-1 rules backoff

  it('EO-168-G-1: rules-apply backoff doubles from 1 min and caps at 60 min', () => {
    expect(rulesApplyBackoffMs(1)).toBe(60_000);
    expect(rulesApplyBackoffMs(2)).toBe(120_000);
    expect(rulesApplyBackoffMs(3)).toBe(240_000);
    expect(rulesApplyBackoffMs(7)).toBe(3_600_000);
    expect(rulesApplyBackoffMs(8)).toBe(3_600_000);
  });

  it('EO-168-G-1: a rules failure parks the claim (1 min backoff); the next sweep does NOT retry', async () => {
    const { svc, claims, applyInbound } = make({
      mailboxes: [
        {
          id: 'mb1',
          workspaceId: 'ws1',
          emailAddress: 'a@x.test',
          inboundCursor: 'c',
          ownerKind: 'SHARED',
        },
      ],
      rules: [ruleRow],
      applyInbound: jest.fn().mockRejectedValue(new Error('rules exploded')),
      poll: async () => ({
        cursor: 'd',
        newMessages: [{ threadId: 't1', fromAddress: 'p@q.test', subject: 'hi', receivedAt: 'd' }],
      }),
    });

    await svc.runSweep();
    expect(applyInbound).toHaveBeenCalledTimes(1);
    const row = [...claims.rows.values()][0];
    // Parked, not rewound to the epoch: takeover becomes possible ~1 min out.
    const waitMs = row.claimedAt.getTime() + CLAIM_TTL_MS - Date.now();
    expect(waitMs).toBeGreaterThan(30_000);
    expect(waitMs).toBeLessThanOrEqual(70_000);

    // An immediate second sweep finds a live claim and leaves the rules alone.
    await svc.runSweep();
    expect(applyInbound).toHaveBeenCalledTimes(1);
  });

  it('EO-168-G-1: after a takeover the next backoff doubles (attempt 2 -> 2 min)', async () => {
    const { svc, claims, applyInbound } = make({
      mailboxes: [
        {
          id: 'mb1',
          workspaceId: 'ws1',
          emailAddress: 'a@x.test',
          inboundCursor: 'c',
          ownerKind: 'SHARED',
        },
      ],
      rules: [ruleRow],
      applyInbound: jest.fn().mockRejectedValue(new Error('rules exploded')),
      poll: async () => ({
        cursor: 'd',
        newMessages: [{ threadId: 't1', fromAddress: 'p@q.test', subject: 'hi', receivedAt: 'd' }],
      }),
    });

    await svc.runSweep();
    const row = [...claims.rows.values()][0];
    // Age the parked claim past the TTL so the next sweep takes it over.
    row.claimedAt = new Date(Date.now() - CLAIM_TTL_MS - 1);
    await svc.runSweep();
    expect(applyInbound).toHaveBeenCalledTimes(2);
    expect(row.attempts).toBe(2);
    const waitMs = row.claimedAt.getTime() + CLAIM_TTL_MS - Date.now();
    expect(waitMs).toBeGreaterThan(90_000);
    expect(waitMs).toBeLessThanOrEqual(130_000);
  });

  it('a rules PRELOAD failure degrades clean: the sweep still classifies + advances', async () => {
    const { svc, classifyInbound, update, applyInbound } = make({
      mailboxes: [
        {
          id: 'mb1',
          workspaceId: 'ws1',
          emailAddress: 'a@x.test',
          inboundCursor: 'c',
          ownerKind: 'SHARED',
        },
      ],
      rulesFindMany: jest.fn().mockRejectedValue(new Error('relation "mail_rules" does not exist')),
      poll: async () => ({
        cursor: '2026-05-01T00:00:00Z',
        newMessages: [
          {
            threadId: 't1',
            fromAddress: 'p@q.test',
            subject: 'hi',
            receivedAt: '2026-05-01T00:00:00Z',
          },
        ],
      }),
    });
    expect(await svc.runSweep()).toBe(1);
    expect(classifyInbound).toHaveBeenCalledTimes(1);
    expect(applyInbound).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      where: { id: 'mb1' },
      data: { inboundCursor: '2026-05-01T00:00:00Z' },
    });
  });

  // ------------------------------------------- EO167: claims, cursor, drafts

  const agentBox = (cursor = '2026-07-01T00:00:00Z') => ({
    id: 'mba',
    workspaceId: 'ws1',
    emailAddress: 'agent@x.test',
    inboundCursor: cursor,
    ownerKind: 'AGENT',
  });
  const m = (id: string, at: string) => ({
    threadId: `t-${id}`,
    messageId: id,
    fromAddress: 'human@x.test',
    subject: id,
    receivedAt: at,
  });

  it('F-4: a claim-store error stops the mailbox there; the message is never skipped past', async () => {
    const msgs = [
      m('a', '2026-07-02T00:00:00Z'),
      m('b', '2026-07-03T00:00:00Z'),
      m('c', '2026-07-04T00:00:00Z'),
    ];
    const { svc, claims, update, draftReplyForInbound } = make({
      mailboxes: [agentBox()],
      poll: async () => ({ cursor: '2026-07-04T00:00:00Z', newMessages: msgs }),
    });
    // a: ok; b: the claim store throws.
    const real = claims.createMany.getMockImplementation()!;
    claims.createMany.mockReset();
    claims.createMany
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockImplementation(real);
    expect(await svc.runSweep()).toBe(1);
    // c was NOT processed (no skip past b), and the cursor stops at a.
    expect(draftReplyForInbound).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'mba' },
      data: { inboundCursor: '2026-07-02T00:00:00Z' },
    });
  });

  it('F-6: the same message key in two mailboxes is processed in BOTH', async () => {
    const shared = {
      threadId: 't',
      messageIdHeader: '<same@example.com>',
      fromAddress: 'p@q.test',
      subject: 's',
      receivedAt: '2026-07-02T00:00:00Z',
    };
    const { svc, classifyInbound } = make({
      mailboxes: [
        {
          id: 'mb1',
          workspaceId: 'ws1',
          emailAddress: 'a@x.test',
          inboundCursor: '2026-07-01T00:00:00Z',
          ownerKind: 'SHARED',
        },
        {
          id: 'mb2',
          workspaceId: 'ws1',
          emailAddress: 'b@x.test',
          inboundCursor: '2026-07-01T00:00:00Z',
          ownerKind: 'SHARED',
        },
      ],
      poll: async () => ({ cursor: '2026-07-02T00:00:00Z', newMessages: [shared] }),
    });
    expect(await svc.runSweep()).toBe(2);
    expect(classifyInbound).toHaveBeenCalledTimes(2);
  });

  it('F-7: a live claim of another sweep holds the cursor at the newest processed receivedAt strictly older than it', async () => {
    // b and c share a receivedAt: the cursor must stay BELOW c's time, or the
    // poll filter (receivedAt > cursor) would never deliver c again.
    const msgs = [
      m('a', '2026-07-02T00:00:00Z'),
      m('b', '2026-07-03T00:00:00Z'),
      m('c', '2026-07-03T00:00:00Z'),
    ];
    const { svc, claims, update } = make({
      mailboxes: [agentBox()],
      poll: async () => ({ cursor: '2026-07-03T00:00:00Z', newMessages: msgs }),
    });
    claims.rows.set('mba|id:c', {
      id: 'mba|id:c',
      mailboxId: 'mba',
      messageKey: 'id:c',
      claimedAt: new Date(),
      processedAt: null,
      attempts: 1,
    });
    expect(await svc.runSweep()).toBe(2);
    expect(update).toHaveBeenCalledWith({
      where: { id: 'mba' },
      data: { inboundCursor: '2026-07-02T00:00:00Z' },
    });
  });

  it('EO168-R3-P2-1: a parked draft is retried after its backoff and staged once', async () => {
    const msgs = [m('a', '2026-07-02T00:00:00Z')];
    const draft = jest
      .fn()
      .mockResolvedValueOnce({ status: 'failed', reason: 'llm_unavailable' })
      .mockResolvedValueOnce({ status: 'staged', id: 'x' });
    const { svc, claims } = make({
      mailboxes: [agentBox()],
      poll: async () => ({ cursor: '2026-07-02T00:00:00Z', newMessages: msgs }),
      draftReplyForInbound: draft,
    });
    expect(await svc.runSweep()).toBe(1);
    // Inside the backoff: no retry.
    expect(await svc.runSweep()).toBe(0);
    expect(draft).toHaveBeenCalledTimes(1);
    const row = [...claims.rows.values()][0];
    expect(row.draftRetryAt.getTime() - Date.now()).toBeGreaterThan(draftBackoffMs(1) - 5_000);
    row.draftRetryAt = new Date(Date.now() - 1);
    expect(await svc.runSweep()).toBe(0);
    expect(draft).toHaveBeenCalledTimes(2);
    expect(draft.mock.calls[1][2]).toMatchObject({
      threadId: 't-a',
      receivedAt: '2026-07-02T00:00:00Z',
    });
    expect(row).toMatchObject({ draftStatus: 'staged', draftAttempts: 2, draftRetryAt: null });
    expect(await svc.runSweep()).toBe(0);
    expect(draft).toHaveBeenCalledTimes(2);
  });

  it('EO-168-G-3: the retry attempt is counted IN THE LEASE: a runDraft that never returns still burns one attempt, and a settled one is not counted twice', async () => {
    const msgs = [m('a', '2026-07-02T00:00:00Z')];
    let releaseDraft: (v: unknown) => void = () => undefined;
    const draft = jest
      .fn()
      .mockResolvedValueOnce({ status: 'failed', reason: 'llm_unavailable' })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseDraft = resolve;
          }),
      );
    const { svc, claims } = make({
      mailboxes: [agentBox()],
      poll: async () => ({ cursor: '2026-07-02T00:00:00Z', newMessages: msgs }),
      draftReplyForInbound: draft,
    });
    expect(await svc.runSweep()).toBe(1); // first attempt fails: draft parked at 1
    const row = [...claims.rows.values()][0];
    expect(row).toMatchObject({ draftStatus: 'pending', draftAttempts: 1 });
    row.draftRetryAt = new Date(Date.now() - 1);

    const run = svc.runSweep();
    for (let i = 0; i < 10_000 && draft.mock.calls.length < 2; i++) {
      await new Promise((r) => setImmediate(r));
    }
    expect(draft).toHaveBeenCalledTimes(2);
    // THE CRASH POINT: the worker dies during runDraft, after the lease write.
    // The attempt is already counted, so MAX_ATTEMPTS still bounds the retries.
    expect(row).toMatchObject({ draftStatus: 'pending', draftAttempts: 2 });

    // And when the attempt DOES settle, the record reuses that attempt number
    // instead of incrementing a second time (2, not 3).
    releaseDraft({ status: 'staged', id: 'x' });
    expect(await run).toBe(0);
    expect(row).toMatchObject({ draftStatus: 'staged', draftAttempts: 2, draftRetryAt: null });
  });

  it('EO-168-G-3: a due draft at MAX_ATTEMPTS gives up instead of being leased and run again', async () => {
    const msgs = [m('a', '2026-07-02T00:00:00Z')];
    const draft = jest.fn().mockResolvedValue({ status: 'failed', reason: 'llm_unavailable' });
    const { svc, claims } = make({
      mailboxes: [agentBox()],
      poll: async () => ({ cursor: '2026-07-02T00:00:00Z', newMessages: msgs }),
      draftReplyForInbound: draft,
    });
    expect(await svc.runSweep()).toBe(1); // first attempt fails: draft parked at 1
    const row = [...claims.rows.values()][0];

    // MAX_ATTEMPTS - 1 still runs once: the lease burns the final attempt.
    row.draftAttempts = MAX_ATTEMPTS - 1;
    row.draftRetryAt = new Date(Date.now() - 1);
    expect(await svc.runSweep()).toBe(0);
    expect(draft).toHaveBeenCalledTimes(2);

    // THE CRASH CASE: the lease counted attempt MAX_ATTEMPTS but the worker
    // died before the attempt settled, so the lease expired with the row still
    // pending and its message ref still stored. The next sweep must give up,
    // NOT run the draft a third time.
    row.draftStatus = 'pending';
    row.draftAttempts = MAX_ATTEMPTS;
    row.draftRetryAt = new Date(Date.now() - 1);
    row.draftMessage = msgs[0];
    expect(await svc.runSweep()).toBe(0);
    expect(draft).toHaveBeenCalledTimes(2); // the draft function was never called again
    expect(row).toMatchObject({
      draftStatus: 'failed',
      draftAttempts: MAX_ATTEMPTS,
      draftRetryAt: null,
    });
  });

  it('F-8: a draft that never settles is bounded by DRAFT_TIMEOUT_MS and parked', async () => {
    jest.useFakeTimers();
    try {
      const draft = jest.fn((..._a: unknown[]) => new Promise(() => undefined));
      const { svc, claims } = make({
        mailboxes: [agentBox()],
        poll: async () => ({
          cursor: '2026-07-02T00:00:00Z',
          newMessages: [m('a', '2026-07-02T00:00:00Z')],
        }),
        draftReplyForInbound: draft,
      });
      const run = svc.runSweep();
      await jest.advanceTimersByTimeAsync(DRAFT_TIMEOUT_MS + 1);
      expect(await run).toBe(1);
      expect([...claims.rows.values()][0]).toMatchObject({
        draftStatus: 'pending',
        draftAttempts: 1,
      });
      // EO168-R2-P3-3: the timed-out draft is told to stop.
      const signal = draft.mock.calls[0][3] as AbortSignal;
      expect(signal.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
