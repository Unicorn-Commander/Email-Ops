import { randomUUID } from 'crypto';
import {
  AgentActionKind,
  AgentInboxState,
  MailboxOwnerKind,
  MailboxScope,
  MembershipStatus,
  WorkspaceRole,
} from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { AgentControlsService } from './agent-controls.service';

/**
 * Kit F92: the agent activity feed and the rail metrics follow the caller's
 * mailbox scope. An OWNED member sees only events/counts for their own
 * mailbox; ADMIN sees the whole workspace. Real PostgreSQL.
 */
describe('AgentControlsService mailbox scope (integration)', () => {
  const workspaceId = randomUUID();
  const ownedMember = `f92-owned-${workspaceId.slice(0, 8)}`;
  const admin = `f92-admin-${workspaceId.slice(0, 8)}`;
  let prisma: PrismaService;
  let service: AgentControlsService;
  let mine: string;
  let foreign: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    service = new AgentControlsService(prisma);
    await prisma.workspace.create({
      data: { id: workspaceId, slug: `f92-${workspaceId.slice(0, 8)}`, displayName: 'F92 scope' },
    });
    await prisma.membership.createMany({
      data: [
        {
          userKey: ownedMember,
          workspaceId,
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
          mailboxScope: MailboxScope.OWNED,
        },
        {
          userKey: admin,
          workspaceId,
          role: WorkspaceRole.ADMIN,
          status: MembershipStatus.ACTIVE,
          mailboxScope: MailboxScope.OWNED,
        },
      ],
    });
    const mailbox = (emailAddress: string, ownerKey: string) =>
      prisma.mailboxAccount.create({
        data: {
          workspaceId,
          emailAddress,
          provider: 'gmail',
          kind: 'gmail',
          ownerKind: MailboxOwnerKind.HUMAN,
          ownerKey,
        },
      });
    mine = (await mailbox('ada@example.com', ownedMember)).id;
    foreign = (await mailbox('grace@example.com', 'someone-else')).id;

    const message = async (name: string, mailboxAccountId: string, subject: string) => {
      const row = await prisma.emailMessage.create({
        data: { workspaceId, mailboxAccountId, subject, threadId: `thread-${name}` },
      });
      ids[name] = row.id;
    };
    await message('mineSent', mine, 'My quarterly note');
    await message('foreignSent', foreign, 'Confidential: payroll run');
    await message('foreignApproved', foreign, 'Confidential: offer letter');
    await message('minePending', mine, 'My pending draft');
    await message('foreignPending', foreign, 'Foreign pending draft');

    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    await prisma.agentActionEvent.createMany({
      data: [
        {
          workspaceId,
          kind: AgentActionKind.AUTONOMOUS_SEND,
          messageId: ids.mineSent,
          detail: 'My quarterly note',
          createdAt: at(50),
        },
        {
          workspaceId,
          kind: AgentActionKind.AUTONOMOUS_SEND,
          messageId: ids.foreignSent,
          detail: 'Confidential: payroll run',
          createdAt: at(40),
        },
        {
          workspaceId,
          kind: AgentActionKind.APPROVED,
          messageId: ids.foreignApproved,
          detail: 'Confidential: offer letter',
          createdAt: at(30),
        },
        {
          // SMS send: messageId is an SmsMessage id, never an email message.
          workspaceId,
          kind: AgentActionKind.AUTONOMOUS_SEND,
          messageId: randomUUID(),
          detail: 'SMS to +15550100 (sent)',
          createdAt: at(20),
        },
        { workspaceId, kind: AgentActionKind.PAUSED, detail: 'All agents paused', createdAt: at(10) },
      ],
    });
    await prisma.agentInboxItem.createMany({
      data: [
        { workspaceId, messageId: ids.minePending, state: AgentInboxState.PENDING },
        { workspaceId, messageId: ids.foreignPending, state: AgentInboxState.PENDING },
      ],
    });
    await prisma.threadDisposition.createMany({
      data: [
        { workspaceId, threadId: 'thread-mineSent', setByAgentKey: 'triage-agent' },
        { workspaceId, threadId: 'thread-foreignSent', setByAgentKey: 'triage-agent' },
        { workspaceId, threadId: 'thread-with-no-stored-message', setByAgentKey: 'triage-agent' },
      ],
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.threadDisposition.deleteMany({ where: { workspaceId } });
    await prisma.agentInboxItem.deleteMany({ where: { workspaceId } });
    await prisma.agentActionEvent.deleteMany({ where: { workspaceId } });
    await prisma.emailMessage.deleteMany({ where: { workspaceId } });
    await prisma.mailboxAccount.deleteMany({ where: { workspaceId } });
    await prisma.membership.deleteMany({ where: { workspaceId } });
    await prisma.workspace.delete({ where: { id: workspaceId } });
    await prisma.$disconnect();
  });

  it('an OWNED member sees only the events of their own mailbox', async () => {
    const items = await service.listActivity(workspaceId, ownedMember, 200);
    expect(items.map((item) => item.message_id)).toEqual([ids.mineSent]);
    const text = JSON.stringify(items);
    expect(text).not.toContain('Confidential');
    expect(text).not.toContain('+15550100');
    expect(text).not.toContain('paused');
  });

  it('an OWNED member still fills a small page past newer foreign events', async () => {
    const items = await service.listActivity(workspaceId, ownedMember, 1);
    expect(items.map((item) => item.message_id)).toEqual([ids.mineSent]);
  });

  it('ADMIN sees every event, including SMS and workspace-level ones', async () => {
    const items = await service.listActivity(workspaceId, admin, 200);
    expect(items).toHaveLength(5);
    expect(items[0].kind).toBe(AgentActionKind.PAUSED);
    expect(JSON.stringify(items)).toContain('Confidential: payroll run');
  });

  it("an OWNED member's metrics cover only their mailbox; ADMIN gets workspace totals", async () => {
    await expect(service.getMetrics(workspaceId, ownedMember, 7)).resolves.toEqual({
      triaged: 1,
      sent: 1,
      awaiting: 1,
      window_days: 7,
    });
    await expect(service.getMetrics(workspaceId, admin, 7)).resolves.toEqual({
      triaged: 3,
      sent: 4,
      awaiting: 2,
      window_days: 7,
    });
  });

  it('an OWNED member with no mailbox gets an empty feed and zero counts', async () => {
    const nobody = `f92-none-${workspaceId.slice(0, 8)}`;
    await prisma.membership.create({
      data: {
        userKey: nobody,
        workspaceId,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        mailboxScope: MailboxScope.OWNED,
      },
    });
    await expect(service.listActivity(workspaceId, nobody, 200)).resolves.toEqual([]);
    await expect(service.getMetrics(workspaceId, nobody, 7)).resolves.toEqual({
      triaged: 0,
      sent: 0,
      awaiting: 0,
      window_days: 7,
    });
  });
});
