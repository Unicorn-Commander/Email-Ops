import { Logger } from '@nestjs/common';
import { InboundWatcherService } from './inbound-watcher.service';

/**
 * EO-REFRESH-RECONNECT-1 (unit, no DB): an external mailbox whose owner's
 * sign-in token is gone. The first sweep stamps the needs-reconnect state
 * ONCE and logs ONE line (mailbox id + reason code); the next sweep skips the
 * mailbox entirely (no re-poll of the dead token, no re-stamp, no re-log).
 *
 * The mailboxAccount.findMany double emulates the sweep's own where clause
 * (active + needsReconnectAt null), so "the next sweep skips it" is tested
 * against the real query shape, not a stub.
 */
describe('InboundWatcherService needs-reconnect (EO-REFRESH-RECONNECT-1)', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    process.env.INBOUND_WATCHER_ENABLED = 'true';
    process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = 'true';
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    delete process.env.INBOUND_WATCHER_ENABLED;
    delete process.env.INBOUND_WATCHER_EXTERNAL_ENABLED;
  });

  function mailboxRow() {
    return {
      id: 'mb-ext',
      workspaceId: 'ws1',
      emailAddress: 'owner@example.com',
      provider: 'gmail',
      ownerKind: 'HUMAN',
      active: true,
      inboundCursor: null,
      needsReconnectAt: null,
      needsReconnectReason: null,
      updatedAt: new Date(),
    };
  }

  /**
   * In-memory mailbox store whose findMany honours the sweep's where clause
   * (active, and — the point of this task — needsReconnectAt null). The
   * conditional stamp write (updateMany on needsReconnectAt null) applies to
   * the same rows, so a second stamp is a real no-op, not a stub.
   */
  function make(opts: { providerPoll: () => Promise<unknown>; forceIncludeStamped?: boolean }) {
    const rows: any[] = [mailboxRow()];
    const updateMany = jest.fn(async ({ where, data }: any) => {
      let count = 0;
      for (const r of rows) {
        if (where.id && r.id !== where.id) continue;
        if (where.needsReconnectAt === null && r.needsReconnectAt != null) continue;
        if (where.needsReconnectAt?.not === null && r.needsReconnectAt == null) continue;
        for (const [f, v] of Object.entries(data)) r[f] = v;
        count += 1;
      }
      return { count };
    });
    const findMany = jest.fn(async ({ where }: any) =>
      rows
        .filter((r) => r.active === where.active)
        .filter((r) => (where.needsReconnectAt === null && !opts.forceIncludeStamped ? r.needsReconnectAt == null : true))
        .map((r) => ({ ...r })),
    );
    const prisma = {
      systemClient: { mailboxAccount: { findMany }, mailRule: { findMany: jest.fn().mockResolvedValue([]) } },
      withWorkspace: jest.fn((_ws: string, _uc: string, cb: any) =>
        cb({ mailboxAccount: { updateMany, update: jest.fn().mockResolvedValue({}) } }),
      ),
    };
    const providerPoll = jest.fn(opts.providerPoll);
    const mailProvider = {
      handles: jest.fn((mb: any) => mb?.provider === 'gmail' || mb?.provider === 'microsoft'),
      pollInbound: providerPoll,
    };
    const svc = new InboundWatcherService(
      prisma as any,
      { pollInbound: jest.fn().mockResolvedValue(null) } as any,
      mailProvider as any,
      { classifyInbound: jest.fn() } as any,
      { applyInbound: jest.fn() } as any,
      { draftReplyOutcome: jest.fn() } as any,
    );
    return { svc, rows, updateMany, providerPoll, findMany };
  }

  it('first sweep stamps the state once and logs exactly one line (mailbox id + reason, no email, no token)', async () => {
    const { svc, rows, updateMany } = make({
      providerPoll: async () => ({ needsReconnect: true, reason: 'not_linked' }),
    });

    expect(await svc.runSweep()).toBe(0);

    // The conditional stamp: only while needsReconnectAt is still null.
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'mb-ext', needsReconnectAt: null },
      data: { needsReconnectAt: expect.any(Date), needsReconnectReason: 'not_linked' },
    });
    // The row is stamped (the state the next sweep's query filters on).
    expect(rows[0].needsReconnectAt).toBeInstanceOf(Date);
    expect(rows[0].needsReconnectReason).toBe('not_linked');

    // Exactly ONE warn line: the mailbox id and the reason code, and nothing
    // that could carry an email address or a token.
    const stampLogs = warn.mock.calls.map((c) => String(c[0])).filter((line) =>
      line.includes('needs reconnect'),
    );
    expect(stampLogs).toEqual([expect.stringContaining('inbound mailbox mb-ext needs reconnect: not_linked')]);
    expect(stampLogs[0]).not.toContain('owner@example.com');
  });

  it('the next sweep skips the stamped mailbox: no re-poll, no re-stamp, no re-log', async () => {
    const { svc, updateMany, providerPoll, findMany } = make({
      providerPoll: async () => ({ needsReconnect: true, reason: 'not_linked' }),
    });

    expect(await svc.runSweep()).toBe(0);
    // The sweep query itself excludes the stamped mailbox now.
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ needsReconnectAt: null }) }),
    );

    expect(await svc.runSweep()).toBe(0);
    expect(providerPoll).toHaveBeenCalledTimes(1); // polled once, then skipped
    expect(updateMany).toHaveBeenCalledTimes(1); // stamped once, never again
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('needs reconnect'))).toHaveLength(1);
  });

  it('a re-verdict on an already-stamped row is a no-op (the conditional write wins the race)', async () => {
    // forceIncludeStamped emulates a concurrent sweep that enumerated the row
    // before the stamp landed: the write must not double-stamp and must not
    // log a second line.
    const { svc, rows, updateMany } = make({
      providerPoll: async () => ({ needsReconnect: true, reason: 'not_linked' }),
      forceIncludeStamped: true,
    });
    rows[0].needsReconnectAt = new Date();
    rows[0].needsReconnectReason = 'not_linked';

    expect(await svc.runSweep()).toBe(0);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany.mock.calls[0][0].where).toEqual({ id: 'mb-ext', needsReconnectAt: null });
    // The pre-existing stamp is untouched (no second stamp, no second log).
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('needs reconnect'))).toHaveLength(0);
  });

  it('the sovereign-only sweep shape also excludes stamped mailboxes', async () => {
    delete process.env.INBOUND_WATCHER_EXTERNAL_ENABLED;
    const { svc, findMany } = make({ providerPoll: async () => null });
    await svc.runSweep();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ active: true, provider: 'stalwart', needsReconnectAt: null }),
      }),
    );
  });
});
