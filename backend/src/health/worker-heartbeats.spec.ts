import { ConfigService } from '@nestjs/config';
import { HealthCheckService, MemoryHealthIndicator } from '@nestjs/terminus';
import { HealthController } from './health.controller';
import { PrismaHealthIndicator } from './prisma.health';
import {
  WORKER_HEARTBEAT_NAMES,
  WORKER_STALE_AFTER_INTERVALS,
  WorkerHeartbeatRegistry,
} from './worker-heartbeats';

/**
 * EO-SILENT-F5 (unit, hermetic): each periodic worker records an in-memory
 * lastSweepOkAt; /health renders them as an informational `workers` block with
 * each timestamp and a `stale` boolean (older than 3 intervals). The block is
 * appended to the SUCCESS body only and never feeds the terminus checks, so
 * the HTTP status of /health cannot change because of it.
 */

const NOW = new Date('2026-12-04T12:00:00.000Z');

describe('WorkerHeartbeatRegistry (unit)', () => {
  it('a registered worker that never completed a sweep is listed and stale', () => {
    const registry = new WorkerHeartbeatRegistry();
    registry.register(WORKER_HEARTBEAT_NAMES.scheduling, 30_000);
    expect(registry.snapshot(NOW)).toEqual({
      scheduling: { lastSweepOkAt: null, intervalMs: 30_000, stale: true, off: false },
    });
  });

  it('markOk clears stale; aging past 3 intervals sets it again', () => {
    const registry = new WorkerHeartbeatRegistry();
    registry.register(WORKER_HEARTBEAT_NAMES.inboundWatcher, 60_000);
    registry.markOk(WORKER_HEARTBEAT_NAMES.inboundWatcher, NOW);

    expect(registry.snapshot(NOW)[WORKER_HEARTBEAT_NAMES.inboundWatcher]).toEqual({
      lastSweepOkAt: NOW.toISOString(),
      intervalMs: 60_000,
      stale: false,
      off: false,
    });
    // Exactly at the 3-interval boundary is not yet stale; past it is.
    const atBoundary = new Date(NOW.getTime() + WORKER_STALE_AFTER_INTERVALS * 60_000);
    expect(registry.snapshot(atBoundary)[WORKER_HEARTBEAT_NAMES.inboundWatcher].stale).toBe(false);
    const pastBoundary = new Date(NOW.getTime() + WORKER_STALE_AFTER_INTERVALS * 60_000 + 1);
    expect(registry.snapshot(pastBoundary)[WORKER_HEARTBEAT_NAMES.inboundWatcher].stale).toBe(true);
  });

  it('markOk for an unregistered name is ignored (register first)', () => {
    const registry = new WorkerHeartbeatRegistry();
    registry.markOk('ghost', NOW);
    expect(registry.snapshot(NOW)).toEqual({});
  });

  it('a switched-off worker is never stale and reports off: true', () => {
    const registry = new WorkerHeartbeatRegistry();
    registry.register(WORKER_HEARTBEAT_NAMES.inboundWatcher, 60_000);
    registry.setOff(WORKER_HEARTBEAT_NAMES.inboundWatcher, true);

    // Never swept, yet a long way past the 3-interval boundary: a dormant
    // worker would read stale, but a switched-off one does not.
    const farPast = new Date(NOW.getTime() + WORKER_STALE_AFTER_INTERVALS * 60_000 + 1);
    expect(registry.snapshot(farPast)[WORKER_HEARTBEAT_NAMES.inboundWatcher]).toEqual({
      lastSweepOkAt: null,
      intervalMs: 60_000,
      stale: false,
      off: true,
    });
  });

  it('setOff(false) returns the worker to normal stale accounting', () => {
    const registry = new WorkerHeartbeatRegistry();
    registry.register(WORKER_HEARTBEAT_NAMES.inboundWatcher, 60_000);
    registry.setOff(WORKER_HEARTBEAT_NAMES.inboundWatcher, true);
    registry.setOff(WORKER_HEARTBEAT_NAMES.inboundWatcher, false);

    // Back on and still never swept: the dormant-stale truth resumes.
    expect(registry.snapshot(NOW)[WORKER_HEARTBEAT_NAMES.inboundWatcher]).toEqual({
      lastSweepOkAt: null,
      intervalMs: 60_000,
      stale: true,
      off: false,
    });
  });

  it('setOff for an unregistered name is ignored (register first)', () => {
    const registry = new WorkerHeartbeatRegistry();
    registry.setOff('ghost', true);
    expect(registry.snapshot(NOW)).toEqual({});
  });
});

