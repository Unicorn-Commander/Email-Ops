import { Global, Injectable, Module } from '@nestjs/common';

/**
 * EO-SILENT-F5 (informational): the periodic workers used to fail silently —
 * /health reported db + memory only, so a worker that stopped sweeping looked
 * exactly like a healthy process. Each periodic worker records an in-memory
 * lastSweepOkAt here after a successful pass; /health renders the registry as
 * an informational `workers` block. A worker is `stale` when its last
 * successful sweep is older than WORKER_STALE_AFTER_INTERVALS of its own
 * interval (or it never completed one — dormant workers read as stale, which
 * is the truth). This NEVER feeds the HTTP status: whether a stale sweep
 * should fail /health is an operator decision, not a code default.
 */

/** A worker is stale once its last success is older than N × its interval. */
export const WORKER_STALE_AFTER_INTERVALS = 3;

/** The stable keys of the /health `workers` block. */
export const WORKER_HEARTBEAT_NAMES = {
  scheduling: 'scheduling',
  inboundWatcher: 'inbound-watcher',
  staleApprovalSweep: 'stale-approval-sweep',
} as const;

export interface WorkerHeartbeatView {
  lastSweepOkAt: string | null;
  intervalMs: number;
  stale: boolean;
}

@Injectable()
export class WorkerHeartbeatRegistry {
  private readonly workers = new Map<string, { intervalMs: number; lastOkAt: Date | null }>();

  /** Declare a worker (and (re)state its interval). Idempotent. */
  register(name: string, intervalMs: number): void {
    const existing = this.workers.get(name);
    if (existing) existing.intervalMs = intervalMs;
    else this.workers.set(name, { intervalMs, lastOkAt: null });
  }

  /** Stamp one successful pass. Unknown names are ignored (register first). */
  markOk(name: string, at: Date = new Date()): void {
    const worker = this.workers.get(name);
    if (worker) worker.lastOkAt = at;
  }

  /** The informational /health view. `now` is injectable for deterministic tests. */
  snapshot(now: Date = new Date()): Record<string, WorkerHeartbeatView> {
    const out: Record<string, WorkerHeartbeatView> = {};
    for (const [name, worker] of this.workers) {
      out[name] = {
        lastSweepOkAt: worker.lastOkAt ? worker.lastOkAt.toISOString() : null,
        intervalMs: worker.intervalMs,
        stale:
          !worker.lastOkAt ||
          now.getTime() - worker.lastOkAt.getTime() >
            WORKER_STALE_AFTER_INTERVALS * worker.intervalMs,
      };
    }
    return out;
  }
}

/** One shared registry for every module: global so each worker just injects it. */
@Global()
@Module({ providers: [WorkerHeartbeatRegistry], exports: [WorkerHeartbeatRegistry] })
export class WorkerHeartbeatsModule {}
