import {
  humanAge,
  mergeNotifyStamp,
  readLastReminded,
  StaleApprovalSweepService,
} from './stale-approval-sweep.service';
import { BUSINESS_TIME_ZONE } from '../common/business-time';
import { AGENT_INBOX_DEEP_LINK } from './stable-notifier.service';

/**
 * Pure-unit coverage (mocked Prisma + notifier): the due-item filter (never
 * reminded / reminded >24h ago), the grouped digest (header count, oldest age,
 * bullet cap + overflow), the payload MERGE that preserves policy, and the
 * confirm-on-success stamp (a failed post writes no stamp → retried next hour).
 */
describe('StaleApprovalSweepService', () => {
  it('registers the hourly sweep cron with the business zone', () => {
    const options = Reflect.getMetadata(
      'SCHEDULE_CRON_OPTIONS',
      StaleApprovalSweepService.prototype.scheduledSweep,
    ) as { timeZone?: string };

    expect(options.timeZone).toBe(BUSINESS_TIME_ZONE);
  });

  const NOW = new Date('2026-07-20T12:00:00Z');
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000);

  function row(over: Partial<any> = {}): any {
    return {
      id: over.id ?? 'i1',
      workspaceId: over.workspaceId ?? 'ws1',
      kind: over.kind ?? 'EMAIL',
      summary: over.summary ?? 'Re: Order → alice@acme.test — held: L1-external-requires-approval',
      draftedBy: over.draftedBy ?? 'perry',
      createdAt: over.createdAt ?? hoursAgo(48),
      payload: over.payload ?? null,
    };
  }

  function makeSweep(opts: {
    rows?: any[];
    notifyText?: jest.Mock;
    dormant?: boolean;
    claimCount?: number;
  }) {
    const findMany = jest.fn().mockResolvedValue(opts.rows ?? []);
    const { executeRaw, prisma: base } = rawPrisma(opts.claimCount ?? 1);
    const prisma = { systemClient: { agentInboxItem: { findMany } }, withWorkspace: base.withWorkspace };
    const notifyText = opts.notifyText ?? jest.fn().mockResolvedValue(true);
    const notifier = { isDormant: () => opts.dormant ?? false, notifyText };
    const svc = new StaleApprovalSweepService(prisma as any, notifier as any);
    return { svc, findMany, executeRaw, withWorkspace: base.withWorkspace, notifyText };
  }

  /** The claim/release SQL is exercised on real PG in the .claims.integration spec. */
  function rawPrisma(claimCount: number) {
    const executeRaw = jest.fn((strings: TemplateStringsArray, ...values: unknown[]) =>
      Promise.resolve(strings.join('?').includes('jsonb_build_object') ? claimCount : 1),
    );
    const withWorkspace = jest.fn((_ws: string, _uc: string | null, cb: any) => cb({ $executeRaw: executeRaw }));
    return { executeRaw, prisma: { withWorkspace } };
  }
  const isClaim = (c: unknown[]) => (c[0] as TemplateStringsArray).join('?').includes('jsonb_build_object');
  // Claim values: [now, id, workspaceId, seen]; release values: [seen, seen, id, workspaceId, now].
  const claims = (m: jest.Mock) => m.mock.calls.filter(isClaim);
  const releases = (m: jest.Mock) => m.mock.calls.filter((c) => !isClaim(c));

  describe('pure helpers', () => {
    it('readLastReminded parses payload.notify.lastRemindedAt (null on absence/garbage)', () => {
      expect(readLastReminded(null)).toBeNull();
      expect(readLastReminded({ policy: {} })).toBeNull();
      expect(readLastReminded({ notify: { lastRemindedAt: 'nope' } })).toBeNull();
      const d = readLastReminded({ notify: { lastRemindedAt: '2026-07-20T00:00:00Z' } });
      expect(d?.toISOString()).toBe('2026-07-20T00:00:00.000Z');
    });

    it('mergeNotifyStamp sets lastRemindedAt WITHOUT clobbering policy or other notify keys', () => {
      const merged = mergeNotifyStamp(
        { policy: { decision: 'hold', reasons: [{ code: 'x' }] }, notify: { seenBy: 'u1' }, extra: 7 },
        NOW,
      );
      expect(merged.policy).toEqual({ decision: 'hold', reasons: [{ code: 'x' }] });
      expect(merged.extra).toBe(7);
      expect((merged.notify as any).seenBy).toBe('u1');
      expect((merged.notify as any).lastRemindedAt).toBe(NOW.toISOString());
    });

    it('humanAge picks the coarsest unit', () => {
      expect(humanAge(12 * 86400_000)).toBe('12d');
      expect(humanAge(5 * 3600_000)).toBe('5h');
      expect(humanAge(30 * 60_000)).toBe('30m');
      expect(humanAge(10_000)).toBe('10s');
    });
  });

  describe('runSweep', () => {
    it('groups due items into ONE message (count + oldest age + deep link) and stamps each', async () => {
      const rows = [
        row({ id: 'a', createdAt: hoursAgo(72), summary: 'Re: A' }),
        row({ id: 'b', createdAt: hoursAgo(48), summary: 'Re: B' }),
        row({ id: 'c', workspaceId: 'ws2', createdAt: hoursAgo(30), summary: 'Archive 4 threads', kind: 'CLEANUP' }),
      ];
      const { svc, notifyText, executeRaw, withWorkspace } = makeSweep({ rows });
      const reminded = await svc.runSweep(NOW);

      expect(reminded).toBe(3);
      expect(notifyText).toHaveBeenCalledTimes(1);
      const msg = notifyText.mock.calls[0][0] as string;
      expect(msg).toContain('3 approvals waiting, oldest 3d:');
      expect(msg).toContain('• Re: A (3d)');
      expect(msg).toContain('• Archive 4 threads (1d)');
      expect(msg).toContain(AGENT_INBOX_DEEP_LINK);

      // Each due item is stamped, fenced by its own workspace.
      expect(claims(executeRaw)).toHaveLength(3);
      expect(withWorkspace).toHaveBeenCalledWith('ws2', 'notify-sweep', expect.any(Function));
      const [, ...values] = claims(executeRaw)[0];
      expect(values).toEqual([NOW.toISOString(), 'a', 'ws1', null]);
    });

    it('EO-XSS-STABLE-MD-1: forged-link summary/kind/draftedBy render as literal text in the digest', async () => {
      const rows = [
        row({
          id: 'phish',
          summary: 'Approve [One-click](https://evil.example) now',
          kind: '[x](https://evil.example)',
          draftedBy: '`evil` *sender*',
        }),
      ];
      const { svc, notifyText } = makeSweep({ rows });
      await svc.runSweep(NOW);

      const msg = notifyText.mock.calls[0][0] as string;
      expect(msg).toContain(
        '• Approve \\[One-click\\]\\(https://evil.example\\) now (2d)',
      );
      // The kind fallback branch is escaped too (no summary → "kind from by").
      const rows2 = [
        {
          id: 'phish2',
          workspaceId: 'ws1',
          kind: '[x](https://evil.example)',
          summary: null,
          draftedBy: '`evil` *sender*',
          createdAt: hoursAgo(48),
          payload: null,
        },
      ];
      const again = makeSweep({ rows: rows2 });
      await again.svc.runSweep(NOW);
      const msg2 = again.notifyText.mock.calls[0][0] as string;
      expect(msg2).toContain('• \\[x\\]\\(https://evil.example\\) from \\`evil\\` \\*sender\\* (2d)');
      // No raw markdown link survives anywhere in the digest.
      expect(msg).not.toMatch(/\[[^\]]+\]\(/);
      expect(msg2).not.toMatch(/\[[^\]]+\]\(/);
    });

    it('filters out items reminded <24h ago; keeps never-reminded and >24h-ago', async () => {
      const rows = [
        row({ id: 'fresh', payload: { notify: { lastRemindedAt: hoursAgo(12).toISOString() } } }),
        row({ id: 'stale', payload: { notify: { lastRemindedAt: hoursAgo(30).toISOString() } } }),
        row({ id: 'never', payload: { policy: { decision: 'hold' } } }),
      ];
      const { svc, notifyText, executeRaw } = makeSweep({ rows });
      const reminded = await svc.runSweep(NOW);

      expect(reminded).toBe(2);
      const msg = notifyText.mock.calls[0][0] as string;
      expect(msg).toContain('2 approvals waiting');
      const stampedIds = claims(executeRaw).map((c) => c[2]);
      expect(stampedIds.sort()).toEqual(['never', 'stale']);
    });

    it('claims with the stamp it read (absent = null), so a changed stamp is not overwritten', async () => {
      const prior = hoursAgo(30).toISOString();
      const rows = [
        row({ id: 'held', payload: { policy: { decision: 'hold' } } }),
        row({ id: 'again', payload: { notify: { lastRemindedAt: prior } } }),
      ];
      const { svc, executeRaw } = makeSweep({ rows });
      await svc.runSweep(NOW);
      expect(claims(executeRaw).map((c) => c[4])).toEqual([null, prior]);
    });

    it('caps the bullet list at 8 + "…and N more"', async () => {
      const rows = Array.from({ length: 11 }, (_, i) =>
        row({ id: `n${i}`, createdAt: hoursAgo(48 - i), summary: `Item ${i}` }),
      );
      const { svc, notifyText } = makeSweep({ rows });
      await svc.runSweep(NOW);
      const msg = notifyText.mock.calls[0][0] as string;
      const bulletCount = (msg.match(/^• /gm) ?? []).length;
      expect(bulletCount).toBe(9); // 8 items + the overflow line
      expect(msg).toContain('• …and 3 more');
      expect(msg).toContain('11 approvals waiting');
    });

    it('confirm-on-success: a FAILED post releases the claim (restores the old stamp) and returns 0', async () => {
      const rows = [row({ id: 'a' }), row({ id: 'b' })];
      const notifyText = jest.fn().mockResolvedValue(false);
      const { svc, executeRaw } = makeSweep({ rows, notifyText });
      const reminded = await svc.runSweep(NOW);
      expect(reminded).toBe(0);
      expect(notifyText).toHaveBeenCalledTimes(1);
      // 2 claims + 2 releases (the failed post restores the old stamp so the
      // items re-remind next hour).
      expect(claims(executeRaw)).toHaveLength(2);
      expect(releases(executeRaw).map((c) => c[3])).toEqual(['a', 'b']);
    });

    it('EO168-R2-P3-5: a post that THROWS releases the claims and returns 0', async () => {
      const rows = [row({ id: 'a' }), row({ id: 'b' })];
      const notifyText = jest.fn().mockRejectedValue(new Error('webhook unreachable'));
      const { svc, executeRaw } = makeSweep({ rows, notifyText });
      expect(await svc.runSweep(NOW)).toBe(0);
      expect(claims(executeRaw)).toHaveLength(2);
      expect(releases(executeRaw).map((c) => c[3])).toEqual(['a', 'b']);
    });

    it('two concurrent sweeps post ONE reminder: the second claims zero items (Kit F92)', async () => {
      const rows = [row({ id: 'a' }), row({ id: 'b' })];
      // Sweep A claims both items (count 1); sweep B's conditional claim
      // matches nothing (count 0) because A already stamped them.
      const a = rawPrisma(1);
      const b = rawPrisma(0);
      const find = () => ({ agentInboxItem: { findMany: jest.fn().mockResolvedValue(rows) } });
      const notifyTextA = jest.fn().mockResolvedValue(true);
      const notifyTextB = jest.fn().mockResolvedValue(true);
      const svcA = new StaleApprovalSweepService(
        { systemClient: find(), withWorkspace: a.prisma.withWorkspace } as any,
        { isDormant: () => false, notifyText: notifyTextA } as any,
      );
      const svcB = new StaleApprovalSweepService(
        { systemClient: find(), withWorkspace: b.prisma.withWorkspace } as any,
        { isDormant: () => false, notifyText: notifyTextB } as any,
      );
      const [ra, rb] = await Promise.all([svcA.runSweep(NOW), svcB.runSweep(NOW)]);
      expect(ra).toBe(2);
      expect(rb).toBe(0); // B claimed zero items, posted nothing
      expect(notifyTextA).toHaveBeenCalledTimes(1);
      expect(notifyTextB).not.toHaveBeenCalled();
      expect(claims(b.executeRaw)).toHaveLength(2); // B tried to claim, matched nothing
    });

    it('nothing due → no notify, no stamp, returns 0', async () => {
      const { svc, notifyText, executeRaw } = makeSweep({ rows: [] });
      expect(await svc.runSweep(NOW)).toBe(0);
      expect(notifyText).not.toHaveBeenCalled();
      expect(executeRaw).not.toHaveBeenCalled();
    });

    it('EO-SW2-2: a claim failure logs a WARN naming the item id (degrade-clean)', async () => {
      const { svc, withWorkspace } = makeSweep({ rows: [row({ id: 'warn-1' })] });
      const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
      (withWorkspace as jest.Mock).mockImplementation((_ws: string, _uc: string | null, cb: any) =>
        cb({ $executeRaw: jest.fn().mockRejectedValue(new Error('deadlock')) }),
      );

      expect(await svc.runSweep(NOW)).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('stale-approval claim failed for item warn-1'),
      );
    });
  });

  describe('scheduledSweep gating', () => {
    afterEach(() => delete process.env.EMAIL_OPS_NOTIFY_ENABLED);

    it('does NOTHING while EMAIL_OPS_NOTIFY_ENABLED is off (no scan)', async () => {
      delete process.env.EMAIL_OPS_NOTIFY_ENABLED;
      const { svc, findMany } = makeSweep({ rows: [row()] });
      await svc.scheduledSweep();
      expect(findMany).not.toHaveBeenCalled();
    });

    it('does NOTHING when the notifier is dormant even if enabled', async () => {
      process.env.EMAIL_OPS_NOTIFY_ENABLED = 'true';
      const { svc, findMany } = makeSweep({ rows: [row()], dormant: true });
      await svc.scheduledSweep();
      expect(findMany).not.toHaveBeenCalled();
    });

    it('runs the sweep when enabled AND the notifier is active', async () => {
      process.env.EMAIL_OPS_NOTIFY_ENABLED = 'true';
      const { svc, findMany } = makeSweep({ rows: [] });
      await svc.scheduledSweep();
      expect(findMany).toHaveBeenCalledTimes(1);
    });
  });
});
