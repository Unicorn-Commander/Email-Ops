import { InboundWatcherService } from './inbound-watcher.service';
import { BUSINESS_TIME_ZONE } from '../common/business-time';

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
    const findMany = jest.fn().mockResolvedValue(opts.mailboxes);
    const rulesFindMany = opts.rulesFindMany ?? jest.fn().mockResolvedValue(opts.rules ?? []);
    const applyInbound = opts.applyInbound ?? jest.fn().mockResolvedValue({ matched: 0, applied: 0 });
    const draftReplyForInbound = opts.draftReplyForInbound ?? jest.fn().mockImplementation(() => Promise.resolve('drafted'));
    const prisma = {
      systemClient: { mailboxAccount: { findMany }, mailRule: { findMany: rulesFindMany } },
      withWorkspace: jest.fn((_ws: string, _uc: string, cb: any) =>
        cb({
          mailboxAccount: { update },
          inboundProcessedMessage: {
            findUnique: jest.fn().mockResolvedValue(null),
            create: jest.fn().mockResolvedValue({}),
            deleteMany: jest.fn().mockResolvedValue({}),
          },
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
      { draftReplyForInbound } as any,
    );
    return { svc, classifyInbound, update, findMany, stalwart, mailProvider, rulesFindMany, applyInbound, draftReplyForInbound };
  }

  afterEach(() => {
    delete process.env.INBOUND_WATCHER_ENABLED;
    delete process.env.INBOUND_WATCHER_EXTERNAL_ENABLED;
  });

  it('classifies each new message and advances the cursor to the high-water mark', async () => {
    const { svc, classifyInbound, update } = make({
      mailboxes: [
        { id: 'mb1', workspaceId: 'ws1', emailAddress: 'a@x.test', inboundCursor: '2026-01-01T00:00:00Z', ownerKind: 'SHARED' },
      ],
      poll: async () => ({
        cursor: '2026-02-01T00:00:00Z',
        newMessages: [
          { threadId: 't1', fromAddress: 'p@q.test', subject: 'hi', receivedAt: '2026-01-15T00:00:00Z' },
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
    expect(update).toHaveBeenCalledWith({ where: { id: 'mb1' }, data: { inboundCursor: '2026-02-01T00:00:00Z' } });
  });

  it('gates external polling behind INBOUND_WATCHER_EXTERNAL_ENABLED (default → sovereign-only query)', async () => {
    const { svc, findMany } = make({ mailboxes: [], poll: async () => ({ cursor: null, newMessages: [] }) });
    await svc.runSweep();
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { active: true, provider: 'stalwart' } }));
    findMany.mockClear();
    process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = 'true';
    await svc.runSweep();
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { active: true } }));
  });

  it('polls an EXTERNAL (gmail/microsoft) mailbox through the provider port, not James', async () => {
    process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = 'true';
    const { svc, classifyInbound, update, stalwart, mailProvider } = make({
      mailboxes: [
        { id: 'mbx', workspaceId: 'ws1', emailAddress: 'aaron@x.tech', provider: 'gmail', inboundCursor: '2026-01-01T00:00:00Z', ownerKind: 'HUMAN' },
      ],
      poll: async () => ({ cursor: null, newMessages: [] }), // sovereign path (unused here)
      providerPoll: async () => ({
        // The provider's cursor fence is the NEWEST message's id/time, not a
        // separate epoch: the message below carries the cursor forward.
        cursor: '2026-01-20T00:00:00Z',
        newMessages: [{ threadId: 'tg', fromAddress: 'sender@ext.com', subject: 'ext', receivedAt: '2026-01-20T00:00:00Z' }],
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
    expect(update).toHaveBeenCalledWith({ where: { id: 'mbx' }, data: { inboundCursor: '2026-01-20T00:00:00Z' } });
  });

  it('baselines a fresh mailbox: advances the cursor, classifies nothing', async () => {
    const { svc, classifyInbound, update } = make({
      mailboxes: [{ id: 'mb1', workspaceId: 'ws1', emailAddress: 'a@x.test', inboundCursor: null, ownerKind: 'SHARED' }],
      poll: async () => ({ cursor: '2026-02-01T00:00:00Z', newMessages: [] }),
    });
    expect(await svc.runSweep()).toBe(0);
    expect(classifyInbound).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({ where: { id: 'mb1' }, data: { inboundCursor: '2026-02-01T00:00:00Z' } });
  });

  it('still classifies mail delivered to an AGENT mailbox (reply-routing seam)', async () => {
    const { svc, classifyInbound } = make({
      mailboxes: [{ id: 'mba', workspaceId: 'ws1', emailAddress: 'agent@x.test', inboundCursor: 'c', ownerKind: 'AGENT' }],
      poll: async () => ({
        cursor: 'd',
        newMessages: [{ threadId: 'ta', fromAddress: 'human@x.test', subject: 'help', receivedAt: 'd' }],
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

  it('hands an AGENT-mailbox message to the agent-reply runtime (fire-and-forget)', async () => {
    const { svc, draftReplyForInbound } = make({
      mailboxes: [{ id: 'mba', workspaceId: 'ws1', emailAddress: 'agent@x.test', inboundCursor: 'c', ownerKind: 'AGENT' }],
      poll: async () => ({
        cursor: 'd',
        newMessages: [{ threadId: 'ta', fromAddress: 'human@x.test', subject: 'help', receivedAt: 'd' }],
      }),
    });
    expect(await svc.runSweep()).toBe(1);
    expect(draftReplyForInbound).toHaveBeenCalledWith(
      'ws1',
      { id: 'mba', emailAddress: 'agent@x.test', workspaceId: 'ws1' },
      expect.objectContaining({ threadId: 'ta', fromAddress: 'human@x.test', subject: 'help' }),
    );
  });

  it('does NOT hand spam delivered to an AGENT mailbox to the reply runtime', async () => {
    const { svc, classifyInbound, draftReplyForInbound } = make({
      mailboxes: [{ id: 'mba', workspaceId: 'ws1', emailAddress: 'contact@x.test', inboundCursor: 'c', ownerKind: 'AGENT' }],
      poll: async () => ({
        cursor: 'd',
        newMessages: [{ threadId: 'spam-thread', fromAddress: 'bulk@spam.test', subject: 'buy now', receivedAt: 'd' }],
      }),
    });
    classifyInbound.mockResolvedValueOnce({ disposition: 'SPAM' });

    expect(await svc.runSweep()).toBe(1);
    expect(draftReplyForInbound).not.toHaveBeenCalled();
  });

  it('does NOT invoke the agent-reply runtime for non-AGENT mailboxes', async () => {
    const { svc, draftReplyForInbound } = make({
      mailboxes: [{ id: 'mb1', workspaceId: 'ws1', emailAddress: 'a@x.test', inboundCursor: 'c', ownerKind: 'SHARED' }],
      poll: async () => ({
        cursor: 'd',
        newMessages: [{ threadId: 't1', fromAddress: 'p@q.test', subject: 'hi', receivedAt: 'd' }],
      }),
    });
    expect(await svc.runSweep()).toBe(1);
    expect(draftReplyForInbound).not.toHaveBeenCalled();
  });

  it('an agent-reply failure does NOT advance the cursor past its message (EO-SW-1)', async () => {
    const messages = [
      { threadId: 'ta', fromAddress: 'human@x.test', subject: 'help', receivedAt: '2026-06-01T00:00:00Z' },
    ];
    const classifyInbound = jest.fn().mockResolvedValue({});
    const update = jest.fn().mockResolvedValue({});
    const prisma = makeDedupePrisma(
      [{ id: 'mba', workspaceId: 'ws1', emailAddress: 'agent@x.test', inboundCursor: '2026-05-01T00:00:00Z', ownerKind: 'AGENT' }],
      update,
    );
    const draftReplyForInbound = jest.fn().mockRejectedValue(new Error('llm exploded'));
    const svc = new InboundWatcherService(
      prisma as any,
      { pollInbound: jest.fn().mockResolvedValue({ cursor: '2026-06-01T00:00:00Z', newMessages: messages }) } as any,
      { handles: jest.fn().mockReturnValue(false) } as any,
      { classifyInbound } as any,
      { applyInbound: jest.fn() } as any,
      { draftReplyForInbound } as any,
    );
    expect(await svc.runSweep()).toBe(0);
    expect(classifyInbound).toHaveBeenCalledTimes(1);
    // The failed draft's message is NOT processed: its claim is rolled back
    // and the cursor does NOT advance past it, so the next sweep re-drafts it.
    expect(update).not.toHaveBeenCalled();
    expect(draftReplyForInbound).toHaveBeenCalledTimes(1);
  });

  it('degrade-clean: a null poll classifies nothing and leaves the cursor untouched', async () => {
    const { svc, classifyInbound, update } = make({
      mailboxes: [{ id: 'mb1', workspaceId: 'ws1', emailAddress: 'a@x.test', inboundCursor: 'c', ownerKind: 'SHARED' }],
      poll: async () => null,
    });
    await svc.runSweep();
    expect(classifyInbound).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  function makeDedupePrisma(mailboxes: any[], update: jest.Mock, rules: any[] = []) {
    const records = new Map<string, any>();
    return {
      systemClient: { mailboxAccount: { findMany: jest.fn().mockResolvedValue(mailboxes) }, mailRule: { findMany: jest.fn().mockResolvedValue(rules) } },
      withWorkspace: jest.fn((_ws: string, _uc: string, cb: any) =>
        cb({
          mailboxAccount: { update },
          inboundProcessedMessage: {
            findUnique: jest.fn(({ where }: any) => Promise.resolve(records.get(where.mailboxId_messageKey.messageKey) ?? null)),
            create: jest.fn(({ data }: any) => {
              records.set(data.messageKey, data);
              return Promise.resolve(data);
            }),
            deleteMany: jest.fn().mockResolvedValue({}),
          },
        }),
      ),
    };
  }

  it('one failing mailbox does not fail the whole sweep', async () => {
    const classifyInbound = jest.fn().mockResolvedValue({});
    const update = jest.fn().mockResolvedValue({});
    const prisma = makeDedupePrisma(
      [
        { id: 'mb1', workspaceId: 'ws1', emailAddress: 'bad@x.test', inboundCursor: '2026-03-01T00:00:00Z', ownerKind: 'SHARED' },
        { id: 'mb2', workspaceId: 'ws2', emailAddress: 'ok@x.test', inboundCursor: '2026-03-01T00:00:00Z', ownerKind: 'SHARED' },
      ],
      update,
    );
    const stalwart = {
      pollInbound: jest
        .fn()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({
          cursor: '2026-03-01T00:00:00Z',
          newMessages: [{ threadId: 't9', fromAddress: 'z@z.test', subject: 's', receivedAt: '2026-03-01T00:00:00Z' }],
        }),
    };
    const svc = new InboundWatcherService(
      prisma as any,
      stalwart as any,
      { handles: jest.fn().mockReturnValue(false), pollInbound: jest.fn() } as any,
      { classifyInbound } as any,
      { applyInbound: jest.fn() } as any,
      { draftReplyForInbound: jest.fn().mockResolvedValue(null) } as any,
    );
    expect(await svc.runSweep()).toBe(1);
    expect(classifyInbound).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('a re-sweep of a half-processed batch does not re-draft the claimed message (Kit F92)', async () => {
    const records = new Map<string, { mailboxId: string; messageKey: string }>();
    const messages = [
      { threadId: 'ta', messageId: 'msg-1', fromAddress: 'human@x.test', subject: 'help', receivedAt: '2026-06-01T00:00:00Z' },
    ];
    const classifyInbound = jest.fn().mockResolvedValue({});
    const update = jest.fn().mockResolvedValue({});
    const findMany = jest.fn().mockResolvedValue([
      { id: 'mba', workspaceId: 'ws1', emailAddress: 'agent@x.test', inboundCursor: '2026-05-01T00:00:00Z', ownerKind: 'AGENT' },
    ]);
    const findUnique = jest.fn(({ where }: any) =>
      Promise.resolve(records.get(where.mailboxId_messageKey.messageKey) ?? null),
    );
    const create = jest.fn(({ data }: any) => {
      records.set(data.messageKey, data);
      return Promise.resolve(data);
    });
    const prisma = {
      systemClient: { mailboxAccount: { findMany }, mailRule: { findMany: jest.fn().mockResolvedValue([]) } },
      withWorkspace: jest.fn((_ws: string, _uc: string, cb: any) =>
        cb({ mailboxAccount: { update }, inboundProcessedMessage: { findUnique, create, deleteMany: jest.fn() } }),
      ),
    };
    const draftReplyForInbound = jest.fn().mockResolvedValue('drafted');
    const svc = new InboundWatcherService(
      prisma as any,
      { pollInbound: jest.fn().mockResolvedValue({ cursor: '2026-06-01T00:00:00Z', newMessages: messages }) } as any,
      { handles: jest.fn().mockReturnValue(false) } as any,
      { classifyInbound } as any,
      { applyInbound: jest.fn() } as any,
      { draftReplyForInbound } as any,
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
        { id: 'mb1', workspaceId: 'ws1', emailAddress: 'a@x.test', inboundCursor: 'c', ownerKind: 'SHARED' },
        { id: 'mb2', workspaceId: 'ws2', emailAddress: 'b@y.test', inboundCursor: 'c', ownerKind: 'SHARED' },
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
    expect(rulesFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { enabled: true } }));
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
        { id: 'mb1', workspaceId: 'ws1', emailAddress: 'a@x.test', inboundCursor: 'c', ownerKind: 'SHARED' },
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
      [{ id: 'mb1', workspaceId: 'ws1', emailAddress: 'a@x.test', inboundCursor: '2026-03-01T00:00:00Z', ownerKind: 'SHARED' }],
      update,
      [ruleRow],
    );
    const svc = new InboundWatcherService(
      prisma as any,
      {
        pollInbound: jest.fn().mockResolvedValue({
          cursor: '2026-04-01T00:00:00Z',
          newMessages: [{ threadId: 't1', fromAddress: 'p@q.test', subject: 'hi', receivedAt: '2026-04-01T00:00:00Z' }],
        }),
      } as any,
      { handles: jest.fn().mockReturnValue(false) } as any,
      { classifyInbound } as any,
      { applyInbound: jest.fn().mockRejectedValue(new Error('rules exploded')) } as any,
      { draftReplyForInbound: jest.fn() } as any,
    );
    expect(await svc.runSweep()).toBe(0);
    expect(classifyInbound).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('a rules PRELOAD failure degrades clean: the sweep still classifies + advances', async () => {
    const { svc, classifyInbound, update, applyInbound } = make({
      mailboxes: [
        { id: 'mb1', workspaceId: 'ws1', emailAddress: 'a@x.test', inboundCursor: 'c', ownerKind: 'SHARED' },
      ],
      rulesFindMany: jest.fn().mockRejectedValue(new Error('relation "mail_rules" does not exist')),
      poll: async () => ({
        cursor: '2026-05-01T00:00:00Z',
        newMessages: [{ threadId: 't1', fromAddress: 'p@q.test', subject: 'hi', receivedAt: '2026-05-01T00:00:00Z' }],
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
});
