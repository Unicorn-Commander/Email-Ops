import { randomUUID } from 'crypto';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { AgentReplyService } from '../agent-reply/agent-reply.service';
import { InboundWatcherService } from './inbound-watcher.service';

/**
 * EO168-R2-P2-4 (F-8 with F-4..F-7) on real Postgres: the watcher, the reply
 * runtime and composeEmail are all real; only the mail engine and the LLM are
 * stubs. A sweep whose reply was staged but whose finish stamp was lost (a
 * crash after the compose) is retried by a later sweep; the retry finds the
 * staged reply through composeEmail's unique (workspace, source, external_ref)
 * row and spends no second LLM turn and stages no second draft.
 */
describe('inbound watcher + agent-reply idempotency (integration)', () => {
  const ws = randomUUID();
  const domain = `idem-${ws.slice(0, 8)}.example.com`;
  const agentAddress = `agent@${domain}`;
  let prisma: PrismaService;
  let mailboxId: string;
  const savedFlag = process.env.AGENT_REPLY_RUNTIME_ENABLED;

  /** Every StalwartPort method degrades clean; the poll returns one message. */
  const stalwart = new Proxy(
    {
      isConfigured: () => true,
      pollInbound: async () => ({
        cursor: '2026-08-01T10:00:00Z',
        newMessages: [
          {
            threadId: 'thr-idem',
            messageId: 'm-idem',
            fromAddress: 'person@example.com',
            subject: 'Question',
            receivedAt: '2026-08-01T10:00:00Z',
          },
        ],
      }),
      getThreadDetail: async () => [],
    } as Record<string, unknown>,
    { get: (t, k: string) => (k in t ? t[k] : async () => null) },
  );
  const chat = jest.fn().mockResolvedValue('Thanks, we will look into it.');

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.AGENT_REPLY_RUNTIME_ENABLED = 'true';
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({ data: { id: ws, slug: `idem-${ws.slice(0, 8)}`, displayName: 'Idem' } });
    await prisma.mailboxAccount.create({
      data: { workspaceId: ws, emailAddress: `desk@${domain}`, isDefault: true },
    });
    mailboxId = (
      await prisma.mailboxAccount.create({
        data: {
          workspaceId: ws,
          emailAddress: agentAddress,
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

  it('a lost finish stamp after the compose: the retry stages nothing new and calls the LLM once', async () => {
    const email = new EmailService(prisma, stalwart as never, {} as never, { handles: () => false } as never);
    const agentReply = new AgentReplyService(prisma, stalwart as never, { chat } as never, email);
    const watcher = new InboundWatcherService(
      prisma,
      stalwart as never,
      { handles: () => false } as never,
      { classifyInbound: jest.fn().mockResolvedValue({ disposition: 'INBOX' }) } as never,
      { applyInbound: jest.fn() } as never,
      agentReply,
    );
    const pollOne = async () => {
      const mb = await prisma.mailboxAccount.findUniqueOrThrow({ where: { id: mailboxId } });
      return (watcher as unknown as { pollOne: (m: unknown) => Promise<number> }).pollOne(mb);
    };
    // The crash: the processedAt stamp is lost once, after the reply staged.
    const realMark = (watcher as unknown as { finishMessage: (...a: unknown[]) => Promise<void> }).finishMessage;
    jest
      .spyOn(watcher as unknown as { finishMessage: () => Promise<void> }, 'finishMessage')
      .mockImplementationOnce(async () => {
        throw new Error('connection reset');
      })
      .mockImplementation(function (this: unknown, ...a: unknown[]) {
        return realMark.apply(watcher, a);
      });
    const drafts = () =>
      prisma.emailMessage.findMany({
        where: { workspaceId: ws, externalSource: 'agent-reply-runtime' },
        select: { id: true, externalRef: true },
      });

    expect(await pollOne()).toBe(0);
    const first = await drafts();
    expect(first).toHaveLength(1);
    expect(chat).toHaveBeenCalledTimes(1);
    const row = await prisma.inboundProcessedMessage.findFirstOrThrow({ where: { mailboxId } });
    expect(row.processedAt).toBeNull();

    // The claim TTL runs out (the crashed sweep never comes back).
    await prisma.inboundProcessedMessage.update({ where: { id: row.id }, data: { claimedAt: new Date(0) } });

    expect(await pollOne()).toBe(1);
    expect(await drafts()).toEqual(first);
    expect(chat).toHaveBeenCalledTimes(1);
    const done = await prisma.inboundProcessedMessage.findFirstOrThrow({ where: { mailboxId } });
    expect(done.processedAt).not.toBeNull();
    expect((await prisma.mailboxAccount.findUniqueOrThrow({ where: { id: mailboxId } })).inboundCursor).toBe(
      '2026-08-01T10:00:00Z',
    );
  });
});
