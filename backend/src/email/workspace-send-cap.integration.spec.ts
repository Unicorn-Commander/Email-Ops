/**
 * EO-ABUSE-1b on REAL Postgres: the cap query runs through Prisma (never a
 * mock) so the direction/status filter (F3) and the per-workspace lock (F4)
 * are exercised for real. Fictional example.com data only.
 */
import { randomUUID } from 'crypto';
import { EmailDirection, EmailMessageStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TEST_DATABASE_URL } from '../../test/test-db';
import {
  LOCK_TIMEOUT_MS,
  SEND_EXCEEDS_CAP_CODE,
  WORKSPACE_SEND_CAP_CODE,
  SEND_CAP_LOCK_TIMEOUT_CODE,
  assertWorkspaceSendCap,
  isSendCapLockTimeoutError,
  isWorkspaceSendCapError,
} from './workspace-send-cap';

describe('workspace send cap (real Postgres)', () => {
  let prisma: PrismaService;
  const wsA = `cap-a-${randomUUID()}`;
  const wsB = `cap-b-${randomUUID()}`;
  const priorCap = process.env.EO_WORKSPACE_DAILY_SEND_CAP;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.ADMIN_DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    for (const id of [wsA, wsB]) {
      await prisma.workspace.create({ data: { id, slug: id, displayName: `Cap ${id}` } });
    }
  });

  afterAll(async () => {
    if (priorCap === undefined) delete process.env.EO_WORKSPACE_DAILY_SEND_CAP;
    else process.env.EO_WORKSPACE_DAILY_SEND_CAP = priorCap;
    await prisma.emailMessage.deleteMany({ where: { workspaceId: { in: [wsA, wsB] } } });
    await prisma.workspace.deleteMany({ where: { id: { in: [wsA, wsB] } } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '5';
    await prisma.emailMessage.deleteMany({ where: { workspaceId: { in: [wsA, wsB] } } });
  });

  const seed = (
    workspaceId: string,
    data: Partial<{
      direction: EmailDirection;
      status: EmailMessageStatus;
      sentAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
    }> = {},
  ) =>
    prisma.emailMessage.create({
      data: { workspaceId, toAddress: `${randomUUID()}@example.com`, ...data },
    });

  const check = (workspaceId: string, incoming: number) =>
    prisma.withWorkspace(workspaceId, null, (tx) =>
      assertWorkspaceSendCap(tx, workspaceId, incoming),
    );

  it('F3: approved agent-inbox sends (direction DRAFT, QUEUED/SENT) count toward the cap', async () => {
    await seed(wsA, { direction: 'DRAFT', status: 'QUEUED' });
    // Approved long after it was staged (old createdAt, fresh updatedAt): still in flight, counted.
    await seed(wsA, {
      direction: 'DRAFT',
      status: 'QUEUED',
      createdAt: new Date(Date.now() - 3 * 24 * 3600 * 1000),
    });
    await seed(wsA, { direction: 'DRAFT', status: 'SENT', sentAt: new Date() });
    await seed(wsA, { direction: 'SENT', status: 'SENT', sentAt: new Date() });
    // A pending draft has not left and does not count.
    await seed(wsA, { direction: 'DRAFT', status: 'PENDING_APPROVAL' });
    await seed(wsA, { direction: 'DRAFT', status: 'DRAFT' });
    // Outside the window, and another workspace: not counted.
    await seed(wsA, {
      direction: 'SENT',
      status: 'SENT',
      sentAt: new Date(Date.now() - 25 * 3600 * 1000),
    });
    await seed(wsB, { direction: 'SENT', status: 'SENT', sentAt: new Date() });
    await expect(check(wsA, 1)).resolves.toBeUndefined(); // 4 used + 1 = 5
    await expect(check(wsA, 2)).rejects.toMatchObject({
      response: { code: WORKSPACE_SEND_CAP_CODE },
      status: 429,
    });
  });

  it('N3: a row stuck in flight past the window stops counting', async () => {
    const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    await seed(wsA, { direction: 'SENT', status: 'QUEUED', createdAt: old, updatedAt: old });
    await seed(wsA, {
      direction: 'DRAFT',
      status: 'UNKNOWN_OUTCOME',
      createdAt: old,
      updatedAt: old,
    });
    await seed(wsA, { direction: 'SENT', status: 'QUEUED' }); // fresh in-flight counts
    await expect(check(wsA, 4)).resolves.toBeUndefined(); // 1 used + 4 = 5
    await expect(check(wsA, 5)).rejects.toMatchObject({ status: 429 });
  });

  it('N2: a single send larger than the whole cap fails visibly, not as a deferrable 429', async () => {
    const err: any = await check(wsA, 6).catch((e: unknown) => e);
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse().code).toBe(SEND_EXCEEDS_CAP_CODE);
    expect(isWorkspaceSendCapError(err)).toBe(false);
    await expect(check(wsA, 5)).resolves.toBeUndefined();
  });

  it('F4: concurrent checked inserts never exceed the cap (per-workspace lock)', async () => {
    const attempt = () =>
      prisma
        .withWorkspace(wsA, null, async (tx) => {
          await assertWorkspaceSendCap(tx, wsA, 1);
          await tx.emailMessage.create({
            data: { workspaceId: wsA, toAddress: `${randomUUID()}@example.com`, status: 'QUEUED' },
          });
          return true;
        })
        .catch(() => false);
    const results = await Promise.all(Array.from({ length: 40 }, attempt));
    expect(results.filter(Boolean)).toHaveLength(5);
    expect(await prisma.emailMessage.count({ where: { workspaceId: wsA } })).toBe(5);
  });

  it('R3-3: a stuck lock holder makes the check fail fast with its own lock-timeout code', async () => {
    const lockKey = `eo-send-cap:${wsA}`;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const lockedP = new Promise<void>((r) => (locked = r));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
        locked();
        await held;
      },
      { timeout: 30000 },
    );
    await lockedP;
    const started = Date.now();
    try {
      await check(wsA, 1).then(
        () => {
          throw new Error('expected a lock-timeout 429');
        },
        (err) => {
          // F3F4: its own code, so a scheduler retries without a deferral bump.
          expect(isSendCapLockTimeoutError(err)).toBe(true);
          expect(isWorkspaceSendCapError(err)).toBe(false);
          expect((err as { getResponse(): { code: string } }).getResponse().code).toBe(
            SEND_CAP_LOCK_TIMEOUT_CODE,
          );
        },
      );
      expect(Date.now() - started).toBeLessThan(LOCK_TIMEOUT_MS + 3000);
    } finally {
      release();
      await holder;
    }
    // After release the same workspace checks normally.
    await expect(check(wsA, 1)).resolves.toBeUndefined();
  }, 20000);

  it('F3F4: lock_timeout is reset to 0 once the lock is held', async () => {
    const shown = await prisma.withWorkspace(wsA, null, async (tx) => {
      await assertWorkspaceSendCap(tx, wsA, 1);
      return tx.$queryRaw<{ lock_timeout: string }[]>`SHOW lock_timeout`;
    });
    expect(shown[0].lock_timeout).toBe('0');
  });

  it('NEW5: lock_timeout is restored to the caller value, not forced to 0', async () => {
    const shown = await prisma.withWorkspace(wsA, null, async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '7s'");
      await assertWorkspaceSendCap(tx, wsA, 1);
      return tx.$queryRaw<{ lock_timeout: string }[]>`SHOW lock_timeout`;
    });
    expect(shown[0].lock_timeout).toBe('7s');
  });

  it('F4: a saturated workspace does not block another workspace', async () => {
    for (let i = 0; i < 5; i++) await seed(wsA, { status: 'QUEUED' });
    await expect(check(wsA, 1)).rejects.toMatchObject({ status: 429 });
    await expect(check(wsB, 1)).resolves.toBeUndefined();
  });
});
