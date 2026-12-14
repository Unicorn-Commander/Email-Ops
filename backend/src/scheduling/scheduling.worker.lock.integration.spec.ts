import { Logger } from '@nestjs/common';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { SchedulingService } from './scheduling.service';
import { WorkerHeartbeatRegistry } from '../health/worker-heartbeats';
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

  /**
   * EO-TX-FIX-1 E1: a sweep that throws must NOT be swallowed inside the
   * advisory-lock $transaction callback (a swallowed error lets Prisma COMMIT
   * the transaction as if nothing happened - the aborted-transaction trap).
   * The error has to leave the callback (the write-free lock transaction is
   * rolled back) and be handled outside. On main the callback resolved after
   * logging, so callbackThrew stays false and the RED line fails.
   */
  it('a sweep that throws leaves the lock transaction, logs, skips the heartbeat, and the next tick runs', async () => {
    const heartbeats = { register: jest.fn(), markOk: jest.fn() } as unknown as WorkerHeartbeatRegistry;
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const failing = {
      surfaceDueSnoozes: jest.fn().mockRejectedValue(new Error('boom: sweep exploded')),
      fireDueScheduledSends: jest.fn().mockResolvedValue(0),
    };
    const w = new SchedulingWorker(failing as unknown as SchedulingService, a, heartbeats);

    const orig = a.$transaction.bind(a);
    let callbackThrew = false;
    (a as unknown as { $transaction: unknown }).$transaction = (cb: never, opts: never) =>
      orig(
        (async (tx: never) => {
          try {
            return await (cb as (t: never) => Promise<unknown>)(tx);
          } catch (err) {
            callbackThrew = true;
            throw err;
          }
        }) as never,
        opts,
      );
    try {
      expect(await w.runOnce()).toEqual({ snoozes: 0, scheduledSends: 0 });
      // RED on main: the catch inside the $transaction callback swallowed the
      // sweep error and the callback resolved (the lock tx COMMITed anyway).
      expect(callbackThrew).toBe(true);
      expect(
        warn.mock.calls
          .map((c) => String(c[0]))
          .some((m) => m.includes('scheduling sweep failed: boom: sweep exploded')),
      ).toBe(true);
      expect(heartbeats.markOk).not.toHaveBeenCalled();
      expect(await advisoryLocksHeld()).toBe(0);

      // The next tick of the same worker runs the sweep again.
      failing.surfaceDueSnoozes.mockResolvedValue(1);
      expect(await w.runOnce()).toEqual({ snoozes: 1, scheduledSends: 0 });
      expect(heartbeats.markOk).toHaveBeenCalledTimes(1);
      expect(await advisoryLocksHeld()).toBe(0);
    } finally {
      delete (a as unknown as { $transaction?: unknown }).$transaction;
      warn.mockRestore();
    }
  });
});
