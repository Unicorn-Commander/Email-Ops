import { randomUUID } from 'crypto';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { CLAIM_TTL_MS, InboundWatcherService } from './inbound-watcher.service';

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

  it('a failed draft mid-batch: the re-run drafts every reply exactly once', async () => {
    const draft = jest
      .fn()
      .mockResolvedValueOnce({ status: 'staged', id: 'r1' })
      .mockResolvedValueOnce({ status: 'failed', reason: 'llm_unavailable' })
      .mockResolvedValue({ status: 'staged', id: 'rN' });
    const svc = watcher(draft);

    expect(await sweep(svc)).toBe(1);
    expect(await cursor()).toBe('2026-08-01T10:00:00Z'); // held at m1
    expect(await sweep(svc)).toBe(2);
    expect(await sweep(svc)).toBe(0);
    // m1 once, m2 twice (failed, then staged), m3 once.
    expect(draftedKeys(draft)).toEqual(['m1', 'm2', 'm2', 'm3']);
    expect(await cursor()).toBe('2026-08-01T10:02:00Z');
    const rows = await prisma.inboundProcessedMessage.findMany({ where: { mailboxId } });
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.processedAt != null)).toBe(true);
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
