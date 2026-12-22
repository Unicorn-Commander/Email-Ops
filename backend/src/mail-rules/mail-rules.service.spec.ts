import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { workspaceInactiveProblem } from '../common/workspace/membership.service';
import { PrismaService } from '../prisma/prisma.service';
import { inboundProcessingForProvider } from '../common/workspace/feature-flags';
import { StalwartPort } from '../stalwart/stalwart.port';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { MailRulesService } from './mail-rules.service';

describe('MailRulesService', () => {
  const WS = 'ws-1';
  const UC = 'uc-1';
  const mailbox = {
    id: 'mb-1',
    ownerKind: 'SHARED',
    ownerKey: null,
    provider: 'stalwart',
    active: true,
  };

  function ruleRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 'rule-1',
      workspaceId: WS,
      mailboxId: 'mb-1',
      name: 'Newsletters to folder',
      enabled: true,
      priority: 10,
      match: { all: [{ field: 'fromDomain', op: 'equals', value: 'news.test' }] },
      actions: [{ type: 'MOVE_TO_FOLDER', value: 'fld-9' }],
      hitCount: 0,
      lastHitAt: null,
      createdBy: UC,
      createdAt: new Date('2026-07-18T10:00:00.000Z'),
      updatedAt: new Date('2026-07-18T10:00:00.000Z'),
      ...overrides,
    };
  }

  function make(
    opts: {
      tx?: Record<string, unknown>;
      systemClient?: Record<string, unknown>;
      suppressions?: { findSuppressedInTx: jest.Mock };
      membership?: { assertWorkspaceActive: jest.Mock };
      // EO-FWD-1 r2: simulate a gate dependency absent from DI (the fail-
      // closed case — the forward must NOT be sent).
      omitSuppressions?: boolean;
      omitMembership?: boolean;
      // The sovereign engine name bound to the StalwartPort double (default
      // 'james' — the engine that actually polls sovereign inbound).
      engine?: 'james' | 'stalwart';
    } = {},
  ) {
    // EO-FWD-1 r2: stateful mail_rule_forwards double — create() appends a row
    // with createdAt = now (like the real claim), and count() answers the cap
    // helper's window query, so a forward's own record is what the NEXT cap
    // check counts.
    const forwardRows: Array<{ workspaceId: string; createdAt: Date }> = [];
    const tx = opts.tx ?? {
      mailboxAccount: {
        findFirst: jest.fn().mockResolvedValue(mailbox),
        findMany: jest.fn().mockResolvedValue([{ emailAddress: 'founder@acme.test' }]),
      },
      mailDomain: { findMany: jest.fn().mockResolvedValue([]) },
      mailRule: {
        findMany: jest.fn().mockResolvedValue([ruleRow()]),
        findFirst: jest.fn().mockResolvedValue(ruleRow()),
        count: jest.fn().mockResolvedValue(0),
        aggregate: jest.fn().mockResolvedValue({ _max: { priority: null } }),
        create: jest
          .fn()
          .mockImplementation(async ({ data }: { data: Record<string, unknown> }) =>
            ruleRow({ ...data }),
          ),
        update: jest
          .fn()
          .mockImplementation(async ({ data }: { data: Record<string, unknown> }) =>
            ruleRow({ ...data }),
          ),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      agentInboxItem: {
        create: jest.fn().mockResolvedValue({ id: 'notice-1' }),
      },
      mailRuleForward: {
        create: jest.fn(async ({ data }: { data: { workspaceId: string } }) => {
          const row = { workspaceId: data.workspaceId, createdAt: new Date() };
          forwardRows.push(row);
          return { id: `forward-${forwardRows.length}` };
        }),
        count: jest.fn(
          async ({ where }: { where: { workspaceId: string; createdAt: { gte: Date } } }) =>
            forwardRows.filter(
              (r) => r.workspaceId === where.workspaceId && r.createdAt >= where.createdAt.gte,
            ).length,
        ),
      },
      // EO-FWD-1: the forward gate reuses assertWorkspaceSendCap, whose raw
      // lock calls + usage read run against these fakes (cap is env-gated).
      $queryRaw: jest.fn().mockResolvedValue([{ v: '0' }]),
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      $executeRaw: jest.fn().mockResolvedValue(1),
      emailMessage: {
        findMany: jest.fn().mockResolvedValue([]),
        delete: jest.fn(),
        deleteMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
    };
    const systemClient = opts.systemClient ?? {
      mailRule: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const prisma = {
      systemClient,
      withWorkspace: jest.fn((_ws: string, _uc: string | null, fn: (t: unknown) => unknown) =>
        fn(tx),
      ),
    } as unknown as PrismaService;
    const stalwart = {
      name: opts.engine ?? 'james',
      moveThreadToMailbox: jest.fn().mockResolvedValue(true),
      moveThreadToFolder: jest.fn().mockResolvedValue(true),
      setThreadRead: jest.fn().mockResolvedValue(true),
      getThreadDetail: jest.fn().mockResolvedValue([]),
      getMessageDetail: jest.fn().mockResolvedValue(null),
      downloadBlob: jest.fn().mockResolvedValue(null),
      uploadBlob: jest.fn().mockResolvedValue({
        blobId: 'uploaded-original',
        type: 'message/rfc822',
        size: 32,
      }),
      send: jest.fn().mockResolvedValue({
        accepted: true,
        providerMessageId: 'forwarded-1',
        threadId: 'forward-thread-1',
        lane: 'james',
      }),
    } as unknown as StalwartPort;
    const mailProvider = {
      handles: jest.fn().mockReturnValue(false),
      archiveThread: jest.fn().mockResolvedValue(true),
      trashThread: jest.fn().mockResolvedValue(true),
      setThreadRead: jest.fn().mockResolvedValue(true),
    } as unknown as MailProviderPort;
    // EO-FWD-1 / EO-STATE-FU-1: the forward gate reuses SuppressionService
    // (suppression lookup) and MembershipService (workspace lock) — REQUIRED
    // ctor params since EO-FWD-1 r2 (a send gate fails closed), so every
    // double passes them unless a test omits one on purpose.
    const suppressions = opts.omitSuppressions
      ? undefined
      : (opts.suppressions ?? { findSuppressedInTx: jest.fn().mockResolvedValue(null) });
    const membership = opts.omitMembership
      ? undefined
      : (opts.membership ?? { assertWorkspaceActive: jest.fn().mockResolvedValue(undefined) });
    const Ctor = MailRulesService as unknown as new (...args: unknown[]) => MailRulesService;
    const service = new Ctor(prisma, stalwart, mailProvider, suppressions, membership);
    return {
      service,
      prisma,
      tx: tx as any,
      systemClient: systemClient as any,
      stalwart: stalwart as any,
      mailProvider: mailProvider as any,
      suppressions: suppressions as any,
      membership: membership as any,
    };
  }

  const inboundMsg = {
    threadId: 'thr-1',
    fromAddress: 'digest@news.test',
    subject: 'Weekly digest',
  };

  // ---------------------------------------------------------------- CRUD

  it('lists rules for one mailbox ordered by priority asc (snake_case views) + the mailbox processing state', async () => {
    const { service, tx } = make();
    // The fixture mailbox is a sovereign (stalwart) one; with the master
    // switch on it processes automatically, so the list reports 'on'.
    process.env.INBOUND_WATCHER_ENABLED = 'true';
    const out = await service.list(WS, UC, 'mb-1');
    delete process.env.INBOUND_WATCHER_ENABLED;

    expect(tx.mailRule.findMany).toHaveBeenCalledWith({
      where: { workspaceId: WS, mailboxId: 'mb-1' },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
    });
    expect(out.rules).toHaveLength(1);
    expect(out.processing).toBe('on');
    expect(out.rules[0]).toMatchObject({
      id: 'rule-1',
      mailbox_id: 'mb-1',
      name: 'Newsletters to folder',
      enabled: true,
      priority: 10,
      hit_count: 0,
      last_hit_at: null,
    });
    expect(out.rules[0].match).toEqual({
      all: [{ field: 'fromDomain', op: 'equals', value: 'news.test' }],
    });
    expect(out.rules[0].actions).toEqual([{ type: 'MOVE_TO_FOLDER', value: 'fld-9' }]);
  });

  describe('list processing state (provider x the two watcher switches)', () => {
    const saveEnv = () => ({
      master: process.env.INBOUND_WATCHER_ENABLED,
      external: process.env.INBOUND_WATCHER_EXTERNAL_ENABLED,
    });
    const setEnv = (master: string, external: string) => {
      process.env.INBOUND_WATCHER_ENABLED = master;
      process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = external;
    };
    const restoreEnv = (saved: { master: string; external: string }) => {
      if (saved.master === undefined) delete process.env.INBOUND_WATCHER_ENABLED;
      else process.env.INBOUND_WATCHER_ENABLED = saved.master;
      if (saved.external === undefined) delete process.env.INBOUND_WATCHER_EXTERNAL_ENABLED;
      else process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = saved.external;
    };

    const makeFor = (
      provider: string,
      engine: 'james' | 'stalwart' = 'james',
      active: boolean = true,
    ) => {
      const { service } = make({
        engine,
        tx: {
          mailboxAccount: {
            findFirst: jest.fn().mockResolvedValue({ ...mailbox, provider, active }),
            findMany: jest.fn().mockResolvedValue([]),
          },
          mailDomain: { findMany: jest.fn().mockResolvedValue([]) },
          mailRule: { findMany: jest.fn().mockResolvedValue([]) },
        },
      } as any);
      return service;
    };

    it('sovereign (stalwart) on the James engine: on with the master switch on, off with it off', async () => {
      const service = makeFor('stalwart', 'james');
      let saved = saveEnv();
      setEnv('true', 'false');
      expect((await service.list(WS, UC, 'mb-1')).processing).toBe('on');
      setEnv('false', 'true');
      expect((await service.list(WS, UC, 'mb-1')).processing).toBe('off');
      restoreEnv(saved);
    });

    it('sovereign (stalwart) on the legacy engine: off even with both switches on', async () => {
      // The legacy Stalwart engine has no inbound poll — the watcher polls
      // sovereign inboxes through the engine, and only James polls — so the
      // mailbox never processes under it, no matter what the switches say.
      const service = makeFor('stalwart', 'stalwart');
      let saved = saveEnv();
      setEnv('true', 'true');
      expect((await service.list(WS, UC, 'mb-1')).processing).toBe('off');
      restoreEnv(saved);
    });

    it('external OAuth (gmail): needs BOTH switches, off if either is off', async () => {
      const service = makeFor('gmail');
      let saved = saveEnv();
      setEnv('true', 'false');
      expect((await service.list(WS, UC, 'mb-1')).processing).toBe('off');
      setEnv('false', 'true');
      expect((await service.list(WS, UC, 'mb-1')).processing).toBe('off');
      setEnv('true', 'true');
      expect((await service.list(WS, UC, 'mb-1')).processing).toBe('on');
      restoreEnv(saved);
    });

    it('microsoft behaves exactly like gmail (both switches required)', async () => {
      const service = makeFor('microsoft');
      let saved = saveEnv();
      setEnv('true', 'true');
      expect((await service.list(WS, UC, 'mb-1')).processing).toBe('on');
      setEnv('true', 'false');
      expect((await service.list(WS, UC, 'mb-1')).processing).toBe('off');
      restoreEnv(saved);
    });

    it('external_imap is never polled: off no matter what the switches say', async () => {
      const service = makeFor('external_imap');
      let saved = saveEnv();
      setEnv('true', 'true');
      expect((await service.list(WS, UC, 'mb-1')).processing).toBe('off');
      restoreEnv(saved);
    });

    it('an inactive mailbox is off: the watcher never polls it, on the polling engine with the master on', async () => {
      const service = makeFor('stalwart', 'james', false);
      let saved = saveEnv();
      setEnv('true', 'true');
      expect((await service.list(WS, UC, 'mb-1')).processing).toBe('off');
      restoreEnv(saved);
    });

    it('a mailbox waiting for a new sign-in is off, like an inactive one', async () => {
      // The sweep skips a stamped mailbox until the sign-in is repaired, so
      // its rules do not run in that time (james engine, master on, active).
      const { service } = make({
        tx: {
          mailboxAccount: {
            findFirst: jest.fn().mockResolvedValue({
              ...mailbox,
              needsReconnectAt: new Date('2026-12-20T00:00:00.000Z'),
            }),
            findMany: jest.fn().mockResolvedValue([]),
          },
          mailDomain: { findMany: jest.fn().mockResolvedValue([]) },
          mailRule: { findMany: jest.fn().mockResolvedValue([]) },
        },
      } as any);
      let saved = saveEnv();
      setEnv('true', 'true');
      expect((await service.list(WS, UC, 'mb-1')).processing).toBe('off');
      restoreEnv(saved);
    });
  });

  describe('inboundProcessingForProvider (engine x provider, the pure resolution)', () => {
    const saveEnv = () => ({
      master: process.env.INBOUND_WATCHER_ENABLED,
      external: process.env.INBOUND_WATCHER_EXTERNAL_ENABLED,
    });
    const setEnv = (master: string, external: string) => {
      process.env.INBOUND_WATCHER_ENABLED = master;
      process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = external;
    };
    const restoreEnv = (saved: { master: string; external: string }) => {
      if (saved.master === undefined) delete process.env.INBOUND_WATCHER_ENABLED;
      else process.env.INBOUND_WATCHER_ENABLED = saved.master;
      if (saved.external === undefined) delete process.env.INBOUND_WATCHER_EXTERNAL_ENABLED;
      else process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = saved.external;
    };

    it('a sovereign (stalwart) mailbox is on only when the engine is the one that polls (james)', () => {
      const saved = saveEnv();
      setEnv('true', 'false');
      expect(inboundProcessingForProvider('stalwart', 'james', true)).toBe('on');
      expect(inboundProcessingForProvider('stalwart', 'stalwart', true)).toBe('off');
      expect(inboundProcessingForProvider('stalwart', 'none', true)).toBe('off');
      restoreEnv(saved);
    });

    it('an external OAuth mailbox is polled by the connected-account engine, so the sovereign engine is irrelevant', () => {
      const saved = saveEnv();
      setEnv('true', 'true');
      expect(inboundProcessingForProvider('gmail', 'james', true)).toBe('on');
      expect(inboundProcessingForProvider('gmail', 'stalwart', true)).toBe('on');
      expect(inboundProcessingForProvider('gmail', 'none', true)).toBe('on');
      setEnv('true', 'false');
      expect(inboundProcessingForProvider('gmail', 'james', true)).toBe('off');
      expect(inboundProcessingForProvider('microsoft', 'stalwart', true)).toBe('off');
      restoreEnv(saved);
    });

    it('with the master switch off, every provider and engine is off', () => {
      const saved = saveEnv();
      setEnv('false', 'true');
      for (const engine of ['james', 'stalwart', 'none'] as const) {
        expect(inboundProcessingForProvider('stalwart', engine, true)).toBe('off');
        expect(inboundProcessingForProvider('gmail', engine, true)).toBe('off');
        expect(inboundProcessingForProvider('microsoft', engine, true)).toBe('off');
        expect(inboundProcessingForProvider('external_imap', engine, true)).toBe('off');
      }
      restoreEnv(saved);
    });

    it('an inactive mailbox is off for every provider and engine, switches on or off', () => {
      // The watcher only picks up active: true mailboxes, so an inactive one
      // never processes, whatever the switches and the engine say.
      const saved = saveEnv();
      setEnv('true', 'true');
      for (const engine of ['james', 'stalwart', 'none'] as const) {
        expect(inboundProcessingForProvider('stalwart', engine, false)).toBe('off');
        expect(inboundProcessingForProvider('gmail', engine, false)).toBe('off');
        expect(inboundProcessingForProvider('microsoft', engine, false)).toBe('off');
      }
      setEnv('false', 'false');
      for (const engine of ['james', 'stalwart', 'none'] as const) {
        expect(inboundProcessingForProvider('stalwart', engine, false)).toBe('off');
        expect(inboundProcessingForProvider('gmail', engine, false)).toBe('off');
      }
      restoreEnv(saved);
    });

    it('a mailbox waiting for a new sign-in is off for every provider and engine, switches on', () => {
      // The sweep skips a stamped mailbox until the sign-in is repaired, so
      // its rules do not run in that time.
      const saved = saveEnv();
      setEnv('true', 'true');
      for (const engine of ['james', 'stalwart', 'none'] as const) {
        expect(inboundProcessingForProvider('stalwart', engine, true, true)).toBe('off');
        expect(inboundProcessingForProvider('gmail', engine, true, true)).toBe('off');
        expect(inboundProcessingForProvider('microsoft', engine, true, true)).toBe('off');
      }
      restoreEnv(saved);
    });
  });

  it('creates a rule with auto-assigned priority = max + 10 and sanitized JSON', async () => {
    const { service, tx } = make();
    (tx.mailRule.aggregate as jest.Mock).mockResolvedValue({ _max: { priority: 30 } });

    const out = await service.create(WS, UC, 'mb-1', {
      name: '  VIP to top  ',
      match: { any: [{ field: 'from', op: 'equals', value: 'ceo@big.test' }, { bogus: true }] },
      actions: [{ type: 'MARK_READ', junk: 'dropped' }],
    });

    expect(tx.mailRule.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: WS,
        mailboxId: 'mb-1',
        name: 'VIP to top', // trimmed
        enabled: true,
        priority: 40,
        // The PARSED forms are stored — junk keys and malformed children dropped.
        match: { any: [{ field: 'from', op: 'equals', value: 'ceo@big.test' }] },
        actions: [{ type: 'MARK_READ' }],
        createdBy: UC,
      }),
    });
    expect(out.priority).toBe(40);
  });

  it('assigns priority 10 to the first rule of a mailbox', async () => {
    const { service, tx } = make();
    await service.create(WS, UC, 'mb-1', {
      name: 'First',
      match: { all: [{ field: 'subject', op: 'contains', value: 'invoice' }] },
      actions: [{ type: 'ARCHIVE' }],
    });
    expect(tx.mailRule.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ priority: 10 }),
    });
  });

  it('rejects an empty match ({} and nested-empty groups)', async () => {
    const { service, tx } = make();
    await expect(
      service.create(WS, UC, 'mb-1', { name: 'x', match: {}, actions: [{ type: 'ARCHIVE' }] }),
    ).rejects.toThrow('match must contain at least one condition');
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'x',
        match: { all: [{ any: [] }] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.mailRule.create).not.toHaveBeenCalled();
  });

  it('accepts an ANY match and a grouped ALL-of-ANYs match, storing the parsed forms', async () => {
    const { service, tx } = make();
    const grouped = {
      all: [
        {
          any: [
            { field: 'fromDomain', op: 'equals', value: 'acme.test' },
            { field: 'fromDomain', op: 'equals', value: 'other.test' },
          ],
        },
        {
          any: [
            { field: 'subject', op: 'contains', value: 'receipt' },
            { field: 'subject', op: 'contains', value: 'invoice' },
          ],
        },
      ],
    };
    await service.create(WS, UC, 'mb-1', {
      name: 'Grouped',
      match: grouped,
      actions: [{ type: 'ARCHIVE' }],
    });
    expect(tx.mailRule.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ match: grouped }),
    });

    await service.create(WS, UC, 'mb-1', {
      name: 'Any',
      match: { any: [{ field: 'from', op: 'equals', value: 'a@b.test' }] },
      actions: [{ type: 'ARCHIVE' }],
    });
    expect(tx.mailRule.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        match: { any: [{ field: 'from', op: 'equals', value: 'a@b.test' }] },
      }),
    });
  });

  it('rejects a match node that sets both "all" and "any" (create AND patch)', async () => {
    const { service, tx } = make();
    const both = {
      all: [{ field: 'from', op: 'contains', value: 'a' }],
      any: [{ field: 'subject', op: 'contains', value: 'b' }],
    };
    await expect(
      service.create(WS, UC, 'mb-1', { name: 'x', match: both, actions: [{ type: 'ARCHIVE' }] }),
    ).rejects.toThrow('match node must use either "all" or "any", not both');
    // Same fence on a nested group.
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'x',
        match: { all: [both] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).rejects.toThrow('match node must use either "all" or "any", not both');
    await expect(service.update(WS, UC, 'mb-1', 'rule-1', { match: both })).rejects.toThrow(
      'match node must use either "all" or "any", not both',
    );
    expect(tx.mailRule.create).not.toHaveBeenCalled();
    expect(tx.mailRule.update).not.toHaveBeenCalled();
  });

  it('caps the match tree: ≤5 groups, ≤10 conditions per group / top level', async () => {
    const { service, tx } = make();
    const cond = (value: string) => ({ field: 'subject' as const, op: 'contains' as const, value });
    const group = (value: string) => ({ any: [cond(value)] });

    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'too many groups',
        match: { all: Array.from({ length: 6 }, (_, i) => group(`g${i}`)) },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).rejects.toThrow('match supports at most 5 groups.');

    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'too many top-level conditions',
        match: { all: Array.from({ length: 11 }, (_, i) => cond(`c${i}`)) },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).rejects.toThrow('match supports at most 10 conditions per group.');

    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'too many grouped conditions',
        match: { all: [{ any: Array.from({ length: 11 }, (_, i) => cond(`c${i}`)) }] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).rejects.toThrow('match supports at most 10 conditions per group.');

    // At the caps exactly, the rule is accepted.
    await service.create(WS, UC, 'mb-1', {
      name: 'at cap',
      match: { all: Array.from({ length: 5 }, (_, i) => group(`g${i}`)) },
      actions: [{ type: 'ARCHIVE' }],
    });
    expect(tx.mailRule.create).toHaveBeenCalledTimes(1);
  });

  it('rejects group-in-group nesting and empty groups with clear messages', async () => {
    const { service, tx } = make();
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'too deep',
        match: { all: [{ any: [{ all: [{ field: 'from', op: 'contains', value: 'a' }] }] }] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).rejects.toThrow('match groups nest one level deep: a group may contain only conditions');

    // An empty group beside a real condition is a rule that can NEVER match
    // (empty ANY matches nothing) — refuse it loudly instead of storing it.
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'dead group',
        match: { all: [{ field: 'from', op: 'contains', value: 'a' }, { any: [] }] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).rejects.toThrow('match groups must contain at least one condition');
    expect(tx.mailRule.create).not.toHaveBeenCalled();
  });

  it('rejects LABEL actions (not supported yet)', async () => {
    const { service } = make();
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'x',
        match: { all: [{ field: 'from', op: 'equals', value: 'a@b.test' }] },
        actions: [{ type: 'LABEL', value: 'red' }, { type: 'ARCHIVE' }],
      }),
    ).rejects.toThrow('LABEL is not supported yet');
  });

  it('accepts NOTIFY notes and FORWARD_COPY destinations owned by the workspace', async () => {
    const { service, tx } = make();
    (tx.mailboxAccount.findMany as jest.Mock).mockResolvedValue([
      { emailAddress: 'owner@workspace.test' },
      { emailAddress: 'connected@gmail.test' },
    ]);
    (tx.mailDomain.findMany as jest.Mock).mockResolvedValue([{ domain: 'bound.test' }]);

    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'Notify and forward',
        match: { all: [{ field: 'subject', op: 'contains', value: 'urgent' }] },
        actions: [
          { type: 'NOTIFY', value: 'Please review' },
          { type: 'FORWARD_COPY', value: 'owner@workspace.test' },
        ],
      }),
    ).resolves.toBeDefined();
    expect(tx.mailRule.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actions: [
          { type: 'NOTIFY', value: 'Please review' },
          { type: 'FORWARD_COPY', value: 'owner@workspace.test' },
        ],
      }),
    });

    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'Bound domain forward',
        match: { all: [{ field: 'subject', op: 'contains', value: 'urgent' }] },
        actions: [{ type: 'FORWARD_COPY', value: 'archive@sub.bound.test' }],
      }),
    ).resolves.toBeDefined();
  });

  it('rejects invalid, unowned, and overlong new action values', async () => {
    const { service, tx } = make();
    (tx.mailboxAccount.findMany as jest.Mock).mockResolvedValue([
      { emailAddress: 'owner@workspace.test' },
    ]);
    (tx.mailDomain.findMany as jest.Mock).mockResolvedValue([{ domain: 'bound.test' }]);
    const match = { all: [{ field: 'subject', op: 'contains', value: 'urgent' }] };

    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'Bad format',
        match,
        actions: [{ type: 'FORWARD_COPY', value: 'not-an-address' }],
      }),
    ).rejects.toMatchObject({ response: { code: 'forward_destination_not_allowed' } });
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'Not owned',
        match,
        actions: [{ type: 'FORWARD_COPY', value: 'outside@other.test' }],
      }),
    ).rejects.toMatchObject({ response: { code: 'forward_destination_not_allowed' } });
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'Long note',
        match,
        actions: [{ type: 'NOTIFY', value: 'x'.repeat(201) }],
      }),
    ).rejects.toThrow('NOTIFY note must be at most 200 characters.');
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'Missing destination',
        match,
        actions: [{ type: 'FORWARD_COPY' }],
      }),
    ).rejects.toThrow('FORWARD_COPY requires one destination email address');
    expect(tx.mailRule.create).not.toHaveBeenCalled();
  });

  it('rejects STOP-only actions (must have at least one effectful action)', async () => {
    const { service } = make();
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'x',
        match: { all: [{ field: 'from', op: 'equals', value: 'a@b.test' }] },
        actions: [{ type: 'STOP' }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an actions array that parses to nothing', async () => {
    const { service } = make();
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'x',
        match: { all: [{ field: 'from', op: 'equals', value: 'a@b.test' }] },
        actions: [{ type: 'NOT_A_TYPE' }],
      }),
    ).rejects.toThrow('actions must contain at least one valid action');
  });

  it('enforces the 100-rule cap per mailbox', async () => {
    const { service, tx } = make();
    (tx.mailRule.count as jest.Mock).mockResolvedValue(100);
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'over',
        match: { all: [{ field: 'from', op: 'equals', value: 'a@b.test' }] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.mailRule.create).not.toHaveBeenCalled();
  });

  it('validates an explicit priority (integer within bounds) and a 1..120 name', async () => {
    const { service, tx } = make();
    await service.create(WS, UC, 'mb-1', {
      name: 'ok',
      priority: 5,
      match: { all: [{ field: 'from', op: 'equals', value: 'a@b.test' }] },
      actions: [{ type: 'ARCHIVE' }],
    });
    expect(tx.mailRule.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ priority: 5 }),
    });

    for (const priority of [1.5, -1, Number.NaN]) {
      await expect(
        service.create(WS, UC, 'mb-1', {
          name: 'bad',
          priority,
          match: { all: [{ field: 'from', op: 'equals', value: 'a@b.test' }] },
          actions: [{ type: 'ARCHIVE' }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: '   ',
        match: { all: [{ field: 'from', op: 'equals', value: 'a@b.test' }] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).rejects.toThrow('name must be 1..120 characters.');
  });

  it('ALLOWS CREATE on an active external (gmail/microsoft) mailbox with a provider-supported action', async () => {
    // The watcher now runs rules on external mailboxes too, so an ARCHIVE rule
    // on a connected Gmail account is a real, firing rule — not a silent no-op.
    const { service, tx } = make();
    (tx.mailboxAccount.findFirst as jest.Mock).mockResolvedValue({ ...mailbox, provider: 'gmail' });
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'Archive newsletters',
        match: { all: [{ field: 'from', op: 'contains', value: 'newsletter' }] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).resolves.toBeDefined();
    expect(tx.mailRule.create).toHaveBeenCalled();
  });

  it('refuses a MOVE_TO_FOLDER rule on external (no folder model) and any rule on an INACTIVE mailbox', async () => {
    const { service, tx } = make();
    // External + MOVE_TO_FOLDER → rejected (would never fire there).
    (tx.mailboxAccount.findFirst as jest.Mock).mockResolvedValue({
      ...mailbox,
      provider: 'microsoft',
    });
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'Move rule',
        match: { all: [{ field: 'from', op: 'contains', value: 'x' }] },
        actions: [{ type: 'MOVE_TO_FOLDER', value: 'some-folder-id' }],
      }),
    ).rejects.toThrow(BadRequestException);
    expect(tx.mailRule.create).not.toHaveBeenCalled();

    // Inactive mailbox (any provider) → rejected.
    (tx.mailboxAccount.findFirst as jest.Mock).mockResolvedValue({ ...mailbox, active: false });
    await expect(
      service.create(WS, UC, 'mb-1', {
        name: 'Dead rule',
        match: { all: [{ field: 'from', op: 'contains', value: 'x' }] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('refuses FORWARD_COPY on external mailboxes at create and update', async () => {
    const { service, tx } = make();
    (tx.mailboxAccount.findFirst as jest.Mock).mockResolvedValue({ ...mailbox, provider: 'gmail' });
    (tx.mailboxAccount.findMany as jest.Mock).mockResolvedValue([
      { emailAddress: 'owner@workspace.test' },
    ]);
    (tx.mailDomain.findMany as jest.Mock).mockResolvedValue([{ domain: 'workspace.test' }]);
    const action = { type: 'FORWARD_COPY', value: 'owner@workspace.test' };
    const match = { all: [{ field: 'subject', op: 'contains', value: 'x' }] };

    await expect(
      service.create(WS, UC, 'mb-1', { name: 'external', match, actions: [action] }),
    ).rejects.toThrow('FORWARD_COPY rules are not supported');
    await expect(service.update(WS, UC, 'mb-1', 'rule-1', { actions: [action] })).rejects.toThrow(
      'FORWARD_COPY rules are not supported',
    );
  });

  it('still lists/updates/deletes rules on a later-disconnected mailbox (manageable, not creatable)', async () => {
    const { service, tx } = make();
    (tx.mailboxAccount.findFirst as jest.Mock).mockResolvedValue({
      ...mailbox,
      provider: 'gmail',
    });
    const listOut = await service.list(WS, UC, 'mb-1');
    expect(listOut.rules).toHaveLength(1);
    await expect(
      service.update(WS, UC, 'mb-1', 'rule-1', { enabled: false }),
    ).resolves.not.toBeNull();
    await expect(service.remove(WS, UC, 'mb-1', 'rule-1')).resolves.toBe(true);
  });

  it('treats explicit nulls in a PATCH as not-provided (class-validator lets null through)', async () => {
    const { service, tx } = make();
    const out = await service.update(WS, UC, 'mb-1', 'rule-1', {
      enabled: null,
      name: null,
      match: null,
      actions: null,
      priority: null,
    } as never);
    // Empty effective patch = read-back; a null must never reach Prisma as a
    // null write on a non-nullable column.
    expect(out).not.toBeNull();
    expect(tx.mailRule.update).not.toHaveBeenCalled();
  });

  it('404s when the mailbox is not in this workspace (tenant fence)', async () => {
    const { service, tx } = make();
    (tx.mailboxAccount.findFirst as jest.Mock).mockResolvedValue(null);
    await expect(service.list(WS, UC, 'mb-foreign')).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.create(WS, UC, 'mb-foreign', {
        name: 'x',
        match: { all: [{ field: 'from', op: 'equals', value: 'a@b.test' }] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(tx.mailRule.create).not.toHaveBeenCalled();
  });

  it('refuses a HUMAN mailbox that belongs to someone else', async () => {
    const { service, tx } = make({
      tx: {
        mailboxAccount: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 'mb-1', ownerKind: 'HUMAN', ownerKey: 'someone-else' }),
        },
        mailRule: { findMany: jest.fn() },
        user: { findFirst: jest.fn().mockResolvedValue(null) },
      },
    });
    await expect(service.list(WS, UC, 'mb-1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.mailRule.findMany).not.toHaveBeenCalled();
  });

  it('update validates only the provided fields and patches them', async () => {
    const { service, tx } = make();
    const out = await service.update(WS, UC, 'mb-1', 'rule-1', { enabled: false });

    expect(tx.mailRule.findFirst).toHaveBeenCalledWith({
      where: { id: 'rule-1', workspaceId: WS, mailboxId: 'mb-1' },
    });
    expect(tx.mailRule.update).toHaveBeenCalledWith({
      where: { id: 'rule-1' },
      data: { enabled: false },
    });
    expect(out?.enabled).toBe(false);
  });

  it('update rejects an invalid provided field with the same create-time validation', async () => {
    const { service, tx } = make();
    await expect(service.update(WS, UC, 'mb-1', 'rule-1', { match: {} })).rejects.toThrow(
      'match must contain at least one condition',
    );
    await expect(
      service.update(WS, UC, 'mb-1', 'rule-1', { actions: [{ type: 'LABEL', value: 'x' }] }),
    ).rejects.toThrow('LABEL is not supported yet');
    expect(tx.mailRule.update).not.toHaveBeenCalled();
  });

  it('update returns null when the rule is not in this workspace+mailbox', async () => {
    const { service, tx } = make();
    (tx.mailRule.findFirst as jest.Mock).mockResolvedValue(null);
    const out = await service.update(WS, UC, 'mb-1', 'rule-foreign', { enabled: true });
    expect(out).toBeNull();
    expect(tx.mailRule.update).not.toHaveBeenCalled();
  });

  it('remove is 404-safe: true on delete, false on a miss', async () => {
    const { service, tx } = make();
    expect(await service.remove(WS, UC, 'mb-1', 'rule-1')).toBe(true);
    expect(tx.mailRule.deleteMany).toHaveBeenCalledWith({
      where: { id: 'rule-1', workspaceId: WS, mailboxId: 'mb-1' },
    });
    (tx.mailRule.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
    expect(await service.remove(WS, UC, 'mb-1', 'rule-gone')).toBe(false);
  });

  // ---------------------------------------------------------------- applicator

  it('applies a matching rule via the SAME engine primitives the webmail uses', async () => {
    const { service, prisma, tx, stalwart } = make();
    const rules = [
      ruleRow({ actions: [{ type: 'MOVE_TO_FOLDER', value: 'fld-9' }, { type: 'MARK_READ' }] }),
    ];

    const out = await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      inboundMsg,
      rules as any,
    );

    // MOVE_TO_FOLDER value is a JMAP folder id → the custom-folder move primitive.
    expect(stalwart.moveThreadToMailbox).toHaveBeenCalledWith(
      'founder@acme.test',
      'thr-1',
      'fld-9',
    );
    expect(stalwart.setThreadRead).toHaveBeenCalledWith('founder@acme.test', 'thr-1', true);
    expect(out).toEqual({ matched: 1, applied: 2 });
    // Hit counters bumped through the fenced write path with the system sub.
    expect(prisma.withWorkspace).toHaveBeenCalledWith(WS, 'mail-rules', expect.any(Function));
    expect(tx.mailRule.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['rule-1'] }, workspaceId: WS, mailboxId: 'mb-1' },
      data: { hitCount: { increment: 1 }, lastHitAt: expect.any(Date) },
    });
  });

  it('creates a mailbox-owner NOTICE for NOTIFY without touching the message', async () => {
    const { service, tx, stalwart } = make();
    const rules = [
      ruleRow({
        id: 'rule-notify',
        name: 'Security alert',
        actions: [{ type: 'NOTIFY', value: 'Review this message' }],
      }),
    ];

    const out = await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      {
        ...inboundMsg,
        messageId: 'jmap-message-1',
        receivedAt: '2026-10-20T12:00:00.000Z',
      },
      rules as any,
    );

    expect(out).toEqual({ matched: 1, applied: 1 });
    expect(tx.agentInboxItem.create).toHaveBeenCalledWith({
      data: {
        workspaceId: WS,
        messageId: null,
        smsMessageId: null,
        kind: 'NOTICE',
        approvalTier: 'MAILBOX_OWNER',
        state: 'PENDING',
        draftedBy: 'mail-rule:rule-notify',
        summary: 'Security alert: digest@news.test · Weekly digest',
        payload: {
          type: 'mail_rule_notice',
          ruleId: 'rule-notify',
          ruleName: 'Security alert',
          mailboxId: 'mb-1',
          mailboxAddress: 'founder@acme.test',
          threadId: 'thr-1',
          messageId: 'jmap-message-1',
          from: 'digest@news.test',
          subject: 'Weekly digest',
          receivedAt: '2026-10-20T12:00:00.000Z',
          note: 'Review this message',
        },
      },
    });
    expect(stalwart.moveThreadToMailbox).not.toHaveBeenCalled();
    expect(stalwart.moveThreadToFolder).not.toHaveBeenCalled();
    expect(stalwart.setThreadRead).not.toHaveBeenCalled();
  });

  it('truncates a NOTIFY summary to 200 characters and omits absent optional fields', async () => {
    const { service, tx } = make();
    const rules = [
      ruleRow({
        id: 'rule-short-notice',
        name: 'n'.repeat(120),
        actions: [{ type: 'NOTIFY' }],
      }),
    ];

    await service.applyInbound(
      WS,
      'mb-1',
      'f'.repeat(100) + '@news.test',
      { threadId: 'thr-1', fromAddress: 'f'.repeat(100) + '@news.test', subject: 's'.repeat(100) },
      rules as any,
    );

    const create = tx.agentInboxItem.create as jest.Mock;
    const data = create.mock.calls[0][0].data;
    expect(data.summary).toHaveLength(200);
    expect(data.payload).not.toHaveProperty('messageId');
    expect(data.payload).not.toHaveProperty('note');
  });

  it('builds and submits a FORWARD_COPY through James with the original content and headers', async () => {
    const { service, tx, stalwart } = make();
    const detail = {
      id: 'jmap-message-1',
      threadId: 'thr-1',
      from: { address: 'sender@outside.test', name: 'Sender' },
      to: [{ address: 'founder@acme.test', name: null }],
      cc: [],
      bcc: [],
      subject: 'Original subject',
      sentAt: '2026-10-20T11:00:00.000Z',
      preview: 'Original text',
      direction: 'received',
      htmlBody: '<p>Original HTML</p>',
      textBody: 'Original text',
      messageIdHeader: '<original-1@outside.test>',
      rawBlobId: 'raw-original-1',
      size: 2048,
      references: null,
      headers: {},
      isUnread: true,
      flagged: false,
      attachments: [],
    };
    (stalwart.getThreadDetail as jest.Mock).mockResolvedValue([detail]);
    const rules = [
      ruleRow({
        id: 'rule-forward',
        name: 'Forward important mail',
        actions: [{ type: 'FORWARD_COPY', value: 'ops@acme.test' }],
      }),
    ];

    const out = await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      {
        ...inboundMsg,
        messageId: 'jmap-message-1',
        receivedAt: '2026-10-20T11:00:00.000Z',
      },
      rules as any,
      { ...mailbox, emailAddress: 'founder@acme.test', workspaceId: WS } as any,
    );

    expect(out).toEqual({ matched: 1, applied: 1 });
    expect(tx.mailRuleForward.create).toHaveBeenCalledWith({
      data: { workspaceId: WS, ruleId: 'rule-forward', messageId: 'jmap-message-1' },
    });
    expect(stalwart.send).toHaveBeenCalledTimes(1);
    expect(stalwart.send).toHaveBeenCalledWith(
      'founder@acme.test',
      {
        fromAddress: 'founder@acme.test',
        toAddress: 'ops@acme.test',
        subject: 'Fwd: Original subject',
        body: [
          'From: sender@outside.test',
          'Date: 2026-10-20T11:00:00.000Z',
          'To: founder@acme.test',
          'Subject: Original subject',
          '',
          'Original text',
        ].join('\n'),
        bodyHtml:
          '<div><p><strong>From:</strong> sender@outside.test</p><p><strong>Date:</strong> 2026-10-20T11:00:00.000Z</p><p><strong>To:</strong> founder@acme.test</p><p><strong>Subject:</strong> Original subject</p></div><hr><p>Original HTML</p>',
        replyTo: 'sender@outside.test',
        headers: [
          { name: 'X-Email-Ops-Rule', value: 'rule-forward' },
          { name: 'X-Email-Ops-Forwarded-From', value: '<original-1@outside.test>' },
        ],
        attachments: [{ blobId: 'raw-original-1', name: 'original.eml', type: 'message/rfc822' }],
      },
      false,
    );
  });

  it('claims a FORWARD_COPY once and skips repeated delivery and looped input', async () => {
    const { service, tx, stalwart } = make();
    const detail = {
      id: 'jmap-message-2',
      threadId: 'thr-2',
      from: { address: 'sender@outside.test', name: null },
      to: [{ address: 'founder@acme.test', name: null }],
      cc: [],
      bcc: [],
      subject: 'Original',
      sentAt: '2026-10-20T11:00:00.000Z',
      preview: 'text',
      direction: 'received',
      htmlBody: null,
      textBody: 'text',
      messageIdHeader: '<original-2@outside.test>',
      rawBlobId: 'raw-original-2',
      size: 100,
      references: null,
      headers: {},
      isUnread: true,
      flagged: false,
      attachments: [],
    };
    (stalwart.getThreadDetail as jest.Mock).mockResolvedValue([detail]);
    (tx.mailRuleForward.create as jest.Mock)
      .mockResolvedValueOnce({ id: 'forward-2' })
      .mockRejectedValueOnce({ code: 'P2002' });
    const rules = [
      ruleRow({ id: 'rule-once', actions: [{ type: 'FORWARD_COPY', value: 'ops@acme.test' }] }),
    ];
    const inbound = { ...inboundMsg, messageId: 'jmap-message-2' };
    const sovereign = { ...mailbox, emailAddress: 'founder@acme.test', workspaceId: WS } as any;

    await service.applyInbound(WS, 'mb-1', 'founder@acme.test', inbound, rules as any, sovereign);
    await service.applyInbound(WS, 'mb-1', 'founder@acme.test', inbound, rules as any, sovereign);
    expect(stalwart.send).toHaveBeenCalledTimes(1);

    await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      { ...inbound, messageId: 'jmap-message-3', forwardedFrom: '<original-2@outside.test>' },
      rules as any,
      sovereign,
    );
    expect(stalwart.send).toHaveBeenCalledTimes(1);
  });

  it('explains and omits an original larger than 10 MB', async () => {
    const { service, stalwart } = make();
    (stalwart.getThreadDetail as jest.Mock).mockResolvedValue([
      {
        id: 'jmap-message-large',
        threadId: 'thr-large',
        from: { address: 'sender@outside.test', name: null },
        to: [{ address: 'founder@acme.test', name: null }],
        cc: [],
        bcc: [],
        subject: 'Large original',
        sentAt: '2026-10-20T11:00:00.000Z',
        preview: 'text',
        direction: 'received',
        htmlBody: null,
        textBody: 'text',
        messageIdHeader: '<large@outside.test>',
        rawBlobId: 'raw-large',
        size: 10 * 1024 * 1024 + 1,
        references: null,
        headers: {},
        isUnread: true,
        flagged: false,
        attachments: [],
      },
    ]);
    const rules = [
      ruleRow({
        id: 'rule-large-forward',
        actions: [{ type: 'FORWARD_COPY', value: 'ops@acme.test' }],
      }),
    ];

    await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      { ...inboundMsg, threadId: 'thr-large', messageId: 'jmap-message-large' },
      rules as any,
      { ...mailbox, emailAddress: 'founder@acme.test', workspaceId: WS } as any,
    );

    const request = (stalwart.send as jest.Mock).mock.calls[0][1];
    expect(request.attachments).toBeUndefined();
    expect(request.body).toContain('The original message was too large to attach.');
  });

  it('routes rule actions through the PROVIDER for an external mailbox (ARCHIVE/MARK_READ), skipping MOVE_TO_FOLDER', async () => {
    const { service, stalwart, mailProvider } = make();
    (mailProvider.handles as jest.Mock).mockReturnValue(true);
    const rules = [
      ruleRow({
        actions: [
          { type: 'ARCHIVE' },
          { type: 'MARK_READ' },
          { type: 'MOVE_TO_FOLDER', value: 'fld-9' },
        ],
      }),
    ];
    const extMailbox = {
      id: 'mb-1',
      provider: 'gmail',
      emailAddress: 'aaron@x.tech',
      ownerKey: 'kc',
      workspaceId: WS,
    };

    const out = await service.applyInbound(
      WS,
      'mb-1',
      'aaron@x.tech',
      inboundMsg,
      rules as any,
      extMailbox as any,
    );

    // Actions hit the provider triage verbs, NOT James.
    expect(mailProvider.archiveThread).toHaveBeenCalledWith(extMailbox, 'thr-1');
    expect(mailProvider.setThreadRead).toHaveBeenCalledWith(extMailbox, 'thr-1', true);
    expect(stalwart.moveThreadToFolder).not.toHaveBeenCalled();
    expect(stalwart.moveThreadToMailbox).not.toHaveBeenCalled();
    // MOVE_TO_FOLDER has no external equivalent → not counted as applied.
    expect(out).toEqual({ matched: 1, applied: 2 });
  });

  it("evaluates 'to' conditions against the message's REAL recipients, never the mailbox address", async () => {
    const { service, stalwart } = make();
    const rules = [
      ruleRow({
        match: { all: [{ field: 'to', op: 'contains', value: 'founder+lists' }] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ];
    // Real To carries the plus-address — the rule fires.
    const hit = await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      { ...inboundMsg, toAddresses: ['founder+lists@acme.test'] },
      rules as any,
    );
    expect(hit.matched).toBe(1);
    expect(stalwart.moveThreadToFolder).toHaveBeenCalledWith(
      'founder@acme.test',
      'thr-1',
      'archive',
    );

    // Unknown To header (empty) — a 'to' rule must NOT fall back to matching
    // the mailbox's own address (the old constant-valued bug).
    const { service: s2, stalwart: sw2 } = make();
    const own = [
      ruleRow({
        match: { all: [{ field: 'to', op: 'equals', value: 'founder@acme.test' }] },
        actions: [{ type: 'TRASH' }],
      }),
    ];
    const miss = await s2.applyInbound(WS, 'mb-1', 'founder@acme.test', inboundMsg, own as any);
    expect(miss).toEqual({ matched: 0, applied: 0 });
    expect(sw2.moveThreadToFolder).not.toHaveBeenCalled();
  });

  it('does nothing for a non-matching message (no engine calls, no counters)', async () => {
    const { service, tx, stalwart } = make();
    const out = await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      { threadId: 'thr-2', fromAddress: 'friend@other.test', subject: 'hey' },
      [ruleRow()] as any,
    );
    expect(out).toEqual({ matched: 0, applied: 0 });
    expect(stalwart.moveThreadToMailbox).not.toHaveBeenCalled();
    expect(stalwart.moveThreadToFolder).not.toHaveBeenCalled();
    expect(tx.mailRule.updateMany).not.toHaveBeenCalled();
  });

  it('executes actions IN ORDER across rules — the later folder placement wins', async () => {
    const { service, stalwart } = make();
    const rules = [
      ruleRow({ id: 'r-move', priority: 10 }),
      ruleRow({ id: 'r-trash', priority: 20, actions: [{ type: 'TRASH' }] }),
    ];

    const out = await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      inboundMsg,
      rules as any,
    );

    expect(out).toEqual({ matched: 2, applied: 2 });
    expect(stalwart.moveThreadToFolder).toHaveBeenCalledWith('founder@acme.test', 'thr-1', 'trash');
    const moveOrder = (stalwart.moveThreadToMailbox as jest.Mock).mock.invocationCallOrder[0];
    const trashOrder = (stalwart.moveThreadToFolder as jest.Mock).mock.invocationCallOrder[0];
    expect(moveOrder).toBeLessThan(trashOrder); // priority order; TRASH lands last → wins
  });

  it('maps ARCHIVE to the role-folder move', async () => {
    const { service, stalwart } = make();
    await service.applyInbound(WS, 'mb-1', 'founder@acme.test', inboundMsg, [
      ruleRow({ actions: [{ type: 'ARCHIVE' }] }),
    ] as any);
    expect(stalwart.moveThreadToFolder).toHaveBeenCalledWith(
      'founder@acme.test',
      'thr-1',
      'archive',
    );
  });

  it('a failing action warns and CONTINUES; applyInbound never throws', async () => {
    const { service, stalwart } = make();
    (stalwart.moveThreadToMailbox as jest.Mock).mockRejectedValue(new Error('engine exploded'));
    const rules = [
      ruleRow({ actions: [{ type: 'MOVE_TO_FOLDER', value: 'fld-9' }, { type: 'MARK_READ' }] }),
    ];

    const out = await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      inboundMsg,
      rules as any,
    );

    expect(stalwart.setThreadRead).toHaveBeenCalledWith('founder@acme.test', 'thr-1', true); // still ran
    expect(out).toEqual({ matched: 1, applied: 1 });
  });

  it('a dormant engine (port returns false) counts as not-applied, still no throw', async () => {
    const { service, stalwart } = make();
    (stalwart.moveThreadToMailbox as jest.Mock).mockResolvedValue(false);
    const out = await service.applyInbound(WS, 'mb-1', 'founder@acme.test', inboundMsg, [
      ruleRow(),
    ] as any);
    expect(out).toEqual({ matched: 1, applied: 0 });
  });

  it('honors STOP: lower-priority rules do not fire and are not counted as hits', async () => {
    const { service, tx, stalwart } = make();
    const rules = [
      ruleRow({ id: 'r-first', priority: 10, actions: [{ type: 'ARCHIVE' }, { type: 'STOP' }] }),
      ruleRow({ id: 'r-late', priority: 20, actions: [{ type: 'MARK_READ' }] }),
    ];

    const out = await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      inboundMsg,
      rules as any,
    );

    expect(stalwart.moveThreadToFolder).toHaveBeenCalledWith(
      'founder@acme.test',
      'thr-1',
      'archive',
    );
    expect(stalwart.setThreadRead).not.toHaveBeenCalled();
    expect(out).toEqual({ matched: 1, applied: 1 });
    expect(tx.mailRule.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: ['r-first'] } }) }),
    );
  });

  it('skips LABEL / blank-target moves with a debug log (no crash, not applied)', async () => {
    const { service, stalwart } = make();
    const rules = [
      ruleRow({
        actions: [
          { type: 'LABEL', value: 'red' }, // legacy/foreign row — engine-level skip
          { type: 'MOVE_TO_FOLDER' }, // no folder id → skip
          { type: 'MARK_READ' },
        ],
      }),
    ];
    const out = await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      inboundMsg,
      rules as any,
    );
    expect(stalwart.setThreadRead).toHaveBeenCalled();
    expect(stalwart.moveThreadToMailbox).not.toHaveBeenCalled();
    expect(out).toEqual({ matched: 1, applied: 1 });
  });

  it('loads enabled rules itself when no preload is given (scoped by BOTH ids)', async () => {
    const { service, systemClient } = make({
      systemClient: { mailRule: { findMany: jest.fn().mockResolvedValue([ruleRow()]) } },
    });
    const out = await service.applyInbound(WS, 'mb-1', 'founder@acme.test', inboundMsg);
    expect(systemClient.mailRule.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { workspaceId: WS, mailboxId: 'mb-1', enabled: true } }),
    );
    expect(out.matched).toBe(1);
  });

  it('uses the preloaded rules without re-querying', async () => {
    const { service, systemClient } = make();
    await service.applyInbound(WS, 'mb-1', 'founder@acme.test', inboundMsg, [ruleRow()] as any);
    expect(systemClient.mailRule.findMany).not.toHaveBeenCalled();
  });

  it('ignores preloaded rows for another tenant/mailbox (belt-and-braces fence)', async () => {
    const { service, stalwart } = make();
    const out = await service.applyInbound(WS, 'mb-1', 'founder@acme.test', inboundMsg, [
      ruleRow({ mailboxId: 'mb-other' }),
      ruleRow({ id: 'rule-2', workspaceId: 'ws-other' }),
      ruleRow({ id: 'rule-3', enabled: false }),
    ] as any);
    expect(out).toEqual({ matched: 0, applied: 0 });
    expect(stalwart.moveThreadToMailbox).not.toHaveBeenCalled();
  });

  it('catch-all: a rules-load failure returns a zero summary instead of throwing', async () => {
    const { service } = make({
      systemClient: { mailRule: { findMany: jest.fn().mockRejectedValue(new Error('db down')) } },
    });
    await expect(
      service.applyInbound(WS, 'mb-1', 'founder@acme.test', inboundMsg),
    ).resolves.toEqual({
      matched: 0,
      applied: 0,
    });
  });

  it('a hit-counter failure never voids the applied summary', async () => {
    const { service, tx } = make();
    (tx.mailRule.updateMany as jest.Mock).mockRejectedValue(new Error('rls hiccup'));
    const out = await service.applyInbound(WS, 'mb-1', 'founder@acme.test', inboundMsg, [
      ruleRow(),
    ] as any);
    expect(out).toEqual({ matched: 1, applied: 1 });
  });

  it('forwards from the direct message detail when the thread lookup comes back empty (James Thread/get miss)', async () => {
    const { service, tx, stalwart } = make();
    const detail = {
      id: 'jmap-message-2',
      threadId: 'thr-2',
      from: { address: 'sender@outside.test', name: 'Sender' },
      to: [{ address: 'founder@acme.test', name: null }],
      cc: [],
      bcc: [],
      subject: 'No Message-ID here',
      sentAt: '2026-10-20T20:36:41.000Z',
      preview: 'Original text',
      direction: 'received',
      htmlBody: null,
      textBody: 'Original text',
      messageIdHeader: null,
      rawBlobId: 'raw-original-2',
      size: 926,
      references: null,
      headers: {},
      isUnread: true,
      flagged: false,
      attachments: [],
    };
    (stalwart.getThreadDetail as jest.Mock).mockResolvedValue([]);
    (stalwart.getMessageDetail as jest.Mock).mockResolvedValue(detail);
    const rules = [
      ruleRow({
        id: 'rule-forward',
        name: 'Forward important mail',
        actions: [{ type: 'FORWARD_COPY', value: 'ops@acme.test' }],
      }),
    ];

    const out = await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      {
        ...inboundMsg,
        threadId: 'thr-2',
        messageId: 'jmap-message-2',
        receivedAt: '2026-10-20T20:36:41.000Z',
      },
      rules as any,
      { ...mailbox, emailAddress: 'founder@acme.test', workspaceId: WS } as any,
    );

    expect(out).toEqual({ matched: 1, applied: 1 });
    expect(stalwart.getMessageDetail).toHaveBeenCalledWith('founder@acme.test', 'jmap-message-2');
    expect(tx.mailRuleForward.create).toHaveBeenCalledWith({
      data: { workspaceId: WS, ruleId: 'rule-forward', messageId: 'jmap-message-2' },
    });
    expect(stalwart.send).toHaveBeenCalledTimes(1);
    expect(stalwart.send).toHaveBeenCalledWith(
      'founder@acme.test',
      expect.objectContaining({
        fromAddress: 'founder@acme.test',
        toAddress: 'ops@acme.test',
        subject: 'Fwd: No Message-ID here',
        replyTo: 'sender@outside.test',
        attachments: [{ blobId: 'raw-original-2', name: 'original.eml', type: 'message/rfc822' }],
      }),
      false,
    );
  });

  it('logs the engine reason when a FORWARD_COPY submission is declined', async () => {
    const { service, stalwart } = make();
    (stalwart.getMessageDetail as jest.Mock).mockResolvedValue({
      id: 'jmap-message-3',
      threadId: 'thr-3',
      from: { address: 'sender@outside.test', name: null },
      to: [],
      cc: [],
      bcc: [],
      subject: 'Declined',
      sentAt: null,
      preview: null,
      direction: 'received',
      htmlBody: null,
      textBody: 'x',
      messageIdHeader: null,
      rawBlobId: null,
      size: null,
      references: null,
      headers: {},
      isUnread: true,
      flagged: false,
      attachments: [],
    });
    (stalwart.send as jest.Mock).mockResolvedValue({
      accepted: false,
      providerMessageId: null,
      threadId: null,
      lane: 'james',
      reason: 'no James sending identity for from-address',
    });
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    const out = await service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      { ...inboundMsg, threadId: 'thr-3', messageId: 'jmap-message-3' },
      [
        ruleRow({
          id: 'rule-forward',
          actions: [{ type: 'FORWARD_COPY', value: 'ops@acme.test' }],
        }),
      ] as any,
      { ...mailbox, emailAddress: 'founder@acme.test', workspaceId: WS } as any,
    );
    expect(out).toEqual({ matched: 1, applied: 0 });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('no James sending identity for from-address'),
    );
  });

  it('EO-SW2-2: a hit-counter bump failure logs a WARN naming the mailbox', async () => {
    const { service, tx } = make();
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    (tx.mailRule.updateMany as jest.Mock).mockRejectedValue(new Error('rls hiccup'));
    const out = await service.applyInbound(WS, 'mb-1', 'founder@acme.test', inboundMsg, [
      ruleRow(),
    ] as any);
    expect(out).toEqual({ matched: 1, applied: 1 });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('hit-counter bump failed mailbox=mb-1'),
    );
  });

  // ------------------------------------------------- EO-FWD-1 / EO-STATE-FU-1
  // A FORWARD_COPY is a human-configured rule (the rule IS the approval), but
  // it is still a SEND: it must respect the suppression list, the workspace
  // daily send cap and the workspace lifecycle lock, and every skip must be a
  // visible agent-inbox NOTICE record.

  const forwardDetail = {
    id: 'jmap-message-1',
    threadId: 'thr-1',
    from: { address: 'sender@outside.test', name: null },
    to: [{ address: 'founder@acme.test', name: null }],
    cc: [],
    bcc: [],
    subject: 'Original subject',
    sentAt: '2026-10-20T11:00:00.000Z',
    preview: 'Original text',
    direction: 'received',
    htmlBody: null,
    textBody: 'Original text',
    messageIdHeader: '<original-1@outside.test>',
    rawBlobId: 'raw-original-1',
    size: 2048,
    references: null,
    headers: {},
    isUnread: true,
    flagged: false,
    attachments: [],
  };

  // One FORWARD_COPY hit whose detail IS readable — on main this reaches
  // stalwart.send; the gate must stop it before that.
  function runForward(made: ReturnType<typeof make>) {
    (made.stalwart.getThreadDetail as jest.Mock).mockResolvedValue([forwardDetail]);
    return made.service.applyInbound(
      WS,
      'mb-1',
      'founder@acme.test',
      { ...inboundMsg, messageId: 'jmap-message-1' },
      [
        ruleRow({
          id: 'rule-forward',
          name: 'Forward important mail',
          actions: [{ type: 'FORWARD_COPY', value: 'ops@acme.test' }],
        }),
      ] as any,
      { ...mailbox, emailAddress: 'founder@acme.test', workspaceId: WS } as any,
    );
  }

  it('EO-FWD-1: a FORWARD_COPY to a suppressed destination sends nothing and records the skip', async () => {
    const { service, tx, stalwart } = make({
      suppressions: {
        findSuppressedInTx: jest.fn().mockResolvedValue({ id: 'sup-1', email: 'ops@acme.test' }),
      },
    });

    const out = await runForward({ service, tx, stalwart } as any);

    expect(stalwart.send).not.toHaveBeenCalled();
    expect(tx.mailRuleForward.create).not.toHaveBeenCalled();
    expect(out).toEqual({ matched: 1, applied: 0 });
    expect(tx.agentInboxItem.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: 'NOTICE',
        state: 'PENDING',
        draftedBy: 'mail-rule:rule-forward',
        summary: 'forward skipped: destination suppressed',
        payload: expect.objectContaining({
          type: 'mail_rule_forward_skipped',
          reason: 'suppressed',
          ruleId: 'rule-forward',
          threadId: 'thr-1',
          destination: 'ops@acme.test',
        }),
      }),
    });
  });

  it('EO-FWD-1: a FORWARD_COPY over the workspace send cap sends nothing and records the skip', async () => {
    const priorCap = process.env.EO_WORKSPACE_DAILY_SEND_CAP;
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '2';
    try {
      const { service, tx, stalwart } = make();
      // Two recipients already sent inside the rolling 24 h window; the
      // forward's single recipient would take the workspace past the cap of 2.
      (tx.emailMessage.findMany as jest.Mock).mockResolvedValue([
        { toAddress: 'a@x.test', toAddresses: [], ccAddresses: [], bccAddresses: [] },
        { toAddress: 'b@x.test', toAddresses: [], ccAddresses: [], bccAddresses: [] },
      ]);

      const out = await runForward({ service, tx, stalwart } as any);

      expect(stalwart.send).not.toHaveBeenCalled();
      expect(tx.mailRuleForward.create).not.toHaveBeenCalled();
      expect(out).toEqual({ matched: 1, applied: 0 });
      expect(tx.agentInboxItem.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          kind: 'NOTICE',
          state: 'PENDING',
          draftedBy: 'mail-rule:rule-forward',
          summary: 'forward skipped: send cap reached',
          payload: expect.objectContaining({
            type: 'mail_rule_forward_skipped',
            reason: 'send_cap',
            ruleId: 'rule-forward',
            threadId: 'thr-1',
            destination: 'ops@acme.test',
          }),
        }),
      });
    } finally {
      if (priorCap === undefined) delete process.env.EO_WORKSPACE_DAILY_SEND_CAP;
      else process.env.EO_WORKSPACE_DAILY_SEND_CAP = priorCap;
    }
  });

  it('EO-FWD-1 r2: prior forwards count against the cap — recipient + forward fill cap 2, the next forward is skipped', async () => {
    const priorCap = process.env.EO_WORKSPACE_DAILY_SEND_CAP;
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '2';
    try {
      const { service, tx, stalwart } = make();
      // One emailMessage recipient already in the window: the first forward
      // (1 + 1 = 2) exactly fills the cap of 2 and its claim row is written.
      (tx.emailMessage.findMany as jest.Mock).mockResolvedValue([
        { toAddress: 'a@x.test', toAddresses: [], ccAddresses: [], bccAddresses: [] },
      ]);

      const first = await runForward({ service, tx, stalwart } as any);
      expect(first).toEqual({ matched: 1, applied: 1 });
      expect(stalwart.send).toHaveBeenCalledTimes(1);
      expect(tx.mailRuleForward.create).toHaveBeenCalledTimes(1);

      // Second forward: 1 recipient + 1 forward claim + 1 incoming > 2 — the
      // claim the first forward wrote IS what this check counts, so it skips.
      const second = await runForward({ service, tx, stalwart } as any);
      expect(stalwart.send).toHaveBeenCalledTimes(1);
      expect(tx.mailRuleForward.create).toHaveBeenCalledTimes(1);
      expect(second).toEqual({ matched: 1, applied: 0 });
      expect(tx.agentInboxItem.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          kind: 'NOTICE',
          state: 'PENDING',
          draftedBy: 'mail-rule:rule-forward',
          summary: 'forward skipped: send cap reached',
          payload: expect.objectContaining({
            type: 'mail_rule_forward_skipped',
            reason: 'send_cap',
            ruleId: 'rule-forward',
            threadId: 'thr-1',
            destination: 'ops@acme.test',
          }),
        }),
      });
    } finally {
      if (priorCap === undefined) delete process.env.EO_WORKSPACE_DAILY_SEND_CAP;
      else process.env.EO_WORKSPACE_DAILY_SEND_CAP = priorCap;
    }
  });

  it('EO-FWD-1 control: active, unsuppressed, under cap — exactly one send, no skip record', async () => {
    const { service, tx, stalwart } = make();

    const out = await runForward({ service, tx, stalwart } as any);

    expect(stalwart.send).toHaveBeenCalledTimes(1);
    expect(tx.agentInboxItem.create).not.toHaveBeenCalled();
    expect(out).toEqual({ matched: 1, applied: 1 });
  });

  it('EO-FWD-1 r2: with either gate dependency absent the forward fails closed — no stalwart.send', async () => {
    for (const opts of [{ omitSuppressions: true }, { omitMembership: true }]) {
      const { service, tx, stalwart } = make(opts);

      const out = await runForward({ service, tx, stalwart } as any);

      // A send gate fails CLOSED: a missing SuppressionService/MembershipService
      // aborts the forward (applicator degrades it to not-applied), it never
      // silently skips that check and sends.
      expect(stalwart.send).not.toHaveBeenCalled();
      expect(tx.mailRuleForward.create).not.toHaveBeenCalled();
      expect(out).toEqual({ matched: 1, applied: 0 });
    }
  });

  it('EO-STATE-FU-1: a locked workspace sends no forward, keeps the inbound row, records the skip', async () => {
    const { service, tx, stalwart } = make({
      membership: {
        assertWorkspaceActive: jest
          .fn()
          .mockRejectedValue(new ForbiddenException(workspaceInactiveProblem(WS, 'suspended'))),
      },
    });

    const out = await runForward({ service, tx, stalwart } as any);

    // No forward leaves the workspace…
    expect(stalwart.send).not.toHaveBeenCalled();
    expect(tx.mailRuleForward.create).not.toHaveBeenCalled();
    // …but inbound delivery is untouched: the watcher stores the inbound row
    // BEFORE applyInbound runs, and the lock gate lives inside forwardCopy
    // only — nothing here deletes or voids the stored message row.
    expect(tx.emailMessage.delete).not.toHaveBeenCalled();
    expect(tx.emailMessage.deleteMany).not.toHaveBeenCalled();
    expect(tx.emailMessage.update).not.toHaveBeenCalled();
    expect(tx.emailMessage.updateMany).not.toHaveBeenCalled();
    expect(out).toEqual({ matched: 1, applied: 0 });
    expect(tx.agentInboxItem.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: 'NOTICE',
        state: 'PENDING',
        draftedBy: 'mail-rule:rule-forward',
        summary: 'forward skipped: workspace locked',
        payload: expect.objectContaining({
          type: 'mail_rule_forward_skipped',
          reason: 'workspace_locked',
          ruleId: 'rule-forward',
          threadId: 'thr-1',
          destination: 'ops@acme.test',
        }),
      }),
    });
  });
});