function buildController(registry?: WorkerHeartbeatRegistry) {
  const health = {
    check: jest.fn(async (checks: Array<() => unknown>) => {
      for (const check of checks) await check();
      return { status: 'ok', info: {}, error: {}, details: {} };
    }),
  } as unknown as HealthCheckService;
  const memory = {
    checkHeap: jest.fn().mockReturnValue({ status: 'up' }),
    checkRSS: jest.fn().mockReturnValue({ status: 'up' }),
  } as unknown as MemoryHealthIndicator;
  const prismaHealth = {
    isHealthy: jest.fn().mockResolvedValue({ database: { status: 'up' } }),
  } as unknown as PrismaHealthIndicator;
  return new HealthController(
    health,
    memory,
    prismaHealth,
    new ConfigService(),
    registry,
  );
}

describe('HealthController workers block (unit)', () => {
  it('appends the workers block to the success body without touching db/memory keys', async () => {
    const registry = new WorkerHeartbeatRegistry();
    registry.register(WORKER_HEARTBEAT_NAMES.scheduling, 30_000);
    registry.register(WORKER_HEARTBEAT_NAMES.inboundWatcher, 60_000);
    registry.register(WORKER_HEARTBEAT_NAMES.staleApprovalSweep, 3_600_000);
    registry.markOk(WORKER_HEARTBEAT_NAMES.scheduling, new Date());
    const controller = buildController(registry);

    const result: any = await controller.check();

    expect(result.status).toBe('ok'); // existing success shape intact
    expect(Object.keys(result.workers).sort()).toEqual(
      ['inbound-watcher', 'scheduling', 'stale-approval-sweep'].sort(),
    );
    expect(result.workers.scheduling.lastSweepOkAt).not.toBeNull();
    expect(result.workers.scheduling.stale).toBe(false);
    // Dormant workers are listed truthfully: never swept → stale, but only
    // informationally.
    expect(result.workers['stale-approval-sweep']).toEqual({
      lastSweepOkAt: null,
      intervalMs: 3_600_000,
      stale: true,
      off: false,
    });
  });

  it('a stale worker does NOT change the outcome of a successful check', async () => {
    const registry = new WorkerHeartbeatRegistry();
    registry.register(WORKER_HEARTBEAT_NAMES.inboundWatcher, 60_000); // never swept
    const controller = buildController(registry);

    const result: any = await controller.check();

    expect(result.status).toBe('ok');
    expect(result.workers[WORKER_HEARTBEAT_NAMES.inboundWatcher].stale).toBe(true);
  });

  it('a failing terminus check still rejects (the block cannot rescue or worsen the status)', async () => {
    const registry = new WorkerHeartbeatRegistry();
    registry.register(WORKER_HEARTBEAT_NAMES.scheduling, 30_000);
    const controller = buildController(registry);
    (controller as any).prismaHealth.isHealthy = jest
      .fn()
      .mockRejectedValue(new Error('db down (fictional)'));

    await expect(controller.check()).rejects.toThrow('db down (fictional)');
  });

  it('without a registry the block is empty and the body is unchanged', async () => {
    const controller = buildController(undefined);
    const result: any = await controller.check();
    expect(result.status).toBe('ok');
    expect(result.workers).toEqual({});
  });
});
