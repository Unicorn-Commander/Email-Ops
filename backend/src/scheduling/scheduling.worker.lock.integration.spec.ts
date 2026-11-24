import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { SchedulingService } from './scheduling.service';
import { SCHEDULER_ADVISORY_LOCK_KEY, SchedulingWorker } from './scheduling.worker';

/**
 * EO167-F-1: two scheduler instances (two processes = two Prisma pools)
 * against ONE real Postgres. Only one runs a tick at a time, and the lock is
 * gone the moment the sweep ends, whatever pooled connection served it.
 */
describe('SchedulingWorker cross-process lock (integration)', () => {
  let a: PrismaService;
  let b: PrismaService;
  let observer: PrismaService;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    a = new PrismaService();
    b = new PrismaService();
    observer = new PrismaService();
    await Promise.all([a.$connect(), b.$connect(), observer.$connect()]);
  });

  afterAll(async () => {
    await Promise.all([a.$disconnect(), b.$disconnect(), observer.$disconnect()]);
  });

  async function advisoryLocksHeld(): Promise<number> {
    const rows = await observer.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*)::bigint AS n FROM pg_locks
      WHERE locktype = 'advisory' AND granted
        AND ((classid::bigint << 32) | objid::bigint) = ${SCHEDULER_ADVISORY_LOCK_KEY}::bigint`;
    return Number(rows[0].n);
  }

  /** A sweep that keeps its own pool busy (several connections) while it runs. */
  function service(prisma: PrismaService, gate: Promise<void>) {
    return {
      surfaceDueSnoozes: jest.fn(async () => {
        await Promise.all(Array.from({ length: 6 }, () => prisma.$queryRaw`SELECT 1 AS ok FROM pg_sleep(0.02)`));
        await gate;
        return 1;
      }),
      fireDueScheduledSends: jest.fn().mockResolvedValue(0),
    };
  }

  it('two instances tick at once: exactly one sweeps, and the lock is released after', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const sa = service(a, gate);
    const sb = service(b, gate);
    const wa = new SchedulingWorker(sa as unknown as SchedulingService, a);
    const wb = new SchedulingWorker(sb as unknown as SchedulingService, b);

    const first = wa.runOnce();
    // Wait until A holds the lock and is inside its sweep.
    for (let i = 0; i < 100 && sa.surfaceDueSnoozes.mock.calls.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sa.surfaceDueSnoozes).toHaveBeenCalledTimes(1);
    expect(await advisoryLocksHeld()).toBe(1);

    const second = await wb.runOnce();
    expect(second).toEqual({ snoozes: 0, scheduledSends: 0 });
    expect(sb.surfaceDueSnoozes).not.toHaveBeenCalled();

    open();
    expect(await first).toEqual({ snoozes: 1, scheduledSends: 0 });
    expect(await advisoryLocksHeld()).toBe(0);

    // The next tick of the OTHER instance now gets the lock.
    expect(await wb.runOnce()).toEqual({ snoozes: 1, scheduledSends: 0 });
    expect(sb.surfaceDueSnoozes).toHaveBeenCalledTimes(1);
    expect(await advisoryLocksHeld()).toBe(0);
  });

  it('ten back-to-back ticks on one instance never leave the lock behind', async () => {
    const s = service(a, Promise.resolve());
    const w = new SchedulingWorker(s as unknown as SchedulingService, a);
    for (let i = 0; i < 10; i += 1) await w.runOnce();
    expect(s.surfaceDueSnoozes).toHaveBeenCalledTimes(10);
    expect(await advisoryLocksHeld()).toBe(0);
  });
});
