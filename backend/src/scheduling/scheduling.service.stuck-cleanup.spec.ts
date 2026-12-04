import { CleanupBatchState, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { EmailService } from '../email/email.service';
import {
  STUCK_APPROVED_CLEANUP_BATCH_MS,
  STUCK_APPROVED_CLEANUP_BATCH_REASON,
  SchedulingService,
} from './scheduling.service';

/**
 * EO-TWICE-N1 (unit, hermetic): a cleanup batch claimed by an approval
 * (approvedByUcUid set, still PENDING, no engine result) whose claiming process
 * crashed must not stay PENDING forever. The scheduling sweep fails such
 * batches once the claim is older than STUCK_APPROVED_CLEANUP_BATCH_MS, using
 * only existing status values and columns, and records the reason
 * "stuck after approval" in the batch's own result JSON.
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
      if ('equals' in cond) return cond.equals === Prisma.DbNull ? value === null : value === cond.equals;
      if ('lt' in cond) return (value as Date).getTime() < (cond.lt as Date).getTime();
      return false;
    }
    return value === want;
  });
}

function makeFixture(batches: FakeBatch[]) {
  const scan = jest.fn(async ({ where = {}, take = 50 }: any) =>
    batches.filter((b) => matchesWhere(b, where)).slice(0, take),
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
  it('fails a claimed PENDING batch with no result once the claim is older than the window', async () => {
    const batch = stuckBatch();
    const { service } = makeFixture([batch]);

    await expect(service.sweepStuckApprovedCleanupBatches(NOW)).resolves.toBe(1);
    expect(batch.state).toBe(CleanupBatchState.FAILED);
    expect(batch.result).toMatchObject({ reason: STUCK_APPROVED_CLEANUP_BATCH_REASON });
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

  it('the window is the module constant (30 minutes)', () => {
    expect(STUCK_APPROVED_CLEANUP_BATCH_MS).toBe(30 * 60_000);
  });
});
