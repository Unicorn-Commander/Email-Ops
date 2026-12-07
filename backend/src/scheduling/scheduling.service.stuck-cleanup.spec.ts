import { Logger } from '@nestjs/common';
import { CleanupBatchState, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { EmailService } from '../email/email.service';
import {
  STUCK_APPROVED_CLEANUP_BATCH_MINUTES_ENV,
  STUCK_APPROVED_CLEANUP_BATCH_MS,
  stuckApprovedCleanupBatchReason,
  SchedulingService,
} from './scheduling.service';

/**
 * EO-TWICE-N1 (unit, hermetic): a cleanup batch claimed by an approval
 * (approvedByUcUid set, still PENDING, no engine result) whose claiming process
 * crashed must not stay PENDING forever. The scheduling sweep fails such
 * batches once the claim is older than the sweep window (default 30 minutes,
 * env-overridable via CLEANUP_STUCK_CLAIM_MINUTES), using only existing status
 * values and columns, records the clear re-run reason in the batch's own
 * result JSON, and logs one WARN per failed batch.
 *
 * Fictional data only. No network, no database.
 */

const WS = '00000000-0000-4000-8000-0000000000c3';

interface FakeBatch extends Record<string, unknown> {
  id: string;
  workspaceId: string;
  state: string;
  approvedByUcUid: string | null;
  result: Record<string, unknown> | null;
  updatedAt: Date;
}

function matchesWhere(row: FakeBatch, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, want]) => {
    const value = row[key];
    if (want && typeof want === 'object' && !Array.isArray(want) && !(want instanceof Date)) {
      const cond = want as Record<string, unknown>;
      if ('not' in cond) return !(cond.not === null && value === null);
      if ('equals' in cond)
        return cond.equals === Prisma.DbNull ? value === null : value === cond.equals;
      if ('lt' in cond) return (value as Date).getTime() < (cond.lt as Date).getTime();
      return false;
    }
    return value === want;
  });
}

