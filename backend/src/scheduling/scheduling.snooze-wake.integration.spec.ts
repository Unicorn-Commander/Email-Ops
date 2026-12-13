import { randomUUID } from 'crypto';
import { SnoozedThreadState } from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { SchedulingService } from './scheduling.service';

/**
 * EO167-F-11 + EO168-R2-P2-2 on real Postgres: the snooze wake claim
 * (ACTIVE to SURFACED + surfacingAt) is released when the thread did not move,
 * and a SURFACED row whose move was never confirmed (crash between the claim
 * and the move) is re-claimed after the TTL and moved. Only the mail engine is
 * a stub.
 */
describe('SchedulingService snooze wake claims (integration)', () => {
  const ws = randomUUID();
  let prisma: PrismaService;
  let mailboxId: string;
  const address = `snz-${ws.slice(0, 8)}@example.com`;
  const NOW = new Date('2026-07-18T10:00:00.000Z');

  function service(move: jest.Mock) {
    const stalwart = { isConfigured: () => true, moveThreadToFolder: move };
    return new SchedulingService(prisma, stalwart as never, {} as never, {} as never);
  }
  const movedThreads = (move: jest.Mock) =>
    move.mock.calls.filter((c) => c[0] === address).map((c) => c[1]);
  const row = (id: string) => prisma.snoozedThread.findUniqueOrThrow({ where: { id } });
  const snooze = (threadId: string, extra: Record<string, unknown> = {}) =>
    prisma.snoozedThread.create({
      data: {
        workspaceId: ws,
        mailboxId,
        threadId,
        snoozeUntil: new Date('2026-07-18T09:00:00.000Z'),
        ...extra,
      },
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({ data: { id: ws, slug: `snz-${ws.slice(0, 8)}`, displayName: 'Snooze' } });
    mailboxId = (
      await prisma.mailboxAccount.create({
        data: { workspaceId: ws, emailAddress: address, ownerKind: 'HUMAN', provider: 'stalwart' },
      })
    ).id;
  });

  beforeEach(async () => {
    await prisma.snoozedThread.deleteMany({ where: { workspaceId: ws } });
  });

  afterAll(async () => {
    try {
      await prisma.snoozedThread.deleteMany({ where: { workspaceId: ws } });
      await prisma.mailboxAccount.deleteMany({ where: { workspaceId: ws } });
      await prisma.workspace.deleteMany({ where: { id: ws } });
    } finally {
      await prisma.$disconnect();
    }
  });

  it.each([
    ['the engine refuses the move', jest.fn().mockResolvedValue(false)],
    ['the move throws', jest.fn().mockRejectedValue(new Error('engine down'))],
  ])('F-11: %s, so the SURFACED claim goes back to ACTIVE', async (_label, move) => {
    const s = await snooze('thr-fail');
    await service(move).surfaceDueSnoozes(NOW, 1000);
    expect(movedThreads(move)).toEqual(['thr-fail']);
    expect(await row(s.id)).toMatchObject({ state: SnoozedThreadState.ACTIVE, surfacingAt: null });
  });

  it('a confirmed move leaves SURFACED with surfacingAt cleared', async () => {
    const s = await snooze('thr-ok');
    const move = jest.fn().mockResolvedValue(true);
    await service(move).surfaceDueSnoozes(NOW, 1000);
    expect(movedThreads(move)).toEqual(['thr-ok']);
    expect(await row(s.id)).toMatchObject({ state: SnoozedThreadState.SURFACED, surfacingAt: null });
  });

  it('P2-2: a SURFACED row whose move was never confirmed is re-claimed after the TTL and moved', async () => {
    // A crash right after the claim: SURFACED, surfacingAt 10 min old, the
    // thread still sits in the Snoozed folder.
    const lost = await snooze('thr-lost', {
      state: SnoozedThreadState.SURFACED,
      surfacingAt: new Date(Date.now() - 10 * 60_000),
    });
    // A claim inside the TTL belongs to a live sweep: left alone.
    const live = await snooze('thr-live', { state: SnoozedThreadState.SURFACED, surfacingAt: new Date() });
    // An old confirmed wake (surfacingAt NULL, as every pre-migration row).
    const done = await snooze('thr-done', { state: SnoozedThreadState.SURFACED });

    const move = jest.fn().mockResolvedValue(true);
    await service(move).surfaceDueSnoozes(new Date(), 1000);

    expect(movedThreads(move)).toEqual(['thr-lost']);
    expect(await row(lost.id)).toMatchObject({ state: SnoozedThreadState.SURFACED, surfacingAt: null });
    expect((await row(live.id)).surfacingAt).not.toBeNull();
    expect(await row(done.id)).toMatchObject({ state: SnoozedThreadState.SURFACED, surfacingAt: null });

    // Re-running moves nothing more.
    await service(move).surfaceDueSnoozes(new Date(), 1000);
    expect(movedThreads(move)).toEqual(['thr-lost']);
  });

  it('P2-2: an unsnooze claim stranded CANCELLED with its marker is re-claimed after the TTL and moved', async () => {
    // A process death right after the ACTIVE → CANCELLED unsnooze claim: the
    // marker is 10 min old and the thread still sits in the Snoozed folder —
    // no in-process release can undo that, the sweep must.
    const lost = await snooze('thr-crash', {
      state: SnoozedThreadState.CANCELLED,
      surfacingAt: new Date(Date.now() - 10 * 60_000),
    });
    // A claim inside the TTL belongs to a live unsnooze: left alone.
    const live = await snooze('thr-live-c', {
      state: SnoozedThreadState.CANCELLED,
      surfacingAt: new Date(),
    });
    // A legitimate terminal cancel (marker cleared by the confirm write).
    const done = await snooze('thr-done-c', { state: SnoozedThreadState.CANCELLED });

    const move = jest.fn().mockResolvedValue(true);
    await service(move).surfaceDueSnoozes(new Date(), 1000);

    expect(movedThreads(move)).toEqual(['thr-crash']);
    expect(await row(lost.id)).toMatchObject({ state: SnoozedThreadState.SURFACED, surfacingAt: null });
    expect(await row(live.id)).toMatchObject({
      state: SnoozedThreadState.CANCELLED,
      surfacingAt: expect.any(Date),
    });
    expect(await row(done.id)).toMatchObject({ state: SnoozedThreadState.CANCELLED, surfacingAt: null });

    // Re-running moves nothing more.
    await service(move).surfaceDueSnoozes(new Date(), 1000);
    expect(movedThreads(move)).toEqual(['thr-crash']);
  });

  it('two concurrent sweeps move a due thread once', async () => {
    await snooze('thr-race');
    const move = jest.fn(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return true;
    });
    await Promise.all([service(move).surfaceDueSnoozes(NOW, 1000), service(move).surfaceDueSnoozes(NOW, 1000)]);
    expect(movedThreads(move)).toEqual(['thr-race']);
  });
});
