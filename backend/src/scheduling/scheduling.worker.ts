import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SchedulingService } from './scheduling.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * The cross-process scheduler lock (Kit F92, periodic-jobs sweep).
 *
 * Every backend process runs this worker (there is no dedicated worker
 * container), so a scale-out or an overlapping deploy leaves two ticks racing.
 * The in-process `running` latch only stops overlap inside ONE process. A
 * Postgres advisory lock (try-locked per tick, held for the whole sweep)
 * serializes the sweep ACROSS processes: exactly one instance per tick runs a
 * sweep, every other skips it. The lock is connection-scoped: it dies with the
 * connection, so a crashed holder can never wedge the other instances.
 */
const SCHEDULER_ADVISORY_LOCK_KEY = 731299;

@Injectable()
export class SchedulingWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SchedulingWorker.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly scheduling: SchedulingService,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    if ((process.env.SCHEDULING_WORKER_DISABLED ?? '').trim().toLowerCase() === 'true') return;
    const intervalMs = Number.parseInt(process.env.SCHEDULING_WORKER_INTERVAL_MS ?? '30000', 10);
    this.timer = setInterval(
      () => void this.runOnce(),
      Number.isFinite(intervalMs) ? intervalMs : 30000,
    );
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runOnce(): Promise<{ snoozes: number; scheduledSends: number }> {
    if (this.running) return { snoozes: 0, scheduledSends: 0 };
    this.running = true;
    let lock: (() => Promise<void>) | null = null;
    try {
      lock = await this.acquireCrossProcessLock();
      if (lock === null) {
        // Another instance is mid-sweep: skip this tick (the row-level claims
        // below still make a stray double-tick idempotent).
        this.logger.log('scheduling sweep skipped: cross-process lock is held');
        return { snoozes: 0, scheduledSends: 0 };
      }
      const now = new Date();
      const snoozes = await this.scheduling.surfaceDueSnoozes(now);
      const scheduledSends = await this.scheduling.fireDueScheduledSends(now);
      if (typeof (this.scheduling as any).reconcileAgentInboxClaims === 'function')
        await this.scheduling.reconcileAgentInboxClaims(now);
      const deferredAgentSends =
        typeof (this.scheduling as any).fireDueAgentInboxSends === 'function'
          ? await this.scheduling.fireDueAgentInboxSends(now)
          : 0;
      if (snoozes || scheduledSends || deferredAgentSends) {
        this.logger.log(
          `scheduling sweep: surfaced=${snoozes} sent=${scheduledSends} deferred=${deferredAgentSends}`,
        );
      }
      return { snoozes, scheduledSends };
    } catch (err) {
      this.logger.warn(`scheduling sweep failed: ${(err as Error).message}`);
      return { snoozes: 0, scheduledSends: 0 };
    } finally {
      if (lock) await lock();
      this.running = false;
    }
  }

  /**
   * Try-lock the cross-process sweep. Resolves to the release function when
   * this instance holds the lock, or null when another instance does. A
   * DATABASE that cannot be reached degrades to running WITHOUT the lock: the
   * row-level claims (PENDING→CLAIMED / PENDING→APPROVED conditional writes)
   * already make a double-tick idempotent, so a lock failure must not wedge
   * the scheduler.
   */
  private async acquireCrossProcessLock(): Promise<(() => Promise<void>) | null> {
    try {
      const row = (await this.prisma.$queryRawUnsafe(
        'SELECT pg_try_advisory_lock($1) AS held',
        SCHEDULER_ADVISORY_LOCK_KEY,
      )) as Array<{ held: boolean }>;
      if (!row?.[0]?.held) return null;
      return async () => {
        await this.prisma.$queryRawUnsafe('SELECT pg_advisory_unlock($1)', SCHEDULER_ADVISORY_LOCK_KEY);
      };
    } catch (err) {
      this.logger.warn(
        `scheduling sweep advisory lock unavailable, continuing without it: ${(err as Error).message}`,
      );
      return async () => undefined;
    }
  }
}
