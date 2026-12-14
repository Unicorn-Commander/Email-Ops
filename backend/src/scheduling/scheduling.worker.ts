import { Injectable, Logger, Optional, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SchedulingService } from './scheduling.service';
import { PrismaService } from '../prisma/prisma.service';
import { WORKER_HEARTBEAT_NAMES, WorkerHeartbeatRegistry } from '../health/worker-heartbeats';

/**
 * The cross-process scheduler lock (Kit F92, periodic-jobs sweep).
 *
 * Every backend process runs this worker (there is no dedicated worker
 * container), so a scale-out or an overlapping deploy leaves two ticks racing.
 * The in-process `running` latch only stops overlap inside ONE process.
 *
 * The lock is a TRANSACTION-scoped advisory lock (pg_try_advisory_xact_lock)
 * taken inside one interactive $transaction that stays open for the whole
 * sweep. A session lock (pg_try_advisory_lock) is wrong over Prisma's pool:
 * the lock and the unlock can run on two different pooled connections, so the
 * unlock is a no-op and the lock leaks on an idle pooled connection until it
 * is recycled. The transaction pins one connection; Postgres releases the
 * lock at COMMIT/ROLLBACK, or when the connection dies (a crashed holder never
 * wedges the other instances).
 *
 * The sweep itself runs on other pooled connections (its writes are not part
 * of the lock transaction). If a sweep outlives SWEEP_LOCK_TIMEOUT_MS Prisma
 * rolls the lock transaction back early; the row-level claims still make a
 * late overlap idempotent.
 */
export const SCHEDULER_ADVISORY_LOCK_KEY = 731299;
const SWEEP_LOCK_TIMEOUT_MS = 10 * 60_000;

type SweepResult = { snoozes: number; scheduledSends: number };
const NOTHING: SweepResult = { snoozes: 0, scheduledSends: 0 };

/**
 * EO-TX-FIX-1 E1: true for Prisma's own transaction lifecycle failures (P2028:
 * the interactive transaction timed out, was closed, or could not be opened),
 * as opposed to a failure raised by the sweep itself.
 */
function isLockTransactionAbort(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2028';
}

@Injectable()
export class SchedulingWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SchedulingWorker.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly scheduling: SchedulingService,
    private readonly prisma: PrismaService,
    // EO-SILENT-F5: optional (last) so the positional unit specs stay valid.
    @Optional() private readonly heartbeats?: WorkerHeartbeatRegistry,
  ) {
    // Declared even when the worker is disabled, so /health lists it (stale).
    this.heartbeats?.register(WORKER_HEARTBEAT_NAMES.scheduling, this.intervalMs());
  }

  private intervalMs(): number {
    const intervalMs = Number.parseInt(process.env.SCHEDULING_WORKER_INTERVAL_MS ?? '30000', 10);
    return Number.isFinite(intervalMs) ? intervalMs : 30000;
  }

  onModuleInit(): void {
    if ((process.env.SCHEDULING_WORKER_DISABLED ?? '').trim().toLowerCase() === 'true') return;
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs());
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runOnce(): Promise<SweepResult> {
    if (this.running) return NOTHING;
    this.running = true;
    try {
      return await this.withCrossProcessLock();
    } finally {
      this.running = false;
    }
  }

  /**
   * Run one sweep while holding the cross-process lock. Another holder means
   * this tick is skipped. A lock query that FAILS also skips the tick: the
   * sweep never runs unlocked.
   */
  private async withCrossProcessLock(): Promise<SweepResult> {
    let locked = false;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const row = await tx.$queryRaw<Array<{ held: boolean }>>`
            SELECT pg_try_advisory_xact_lock(${SCHEDULER_ADVISORY_LOCK_KEY}::bigint) AS held`;
          if (row?.[0]?.held !== true) {
            this.logger.log('scheduling sweep skipped: cross-process lock is held');
            return NOTHING;
          }
          locked = true;
          // EO-TX-FIX-1 E1: the sweep failure is NOT caught inside the lock
          // transaction. A catch here swallows the error and lets Prisma COMMIT
          // the transaction; once any statement of that transaction has failed,
          // PostgreSQL answers 25P02 to everything after it and the COMMIT is
          // silently turned into a ROLLBACK, so a write added through `tx`
          // later would be lost while the code believes it committed. The lock
          // transaction is write-free, so letting the error roll it back loses
          // nothing; the failure is handled by the catch OUTSIDE the
          // transaction below.
          const result = await this.sweep();
          // EO-SILENT-F5: a completed sweep is the heartbeat. A tick skipped
          // because another instance holds the lock is NOT one (this process
          // did no work); a failed sweep is not one either.
          this.heartbeats?.markOk(WORKER_HEARTBEAT_NAMES.scheduling);
          return result;
        },
        { maxWait: 10_000, timeout: SWEEP_LOCK_TIMEOUT_MS },
      );
    } catch (err) {
      // A sweep error reaches this catch only after its lock transaction has
      // been rolled back (never committed around the failure). A P2028 after
      // the lock was taken is the lock transaction ending early (e.g. its
      // timeout), not a sweep failure; the log lines keep their exact wording.
      const message = (err as Error).message;
      if (locked && !isLockTransactionAbort(err)) {
        this.logger.warn(`scheduling sweep failed: ${message}`);
      } else {
        this.logger.warn(
          locked
            ? `scheduling sweep lock transaction ended early: ${message}`
            : `scheduling sweep skipped: cross-process lock unavailable: ${message}`,
        );
      }
      return NOTHING;
    }
  }

  private async sweep(): Promise<SweepResult> {
    const now = new Date();
    const snoozes = await this.scheduling.surfaceDueSnoozes(now);
    const scheduledSends = await this.scheduling.fireDueScheduledSends(now);
    if (typeof (this.scheduling as any).reconcileAgentInboxClaims === 'function')
      await this.scheduling.reconcileAgentInboxClaims(now);
    const deferredAgentSends =
      typeof (this.scheduling as any).fireDueAgentInboxSends === 'function'
        ? await this.scheduling.fireDueAgentInboxSends(now)
        : 0;
    // EO-TWICE-N1: fail cleanup batches whose approval claim outlived the
    // process that made it (claimed, but no engine result ever came back).
    const stuckCleanupBatches =
      typeof (this.scheduling as any).sweepStuckApprovedCleanupBatches === 'function'
        ? await this.scheduling.sweepStuckApprovedCleanupBatches(now)
        : 0;
    if (snoozes || scheduledSends || deferredAgentSends || stuckCleanupBatches) {
      this.logger.log(
        `scheduling sweep: surfaced=${snoozes} sent=${scheduledSends} deferred=${deferredAgentSends} stuck-cleanup=${stuckCleanupBatches}`,
      );
    }
    return { snoozes, scheduledSends };
  }
}