function makeFixture(batches: FakeBatch[]) {
  // The scan hands out snapshots (like a real read): later mutations of the
  // live rows must not leak into the row the sweep re-checks against.
  const scan = jest.fn(async ({ where = {}, take = 50 }: any) =>
    batches
      .filter((b) => matchesWhere(b, where))
      .slice(0, take)
      .map((b) => ({ ...b })),
  );
  const updateMany = jest.fn(async ({ where = {}, data = {} }: any) => {
    const rows = batches.filter((b) => matchesWhere(b, where));
    rows.forEach((row) => Object.assign(row, data));
    return { count: rows.length };
  });
  const tx = { cleanupBatch: { updateMany } };
  const prisma = {
    systemClient: { cleanupBatch: { findMany: scan } },
    withWorkspace: jest.fn((_ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
      Promise.resolve(fn(tx)),
    ),
  } as unknown as PrismaService;
  const service = new SchedulingService(
    prisma,
    {} as unknown as StalwartPort,
    {} as unknown as MailProviderPort,
    {} as unknown as EmailService,
  );
  return { service, updateMany };
}

const stuckBatch = (overrides: Partial<FakeBatch> = {}): FakeBatch => ({
  id: 'batch-stuck-1',
  workspaceId: WS,
  state: CleanupBatchState.PENDING,
  approvedByUcUid: 'uc-uid-approver',
  result: null,
  updatedAt: new Date('2026-12-04T10:00:00.000Z'),
  ...overrides,
});

const NOW = new Date('2026-12-04T11:00:00.000Z');

describe('EO-TWICE-N1: stuck-after-approval cleanup batch sweep (unit)', () => {
  const env = process.env;
  beforeEach(() => {
    process.env = { ...env };
    delete process.env[STUCK_APPROVED_CLEANUP_BATCH_MINUTES_ENV];
  });
  afterAll(() => {
    process.env = env;
  });

  it('fails a claimed PENDING batch with no result once the claim is older than the window', async () => {
    const batch = stuckBatch();
    const { service } = makeFixture([batch]);

    await expect(service.sweepStuckApprovedCleanupBatches(NOW)).resolves.toBe(1);
    expect(batch.state).toBe(CleanupBatchState.FAILED);
    expect(batch.result).toMatchObject({
      reason:
        'cleanup claimed but no result after 30 minutes; nothing was executed ' +
        'after the claim, re-run the cleanup',
    });
    // Only existing columns are touched: no new fields appear.
    expect(Object.keys(batch).sort()).toEqual(
      ['approvedByUcUid', 'id', 'result', 'state', 'updatedAt', 'workspaceId'].sort(),
    );
  });

  it('leaves claims younger than the window, unclaimed batches, and batches with a result alone', async () => {
    const fresh = stuckBatch({ id: 'batch-fresh', updatedAt: new Date(NOW.getTime() - 60_000) });
    const unclaimed = stuckBatch({ id: 'batch-unclaimed', approvedByUcUid: null });
    const withResult = stuckBatch({ id: 'batch-done', result: { completed: 3 } });
    const { service, updateMany } = makeFixture([fresh, unclaimed, withResult]);

    await expect(service.sweepStuckApprovedCleanupBatches(NOW)).resolves.toBe(0);
    expect(updateMany).not.toHaveBeenCalled();
    expect(fresh.state).toBe(CleanupBatchState.PENDING);
    expect(unclaimed.state).toBe(CleanupBatchState.PENDING);
    expect(withResult.state).toBe(CleanupBatchState.PENDING);
  });

  it('a result that lands between the scan and the write wins (conditional re-check)', async () => {
    const batch = stuckBatch();
    const { service } = makeFixture([batch]);
    // Simulate the engine result committing after the scan but before the
    // conditional update: the sweep must not clobber it.
    const originalFindMany = (service as any).prisma.systemClient.cleanupBatch.findMany;
    (service as any).prisma.systemClient.cleanupBatch.findMany = async (args: any) => {
      const rows = await originalFindMany(args);
      batch.result = { completed: 1 };
      return rows;
    };

    await expect(service.sweepStuckApprovedCleanupBatches(NOW)).resolves.toBe(0);
    expect(batch.state).toBe(CleanupBatchState.PENDING);
    expect(batch.result).toEqual({ completed: 1 });
  });

  it('the conditional write pins the exact claim: a re-claim after the scan is not overwritten', async () => {
    const batch = stuckBatch();
    const { service } = makeFixture([batch]);
    const originalFindMany = (service as any).prisma.systemClient.cleanupBatch.findMany;
    (service as any).prisma.systemClient.cleanupBatch.findMany = async (args: any) => {
      const rows = await originalFindMany(args);
      // A different approver re-claimed the batch between scan and write.
      batch.approvedByUcUid = 'uc-uid-other';
      return rows;
    };

    await expect(service.sweepStuckApprovedCleanupBatches(NOW)).resolves.toBe(0);
    expect(batch.state).toBe(CleanupBatchState.PENDING);
  });

  it('the window is env-overridable in minutes (default 30)', async () => {
    expect(STUCK_APPROVED_CLEANUP_BATCH_MS).toBe(30 * 60_000);
    expect(stuckApprovedCleanupBatchReason(STUCK_APPROVED_CLEANUP_BATCH_MS)).toContain(
      'after 30 minutes',
    );

    // 10 minutes before NOW: older than a 5-minute window, younger than 30.
    const batch = stuckBatch({ updatedAt: new Date(NOW.getTime() - 10 * 60_000) });
    const { service } = makeFixture([batch]);
    await expect(service.sweepStuckApprovedCleanupBatches(NOW)).resolves.toBe(0);
    expect(batch.state).toBe(CleanupBatchState.PENDING);

    process.env[STUCK_APPROVED_CLEANUP_BATCH_MINUTES_ENV] = '5';
    const { service: fast } = makeFixture([batch]);
    await expect(fast.sweepStuckApprovedCleanupBatches(NOW)).resolves.toBe(1);
    expect(batch.state).toBe(CleanupBatchState.FAILED);
    expect(batch.result).toMatchObject({
      reason: stuckApprovedCleanupBatchReason(5 * 60_000),
    });

    // Garbage values fall back to the 30-minute default.
    process.env[STUCK_APPROVED_CLEANUP_BATCH_MINUTES_ENV] = 'not-a-number';
    const fresh = stuckBatch({
      id: 'batch-fresh-2',
      updatedAt: new Date(NOW.getTime() - 10 * 60_000),
    });
    const { service: fallback } = makeFixture([fresh]);
    await expect(fallback.sweepStuckApprovedCleanupBatches(NOW)).resolves.toBe(0);
    expect(fresh.state).toBe(CleanupBatchState.PENDING);
  });

  it('logs exactly one WARN per failed batch and none for untouched rows', async () => {
    const stuck = stuckBatch({ id: 'batch-warn-1' });
    const stuck2 = stuckBatch({
      id: 'batch-warn-2',
      updatedAt: new Date(NOW.getTime() - 90 * 60_000),
    });
    const fresh = stuckBatch({
      id: 'batch-warn-fresh',
      updatedAt: new Date(NOW.getTime() - 60_000),
    });
    const { service } = makeFixture([stuck, stuck2, fresh]);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    try {
      await expect(service.sweepStuckApprovedCleanupBatches(NOW)).resolves.toBe(2);
      const sweepWarns = warn.mock.calls.filter((args) =>
        String(args[0]).includes('cleanup-batch sweep'),
      );
      expect(sweepWarns).toHaveLength(2);
      expect(String(sweepWarns[0][0])).toContain('batch=batch-warn-1');
      expect(String(sweepWarns[1][0])).toContain('batch=batch-warn-2');
      expect(String(sweepWarns[0][0])).toContain('re-run the cleanup');
    } finally {
      warn.mockRestore();
    }
  });
});
