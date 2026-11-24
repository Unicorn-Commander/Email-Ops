import { randomUUID } from 'crypto';
import { ConflictException } from '@nestjs/common';
import { WorkspaceRole } from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { AgentsService } from '../agents/agents.service';
import { MailEngineAdminPort } from '../mail-engine-admin/mail-engine-admin.port';
import { DeviceConfigService } from '../mailbox-accounts/device-config.service';
import { MailboxAccountsService } from '../mailbox-accounts/mailbox-accounts.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * EO167-F-2 / F-3: the per-workspace agent and mailbox caps on real Postgres.
 * Concurrent creates never exceed the cap, and the mail-engine mint runs after
 * the create has COMMITTED (never inside the cap transaction).
 */
describe('workspace create caps (integration)', () => {
  const ws = randomUUID();
  const domain = `caps-${ws.slice(0, 8)}.example.com`;
  let prisma: PrismaService;
  let observer: PrismaService;

  const allowAll = (caps: { maxAgentsPerWorkspace?: number; maxMailboxesPerWorkspace?: number }) => ({
    authorize: jest.fn().mockResolvedValue('allow'),
    getEffectivePolicy: jest.fn().mockResolvedValue({
      maxAgentsPerWorkspace: caps.maxAgentsPerWorkspace ?? null,
      maxMailboxesPerWorkspace: caps.maxMailboxesPerWorkspace ?? null,
    }),
  });

  function dormantEngine(): MailEngineAdminPort {
    return { isConfigured: () => false } as unknown as MailEngineAdminPort;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    observer = new PrismaService();
    await Promise.all([prisma.$connect(), observer.$connect()]);
    await prisma.workspace.create({ data: { id: ws, slug: `caps-${ws.slice(0, 8)}`, displayName: 'Caps' } });
    await prisma.mailDomain.create({ data: { workspaceId: ws, domain, verified: true } });
  });

  afterAll(async () => {
    await prisma.agentActionEvent.deleteMany({ where: { workspaceId: ws } });
    await prisma.agent.deleteMany({ where: { workspaceId: ws } });
    await prisma.mailboxAccount.deleteMany({ where: { workspaceId: ws } });
    await prisma.mailDomain.deleteMany({ where: { workspaceId: ws } });
    await prisma.workspace.deleteMany({ where: { id: ws } });
    await Promise.all([prisma.$disconnect(), observer.$disconnect()]);
  });

  it('eight concurrent agent creates against a cap of 3 create exactly 3', async () => {
    const svc = new AgentsService(prisma);
    (svc as unknown as { policy: unknown }).policy = allowAll({ maxAgentsPerWorkspace: 3 });
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        svc.authorizeAndCreateAgent(ws, null, WorkspaceRole.ADMIN, {
          key: `cap-agent-${i}`,
          displayName: `Cap agent ${i}`,
        }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(5);
    for (const r of rejected) expect(r.reason).toBeInstanceOf(ConflictException);
    expect(await prisma.agent.count({ where: { workspaceId: ws } })).toBe(3);
  });

  it('eight concurrent mailbox creates against a cap of 3 create exactly 3', async () => {
    const svc = new MailboxAccountsService(prisma, dormantEngine(), {} as DeviceConfigService);
    (svc as unknown as { policy: unknown }).policy = allowAll({ maxMailboxesPerWorkspace: 3 });
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        svc.authorizeAndCreateMailbox(ws, null, WorkspaceRole.ADMIN, 'agentMailbox.create', {
          emailAddress: `cap-${i}@${domain}`,
        }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    for (const r of rejected) expect(r.reason).toBeInstanceOf(ConflictException);
    expect(await prisma.mailboxAccount.count({ where: { workspaceId: ws } })).toBe(3);
  });

  it('the engine mint sees the committed row and runs outside the cap transaction', async () => {
    await prisma.mailboxAccount.deleteMany({ where: { workspaceId: ws } });
    const address = `mint-${ws.slice(0, 8)}@${domain}`;
    let visibleDuringMint: number | null = null;
    const engine = {
      isConfigured: () => true,
      ensureAccount: jest.fn(async () => {
        // Another connection: sees the row only if the create already committed.
        visibleDuringMint = await observer.mailboxAccount.count({
          where: { workspaceId: ws, emailAddress: address },
        });
        return { provisioned: true, reason: null };
      }),
    } as unknown as MailEngineAdminPort;
    const svc = new MailboxAccountsService(prisma, engine, {} as DeviceConfigService);
    (svc as unknown as { policy: unknown }).policy = allowAll({ maxMailboxesPerWorkspace: 5 });

    const out = await svc.authorizeAndCreateMailbox(ws, null, WorkspaceRole.ADMIN, 'agentMailbox.create', {
      emailAddress: address,
    });

    expect(out.status).toBe('created');
    expect(visibleDuringMint).toBe(1);
    const row = await prisma.mailboxAccount.findFirstOrThrow({ where: { workspaceId: ws, emailAddress: address } });
    expect(row.provisionState).toBe('PROVISIONED');
  });
});
