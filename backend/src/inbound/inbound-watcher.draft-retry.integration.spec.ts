import { randomUUID } from 'crypto';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { AgentReplyService } from '../agent-reply/agent-reply.service';
import { InboundMessageRef } from '../stalwart/stalwart.types';
import { InboundWatcherService } from './inbound-watcher.service';

/**
 * EO168-R3-P2-1 on real Postgres, with the real reply runtime and the real
 * composeEmail (only the mail engine, the LLM and the rules engine are stubs):
 * one message whose draft cannot be produced must not stop its mailbox.
 */
describe('inbound watcher: a failing draft never stops the mailbox (integration)', () => {
  const ws = randomUUID();
  const domain = `retry-${ws.slice(0, 8)}.example.com`;
  let prisma: PrismaService;
  let mailboxId: string;
  const savedFlag = process.env.AGENT_REPLY_RUNTIME_ENABLED;

  let batch: InboundMessageRef[] = [];
  const stalwart = new Proxy(
    {
      isConfigured: () => true,
      pollInbound: async (_mb: string, since: string | null) => ({
        cursor: batch[batch.length - 1].receivedAt,
        newMessages: batch.filter((x) => since == null || x.receivedAt > since),
      }),
      getThreadDetail: async () => [],
    } as Record<string, unknown>,
    { get: (t, k: string) => (k in t ? t[k] : async () => null) },
  );
  const msg = (id: string, from: string, at: string): InboundMessageRef => ({
    threadId: `thr-${id}`,
    messageId: id,
    fromAddress: from,
    subject: `About ${id}`,
    receivedAt: at,
  });

  function build(chat: jest.Mock, applyInbound: jest.Mock) {
    const email = new EmailService(prisma, stalwart as never, {} as never, { handles: () => false } as never);
    const agentReply = new AgentReplyService(prisma, stalwart as never, { chat } as never, email);
    jest.spyOn(agentReply as unknown as { sleep: () => Promise<void> }, 'sleep').mockResolvedValue(undefined);
    const watcher = new InboundWatcherService(
      prisma,
      stalwart as never,
      { handles: () => false } as never,
      { classifyInbound: jest.fn().mockResolvedValue({ disposition: 'INBOX' }) } as never,
      { applyInbound } as never,
      agentReply,
    );
    const mb = () => prisma.mailboxAccount.findUniqueOrThrow({ where: { id: mailboxId } });
    const w = watcher as unknown as {
      pollOne: (m: unknown, r?: unknown[]) => Promise<number>;
      retryPendingDrafts: (m: unknown) => Promise<void>;
    };
    const rule = { id: 'rule-1', mailboxId } as never;
    return {
      poll: async () => w.pollOne(await mb(), [rule]),
      retry: async () => w.retryPendingDrafts(await mb()),
    };
  }
  const rows = () =>
    prisma.inboundProcessedMessage.findMany({ where: { mailboxId }, orderBy: { messageKey: 'asc' } });
  const cursor = async () =>
    (await prisma.mailboxAccount.findUniqueOrThrow({ where: { id: mailboxId } })).inboundCursor;
  const drafts = () =>
    prisma.emailMessage.findMany({
      where: { workspaceId: ws, externalSource: 'agent-reply-runtime' },
      select: { externalRef: true },
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.AGENT_REPLY_RUNTIME_ENABLED = 'true';
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({ data: { id: ws, slug: `retry-${ws.slice(0, 8)}`, displayName: 'Retry' } });
    await prisma.mailboxAccount.create({
      data: { workspaceId: ws, emailAddress: `desk@${domain}`, isDefault: true },
    });
    await prisma.suppressedRecipient.create({
      data: { workspaceId: ws, email: 'gone@example.com', reason: 'MANUAL', source: 'test' },
    });
  });

  beforeEach(async () => {
    await prisma.emailMessage.deleteMany({ where: { workspaceId: ws } });
    await prisma.inboundProcessedMessage.deleteMany({ where: { workspaceId: ws } });
    await prisma.mailboxAccount.deleteMany({ where: { workspaceId: ws, ownerKind: 'AGENT' } });
    mailboxId = (
      await prisma.mailboxAccount.create({
        data: {
          workspaceId: ws,
          emailAddress: `agent@${domain}`,
          ownerKind: 'AGENT',
          provider: 'stalwart',
          inboundCursor: '2026-08-01T09:00:00Z',
        },
      })
    ).id;
  });

  afterAll(async () => {
    if (savedFlag === undefined) delete process.env.AGENT_REPLY_RUNTIME_ENABLED;
    else process.env.AGENT_REPLY_RUNTIME_ENABLED = savedFlag;
    try {
      await prisma.workspace.deleteMany({ where: { id: ws } });
    } finally {
      await prisma.$disconnect();
    }
  });

  it("a suppressed sender's message settles as skipped with zero LLM calls; the next message is drafted", async () => {
    batch = [
      msg('sup', 'gone@example.com', '2026-08-01T10:00:00Z'),
      msg('ok', 'person@example.com', '2026-08-01T10:01:00Z'),
    ];
    const chat = jest.fn().mockResolvedValue('Thanks, we will look into it.');
    const applyInbound = jest.fn().mockResolvedValue({ matched: 0, applied: 0 });
    const { poll } = build(chat, applyInbound);

    expect(await poll()).toBe(2);
    expect(chat).toHaveBeenCalledTimes(1); // only for the second message
    expect(await cursor()).toBe('2026-08-01T10:01:00Z');
    const [ok, sup] = await rows();
    expect(sup).toMatchObject({ messageKey: 'id:sup', draftStatus: 'skipped', draftAttempts: 1 });
    expect(sup.processedAt).not.toBeNull();
    expect(ok).toMatchObject({ messageKey: 'id:ok', draftStatus: 'staged' });
    expect((await drafts()).map((d) => d.externalRef)).toEqual([
      `${mailboxId}:thr-ok:2026-08-01T10:01:00Z`,
    ]);
  });

  it('while the LLM is unavailable, rules and triage still run for newer mail; the drafts follow later', async () => {
    batch = [
      msg('a', 'person@example.com', '2026-08-01T10:00:00Z'),
      msg('b', 'other@example.com', '2026-08-01T10:01:00Z'),
    ];
    const chat = jest.fn().mockResolvedValue('ai_unavailable: gateway down');
    const applyInbound = jest.fn().mockResolvedValue({ matched: 1, applied: 1 });
    const { poll, retry } = build(chat, applyInbound);

    expect(await poll()).toBe(2);
    expect(applyInbound).toHaveBeenCalledTimes(2);
    expect(await cursor()).toBe('2026-08-01T10:01:00Z');
    expect((await rows()).map((r) => [r.messageKey, r.draftStatus, r.rulesAppliedAt != null])).toEqual([
      ['id:a', 'pending', true],
      ['id:b', 'pending', true],
    ]);
    expect(await drafts()).toHaveLength(0);

    // The gateway recovers and the backoff runs out: each draft is staged once,
    // and the rules are not applied again.
    chat.mockResolvedValue('Thanks, we will look into it.');
    await prisma.inboundProcessedMessage.updateMany({
      where: { mailboxId },
      data: { draftRetryAt: new Date(Date.now() - 1000) },
    });
    await retry();
    await retry();
    expect(await drafts()).toHaveLength(2);
    expect((await rows()).every((r) => r.draftStatus === 'staged' && r.draftMessage == null)).toBe(true);
    expect(applyInbound).toHaveBeenCalledTimes(2);
    expect(await poll()).toBe(0);
  });
});
