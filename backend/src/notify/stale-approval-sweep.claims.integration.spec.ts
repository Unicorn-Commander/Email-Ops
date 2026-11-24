import { randomUUID } from 'crypto';
import { AgentInboxState, Prisma } from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { StaleApprovalSweepService } from './stale-approval-sweep.service';
import { StableNotifierService } from './stable-notifier.service';

/**
 * EO167-F-9 / F-10 on real Postgres: the reminder-slot claim matches a payload
 * with NO notify key, two concurrent claims win once, and a release touches only
 * notify.lastRemindedAt. Calls claimReminder/releaseReminder on this spec's own
 * rows (runSweep would stamp other suites' rows in the shared database).
 */
describe('StaleApprovalSweepService reminder claims (integration)', () => {
  const ws = randomUUID();
  let prisma: PrismaService;
  let svc: StaleApprovalSweepService;
  const now = new Date('2026-11-24T12:00:00.000Z');

  async function item(payload: Prisma.InputJsonValue | typeof Prisma.DbNull) {
    const row = await prisma.agentInboxItem.create({ data: { workspaceId: ws, payload } });
    return { ...row, payload: row.payload } as never as Parameters<StaleApprovalSweepService['claimReminder']>[0];
  }
  const payloadOf = async (id: string) =>
    (await prisma.agentInboxItem.findUniqueOrThrow({ where: { id } })).payload as Record<string, any> | null;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    svc = new StaleApprovalSweepService(prisma, {} as StableNotifierService);
    await prisma.workspace.create({ data: { id: ws, slug: `sas-${ws.slice(0, 8)}`, displayName: 'Sweep' } });
  });

  afterAll(async () => {
    await prisma.agentInboxItem.deleteMany({ where: { workspaceId: ws } });
    await prisma.workspace.deleteMany({ where: { id: ws } });
    await prisma.$disconnect();
  });

  it("why: Prisma's equals JsonNull does NOT match a missing JSON path", async () => {
    const r = await item({ policy: { tier: 'x' } });
    const res = await prisma.agentInboxItem.updateMany({
      where: { id: r.id, payload: { path: ['notify', 'lastRemindedAt'], equals: Prisma.JsonNull } },
      data: { summary: 'touched' },
    });
    expect(res.count).toBe(0);
  });

  it('claims a never-reminded item (no notify key) and keeps the other payload keys', async () => {
    const r = await item({ policy: { tier: 'x' } });
    expect(await svc.claimReminder(r, now)).toBe(true);
    expect(await payloadOf(r.id)).toEqual({ policy: { tier: 'x' }, notify: { lastRemindedAt: now.toISOString() } });
  });

  it('claims an item whose payload column is NULL', async () => {
    const r = await item(Prisma.DbNull);
    expect(await svc.claimReminder(r, now)).toBe(true);
    expect(await payloadOf(r.id)).toEqual({ notify: { lastRemindedAt: now.toISOString() } });
  });

  it('two concurrent claims of the same slot: exactly one wins', async () => {
    const r = await item({ policy: {} });
    const results = await Promise.all([svc.claimReminder(r, now), svc.claimReminder(r, now)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('a stamp changed since the read (another sweep) or a reviewed item is not claimed', async () => {
    const r = await item({ notify: { lastRemindedAt: '2026-11-20T00:00:00.000Z' } });
    await prisma.agentInboxItem.update({
      where: { id: r.id },
      data: { payload: { notify: { lastRemindedAt: '2026-11-24T11:00:00.000Z' } } },
    });
    expect(await svc.claimReminder(r, now)).toBe(false);

    const reviewed = await item({});
    await prisma.agentInboxItem.update({ where: { id: reviewed.id }, data: { state: AgentInboxState.APPROVED } });
    expect(await svc.claimReminder(reviewed, now)).toBe(false);
  });

  it('F-10: a release restores only the previous stamp; a concurrent payload edit survives', async () => {
    const prior = '2026-11-20T00:00:00.000Z';
    const r = await item({ notify: { lastRemindedAt: prior, other: 1 }, policy: { a: 1 } });
    expect(await svc.claimReminder(r, now)).toBe(true);
    // Someone edits another key between the claim and the failed post.
    const mid = (await payloadOf(r.id))!;
    await prisma.agentInboxItem.update({ where: { id: r.id }, data: { payload: { ...mid, policy: { a: 2 } } } });
    await svc.releaseReminder(r, now);
    expect(await payloadOf(r.id)).toEqual({ notify: { lastRemindedAt: prior, other: 1 }, policy: { a: 2 } });

    const fresh = await item({ policy: { b: 1 } });
    expect(await svc.claimReminder(fresh, now)).toBe(true);
    await svc.releaseReminder(fresh, now);
    expect(await payloadOf(fresh.id)).toEqual({ policy: { b: 1 }, notify: {} });
  });
});
