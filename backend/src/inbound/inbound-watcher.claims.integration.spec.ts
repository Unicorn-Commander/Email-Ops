import { randomUUID } from 'crypto';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { CLAIM_TTL_MS, InboundWatcherService, MAX_ATTEMPTS } from './inbound-watcher.service';

/**
 * EO167-F-4/F-5/F-7 + EO-SW-1 on real Postgres: the per-message claim table
 * (inbound_processed_messages), its UNIQUE key, the stale-claim takeover and
 * the cursor. The mail engine, triage, rules and the reply runtime are stubs.
 */
describe('InboundWatcherService claims (integration)', () => {
  const ws = randomUUID();
  let prisma: PrismaService;
  let mailboxId: string;

  const msg = (id: string, at: string) => ({
    threadId: `t-${id}`,
    messageId: id,
    fromAddress: 'person@example.com',
    subject: id,
    receivedAt: at,
  });
  const BATCH = [
    msg('m1', '2026-08-01T10:00:00Z'),
    msg('m2', '2026-08-01T10:01:00Z'),
    msg('m3', '2026-08-01T10:02:00Z'),
  ];

  function watcher(draft: jest.Mock, poll = BATCH) {
    const svc = new InboundWatcherService(
      prisma,
      {
        pollInbound: jest.fn(async (_mb: string, since: string | null) => ({
          cursor: poll[poll.length - 1].receivedAt,
          newMessages: poll.filter((x) => since == null || x.receivedAt > since),
        })),
      } as never,
      { handles: () => false } as never,
      { classifyInbound: jest.fn().mockResolvedValue({ disposition: 'INBOX' }) } as never,
      { applyInbound: jest.fn() } as never,
      { draftReplyOutcome: draft } as never,
    );
    return svc;
  }

  const cursor = async () =>
    (await prisma.mailboxAccount.findUniqueOrThrow({ where: { id: mailboxId } })).inboundCursor;
  const draftedKeys = (draft: jest.Mock) => draft.mock.calls.map((c) => c[2].messageId);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({ data: { id: ws, slug: `inb-${ws.slice(0, 8)}`, displayName: 'Inbound' } });
  });

  beforeEach(async () => {
    await prisma.inboundProcessedMessage.deleteMany({ where: { workspaceId: ws } });
    await prisma.mailboxAccount.deleteMany({ where: { workspaceId: ws } });
    const mb = await prisma.mailboxAccount.create({
      data: {
        workspaceId: ws,
        emailAddress: `agent-${ws.slice(0, 8)}@example.com`,
        ownerKind: 'AGENT',
        provider: 'stalwart',
        inboundCursor: '2026-08-01T09:00:00Z',
      },
    });
    mailboxId = mb.id;
  });

  afterAll(async () => {
    await prisma.inboundProcessedMessage.deleteMany({ where: { workspaceId: ws } });
    await prisma.mailboxAccount.deleteMany({ where: { workspaceId: ws } });
    await prisma.workspace.deleteMany({ where: { id: ws } });
    await prisma.$disconnect();
  });

  // runSweep enumerates every active stalwart mailbox in the shared DB; drive
  // only this spec's mailbox.
  const sweep = async (svc: InboundWatcherService) => {
    const mb = await prisma.mailboxAccount.findUniqueOrThrow({ where: { id: mailboxId } });
    return (svc as unknown as { pollOne: (m: unknown) => Promise<number> }).pollOne(mb);
  };
  /** The parked-draft half of a sweep (runSweep runs it after pollOne). */
  const retryDrafts = async (svc: InboundWatcherService) => {
    const mb = await prisma.mailboxAccount.findUniqueOrThrow({ where: { id: mailboxId } });
    await (svc as unknown as { retryPendingDrafts: (m: unknown) => Promise<void> }).retryPendingDrafts(mb);
  };
  /** Let every parked draft's backoff run out. */
  const backoffElapses = () =>
    prisma.inboundProcessedMessage.updateMany({
      where: { mailboxId, draftStatus: 'pending' },
      data: { draftRetryAt: new Date(Date.now() - 1000) },
    });

  it('a failed draft mid-batch is parked: the batch finishes and the retry drafts it once', async () => {
    const draft = jest
      .fn()
      .mockResolvedValueOnce({ status: 'staged', id: 'r1' })
      .mockResolvedValueOnce({ status: 'failed', reason: 'llm_unavailable' })
      .mockResolvedValue({ status: 'staged', id: 'rN' });
    const svc = watcher(draft);

    expect(await sweep(svc)).toBe(3);
    expect(await cursor()).toBe('2026-08-01T10:02:00Z'); // passes the failed draft
    await retryDrafts(svc); // inside the backoff: nothing
    expect(draftedKeys(draft)).toEqual(['m1', 'm2', 'm3']);
    await backoffElapses();
    await retryDrafts(svc);
    await backoffElapses();
    await retryDrafts(svc);
    expect(await sweep(svc)).toBe(0);
    // m1 once, m2 twice (failed, then staged), m3 once.
    expect(draftedKeys(draft)).toEqual(['m1', 'm2', 'm3', 'm2']);
    const rows = await prisma.inboundProcessedMessage.findMany({ where: { mailboxId } });
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.processedAt != null && r.draftStatus === 'staged')).toBe(true);
    expect(rows.every((r) => r.draftMessage == null)).toBe(true);
  });

  it('R3-P2-1: a draft that always throws is given up after MAX_ATTEMPTS; the cursor passed it', async () => {
    const draft = jest.fn().mockRejectedValue(new Error('compose exploded'));
    const svc = watcher(draft, [BATCH[0], BATCH[1]]);

    expect(await sweep(svc)).toBe(2);
    expect(await cursor()).toBe('2026-08-01T10:01:00Z');
    for (let i = 1; i < MAX_ATTEMPTS + 2; i++) {
      await backoffElapses();
      await retryDrafts(svc);
    }
    expect(draftedKeys(draft).filter((k) => k === 'm1')).toHaveLength(MAX_ATTEMPTS);
    expect(draftedKeys(draft).filter((k) => k === 'm2')).toHaveLength(MAX_ATTEMPTS);
    const rows = await prisma.inboundProcessedMessage.findMany({ where: { mailboxId } });
    expect(rows.map((r) => [r.draftStatus, r.draftAttempts, r.draftRetryAt])).toEqual([
      ['failed', MAX_ATTEMPTS, null],
      ['failed', MAX_ATTEMPTS, null],
    ]);
  });

  it('R3-P2-1: two sweeps retrying the same parked draft run it once (lease)', async () => {
    const draft = jest
      .fn()
      .mockResolvedValueOnce({ status: 'failed', reason: 'llm_unavailable' })
      .mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 20));
        return { status: 'staged', id: 'r' };
      });
    const a = watcher(draft, [BATCH[0]]);
    const b = watcher(draft, [BATCH[0]]);
    expect(await sweep(a)).toBe(1);
    await backoffElapses();
    await Promise.all([retryDrafts(a), retryDrafts(b)]);
    expect(draftedKeys(draft)).toEqual(['m1', 'm1']);
  });

  it('R3-P2-1: a message whose claims used MAX_ATTEMPTS is finished as failed and passed', async () => {
    const stale = new Date(Date.now() - CLAIM_TTL_MS - 60_000);
    await prisma.inboundProcessedMessage.create({
      data: { workspaceId: ws, mailboxId, messageKey: 'id:m1', claimedAt: stale, attempts: MAX_ATTEMPTS },
    });
    const draft = jest.fn().mockResolvedValue({ status: 'staged', id: 'r' });
    expect(await sweep(watcher(draft))).toBe(2);
    expect(draftedKeys(draft)).toEqual(['m2', 'm3']);
    expect(await cursor()).toBe('2026-08-01T10:02:00Z');
    const m1 = await prisma.inboundProcessedMessage.findFirstOrThrow({ where: { mailboxId, messageKey: 'id:m1' } });
    expect(m1.failedAt).not.toBeNull();
    expect(m1.processedAt).not.toBeNull();
  });

  it('R3-P2-1: a rules apply that keeps throwing stops the mailbox at most MAX_ATTEMPTS sweeps', async () => {
    const draft = jest.fn().mockResolvedValue({ status: 'staged', id: 'r' });
    const svc = watcher(draft, [BATCH[0], BATCH[1]]);
    const applyInbound = jest.fn().mockRejectedValue(new Error('rules engine down'));
    (svc as unknown as { rules: { applyInbound: jest.Mock } }).rules.applyInbound = applyInbound;
    const rule = { id: 'r1', mailboxId } as never;
    const pollOne = (svc as unknown as { pollOne: (m: unknown, r: unknown[]) => Promise<number> }).pollOne.bind(svc);
    const mb = async () => prisma.mailboxAccount.findUniqueOrThrow({ where: { id: mailboxId } });
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      // EO-168-G-1: a failed rules apply PARKS the claim for the attempt's
      // backoff instead of expiring it; age it out so this sweep takes it
      // over. The counted attempts still bound the retries at MAX_ATTEMPTS.
      await prisma.inboundProcessedMessage.updateMany({
        where: { mailboxId },
        data: { claimedAt: new Date(Date.now() - CLAIM_TTL_MS - 1000) },
      });
      expect(await pollOne(await mb(), [rule])).toBe(0);
    }
    expect(await cursor()).toBe('2026-08-01T09:00:00Z');
    applyInbound.mockResolvedValue({ matched: 0, applied: 0 });
    // Age the last parked claim out so the give-up check is reached.
    await prisma.inboundProcessedMessage.updateMany({
      where: { mailboxId },
      data: { claimedAt: new Date(Date.now() - CLAIM_TTL_MS - 1000) },
    });
    expect(await pollOne(await mb(), [rule])).toBe(1); // m1 given up, m2 processed
    expect(await cursor()).toBe('2026-08-01T10:01:00Z');
    expect(draftedKeys(draft)).toEqual(['m2']);
  });

  it('F-5: a crashed sweep (claim written, never finished) is taken over after the TTL', async () => {
    const stale = new Date(Date.now() - CLAIM_TTL_MS - 60_000);
    await prisma.inboundProcessedMessage.create({
      data: { workspaceId: ws, mailboxId, messageKey: 'id:m1', claimedAt: stale },
    });
    const draft = jest.fn().mockResolvedValue({ status: 'staged', id: 'r' });
    expect(await sweep(watcher(draft))).toBe(3);
    expect(draftedKeys(draft)).toEqual(['m1', 'm2', 'm3']);
  });

  it('a LIVE claim of another sweep holds the cursor before it and is not skipped', async () => {
    await prisma.inboundProcessedMessage.create({
      data: { workspaceId: ws, mailboxId, messageKey: 'id:m2', claimedAt: new Date() },
    });
    const draft = jest.fn().mockResolvedValue({ status: 'staged', id: 'r' });
    expect(await sweep(watcher(draft))).toBe(1);
    expect(draftedKeys(draft)).toEqual(['m1']);
    expect(await cursor()).toBe('2026-08-01T10:00:00Z');
  });

  it('two concurrent sweeps of the same batch draft each reply once', async () => {
    const draft = jest.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { status: 'staged', id: 'r' };
    });
    const a = watcher(draft);
    const b = watcher(draft);
    await Promise.all([sweep(a), sweep(b)]);
    await Promise.all([sweep(a), sweep(b)]);
    await sweep(a);
    expect(draftedKeys(draft).sort()).toEqual(['m1', 'm2', 'm3']);
  });

  it('P2-3: the rules stamp fails once after the rules ran; the retry does not re-apply them', async () => {
    const draft = jest.fn().mockResolvedValue({ status: 'staged', id: 'r' });
    const svc = watcher(draft, [BATCH[0]]);
    const applyInbound = jest.fn().mockResolvedValue({ matched: 1, applied: 1 });
    (svc as unknown as { rules: { applyInbound: jest.Mock } }).rules.applyInbound = applyInbound;
    const target = svc as unknown as { markMessage: (...a: unknown[]) => Promise<void> };
    const realMark = target.markMessage;
    let failed = false;
    jest.spyOn(target, 'markMessage').mockImplementation(async (...a: unknown[]) => {
      if (a[2] === 'rulesAppliedAt' && !failed) {
        failed = true;
        throw new Error('connection reset');
      }
      return realMark.apply(svc, a);
    });
    const rule = { id: 'r1', mailboxId } as never;
    const mb = async () => prisma.mailboxAccount.findUniqueOrThrow({ where: { id: mailboxId } });
    const pollOne = (svc as unknown as { pollOne: (m: unknown, r: unknown[]) => Promise<number> }).pollOne.bind(svc);

    expect(await pollOne(await mb(), [rule])).toBe(0); // stamp failed: held, released
    expect(await cursor()).toBe('2026-08-01T09:00:00Z');
    // EO-168-G-1: the release PARKS the claim for the rules-apply backoff
    // (1 min at attempt 1) instead of expiring it, so the next sweep leaves it
    // alone. Age it out to reach the retry.
    await prisma.inboundProcessedMessage.updateMany({
      where: { mailboxId },
      data: { claimedAt: new Date(Date.now() - CLAIM_TTL_MS - 1000) },
    });
    expect(await pollOne(await mb(), [rule])).toBe(1);
    expect(applyInbound).toHaveBeenCalledTimes(1);
    expect(draftedKeys(draft)).toEqual(['m1']);
    const row = await prisma.inboundProcessedMessage.findFirstOrThrow({ where: { mailboxId } });
    expect(row.rulesAppliedAt).not.toBeNull();
    expect(row.processedAt).not.toBeNull();
    // A later sweep sees it done and runs nothing.
    expect(await pollOne(await mb(), [rule])).toBe(0);
    expect(applyInbound).toHaveBeenCalledTimes(1);
  });
});
