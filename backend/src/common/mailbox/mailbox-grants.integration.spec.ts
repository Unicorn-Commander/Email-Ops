import { ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  AgentInboxKind,
  AgentInboxState,
  MailboxOwnerKind,
  MailboxScope,
  MembershipStatus,
  User,
  WorkspaceRole,
} from '@prisma/client';
import { TEST_DATABASE_URL } from '../../../test/test-db';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../../email/email.service';
import { AgentsService } from '../../agents/agents.service';
import { EmailOpsTools } from '../../mcp/mcp.tools';
import { SchedulingService } from '../../scheduling/scheduling.service';
import { WorkspacesService } from '../../workspaces/workspaces.service';
import { ConnectedAccountsService } from '../../connected-accounts/connected-accounts.service';
import { MailProviderPort } from '../../mail-provider/mail-provider.port';
import { StalwartPort } from '../../stalwart/stalwart.port';
import { SmsService } from '../../sms/sms.service';
import { TwilioPort } from '../../twilio/twilio.port';
import { MailboxAccountsService } from '../../mailbox-accounts/mailbox-accounts.service';
import { MailboxAccountsController } from '../../mailbox-accounts/mailbox-accounts.controller';
import { ProvisioningPolicyService } from '../../provisioning/provisioning-policy.service';
import { ProvisioningRequestsService } from '../../provisioning/provisioning-requests.service';
import { resolveMailboxScope } from './mailbox-scope';

/**
 * EO-VIS-1 (Aaron, 11-24): "only their own mailbox or mailboxes they have
 * access to and the agents they have access to". Personas on real Postgres,
 * every reader run as the NOBYPASSRLS runtime role (email_ops_app), seeding
 * through the admin connection. REST = the service the controller calls; MCP =
 * the EmailOpsTools method the MCP dispatcher calls.
 *
 *   owner    OWNER, no grants         sees only owner@ (own HUMAN)
 *   admin    ADMIN, no grants         sees nothing
 *   granted  MEMBER, grants desk@ + agent perry  sees granted@ (own), desk@, perry@
 *   plain    MEMBER (legacy ALL), no grants      sees nothing
 */
describe('EO-VIS-1 mailbox visibility by grant (integration, runtime role)', () => {
  const WS = randomUUID();
  const WS2 = randomUUID();
  const OWNER = `vis-owner-${WS.slice(0, 6)}`;
  const ADMIN = `vis-admin-${WS.slice(0, 6)}`;
  const GRANTED = `vis-granted-${WS.slice(0, 6)}`;
  const PLAIN = `vis-plain-${WS.slice(0, 6)}`;
  const CONTACT = `vis-contact-${WS.slice(0, 6)}`;

  /** withWorkspace, but every transaction drops to the runtime role first. */
  class RuntimeRolePrisma extends PrismaService {
    override withWorkspace<T>(
      workspaceId: string,
      ucUid: string | null | undefined,
      fn: Parameters<PrismaService['withWorkspace']>[2],
      options?: Parameters<PrismaService['withWorkspace']>[3],
    ): Promise<T> {
      return super.withWorkspace(
        workspaceId,
        ucUid,
        async (tx) => {
          await tx.$executeRaw`SET LOCAL ROLE email_ops_app`;
          return (fn as (t: typeof tx) => Promise<T>)(tx);
        },
        options,
      );
    }
  }

  let admin: PrismaService;
  let runtime: PrismaService;
  let email: EmailService;
  let agents: AgentsService;
  let mcp: EmailOpsTools;
  let scheduling: SchedulingService;
  let workspaces: WorkspacesService;
  const stalwartCalls: string[] = [];
  const mb: Record<string, string> = {};
  const agentIds: Record<string, string> = {};
  const drafts: Record<string, string> = {};

  // A degrade-clean engine: every call returns empty; reads record the address.
  const stalwart = new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === 'isConfigured') return () => true;
        if (prop === 'listThreads' || prop === 'listFolderThreads') {
          return async (address: string) => {
            stalwartCalls.push(address);
            return prop === 'listThreads' ? [] : { threads: [] };
          };
        }
        if (prop === 'getMailboxCounts') {
          return async (address: string) => {
            stalwartCalls.push(address);
            return null;
          };
        }
        if (prop === 'send') {
          return async () => ({
            accepted: true,
            providerMessageId: 'p',
            threadId: 't',
            lane: 'stalwart',
            reason: null,
          });
        }
        return async () => null;
      },
    },
  ) as unknown as StalwartPort;
  const provider = { handles: () => false } as unknown as MailProviderPort;

  const user = (key: string) => ({ id: key, keycloakId: key, email: `${key}@example.com` }) as User;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    admin = new PrismaService();
    runtime = new RuntimeRolePrisma();
    await admin.$connect();
    await runtime.$connect();
    for (const id of [WS, WS2]) {
      await admin.workspace.create({
        data: { id, slug: `vis-${id.slice(0, 8)}`, displayName: 'EO-VIS-1' },
      });
    }
    for (const key of [OWNER, ADMIN, GRANTED, PLAIN]) {
      await admin.user.create({
        data: { id: key, keycloakId: key, email: `${key}@example.com`, username: key },
      });
    }
    await admin.membership.createMany({
      data: [
        { userKey: OWNER, workspaceId: WS, role: WorkspaceRole.OWNER },
        { userKey: ADMIN, workspaceId: WS, role: WorkspaceRole.ADMIN },
        { userKey: GRANTED, workspaceId: WS, role: WorkspaceRole.MEMBER },
        {
          userKey: PLAIN,
          workspaceId: WS,
          role: WorkspaceRole.MEMBER,
          mailboxScope: MailboxScope.ALL,
          status: MembershipStatus.ACTIVE,
        },
        { userKey: GRANTED, workspaceId: WS2, role: WorkspaceRole.MEMBER },
      ],
    });
    const mk = (name: string, ownerKind: MailboxOwnerKind, ownerKey: string | null) =>
      admin.mailboxAccount.create({
        data: {
          workspaceId: WS,
          emailAddress: `${name}-${WS.slice(0, 6)}@example.com`,
          provider: 'stalwart',
          ownerKind,
          ownerKey,
          kind: ownerKind.toLowerCase(),
          isDefault: name === 'owner',
        },
      });
    mb.owner = (await mk('owner', MailboxOwnerKind.HUMAN, OWNER)).id;
    mb.granted = (await mk('granted', MailboxOwnerKind.HUMAN, GRANTED)).id;
    mb.desk = (await mk('desk', MailboxOwnerKind.SHARED, null)).id;
    mb.ops = (await mk('ops', MailboxOwnerKind.SHARED, null)).id;
    mb.perry = (await mk('perry', MailboxOwnerKind.AGENT, 'perry')).id;
    mb.zed = (await mk('zed', MailboxOwnerKind.AGENT, 'zed')).id;
    for (const key of ['perry', 'zed']) {
      const a = await admin.agent.create({
        data: { workspaceId: WS, key, displayName: key, mailboxAccountId: mb[key] },
      });
      agentIds[key] = a.id;
      await admin.agentMailbox.create({
        data: { workspaceId: WS, agentId: a.id, mailboxAccountId: mb[key], isPrimary: true },
      });
    }
    await admin.mailboxGrant.create({
      data: { workspaceId: WS, memberKey: GRANTED, mailboxAccountId: mb.desk },
    });
    await admin.agentGrant.create({
      data: { workspaceId: WS, memberKey: GRANTED, agentId: agentIds.perry },
    });

    // One stored thread per mailbox (contact reader) + one draft per mailbox.
    const draft = async (name: string, mailboxAccountId: string | null, draftedBy: string) => {
      const msg = await admin.emailMessage.create({
        data: {
          workspaceId: WS,
          mailboxAccountId,
          contactId: CONTACT,
          threadId: `thr-${name}`,
          fromAddress: null,
          toAddress: 'customer@example.com',
          subject: `subject-${name}`,
          body: 'b',
          status: 'PENDING_APPROVAL',
        },
      });
      drafts[name] = (
        await admin.agentInboxItem.create({
          data: {
            workspaceId: WS,
            messageId: msg.id,
            kind: AgentInboxKind.EMAIL,
            state: AgentInboxState.PENDING,
            draftedBy,
          },
        })
      ).id;
    };
    await draft('owner', mb.owner, 'perry');
    await draft('desk', mb.desk, 'perry');
    await draft('ops', mb.ops, 'zed');
    await draft('perry', mb.perry, 'perry');
    await draft('zed', mb.zed, 'zed');
    await draft('nomb-perry', null, 'perry');
    await draft('nomb-zed', null, 'zed');

    const kit = (fromAddress: string, kitId: string) =>
      admin.agentSendKit.create({
        data: {
          kitId,
          workspaceId: WS,
          state: 'PROPOSED',
          title: kitId,
          templateSha256: 'x',
          bodyTemplate: 'Hello',
          placeholderRules: {},
          optionalLines: [],
          subjects: ['s'],
          recipients: [],
          recipientHashes: [],
          fromAddress,
          capPerDay: 1,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
    await kit(`desk-${WS.slice(0, 6)}@example.com`, `kit-desk-${WS.slice(0, 6)}`);
    await kit(`ops-${WS.slice(0, 6)}@example.com`, `kit-ops-${WS.slice(0, 6)}`);

    for (const id of [mb.desk, mb.ops]) {
      await admin.scheduledSend.create({
        data: {
          workspaceId: WS,
          mailboxId: id,
          payload: {},
          sendAt: new Date(Date.now() + 3_600_000),
        },
      });
    }

    email = new EmailService(
      runtime,
      stalwart,
      {
        approveCleanupBatch: jest.fn(),
        undoBatch: jest.fn(),
      } as unknown as ConnectedAccountsService,
      provider,
    );
    agents = new AgentsService(runtime);
    const membership = {
      resolveAndAuthorize: async (_u: User, requested: string | null) => requested ?? WS,
    };
    mcp = new EmailOpsTools(
      membership as never,
      email,
      agents,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    scheduling = new SchedulingService(runtime, stalwart, provider, email);
    workspaces = new WorkspacesService(runtime, {} as never);
  });

  afterAll(async () => {
    if (!admin) return;
    try {
      await admin.workspace.deleteMany({ where: { id: { in: [WS, WS2] } } });
      await admin.user.deleteMany({ where: { id: { in: [OWNER, ADMIN, GRANTED, PLAIN] } } });
    } finally {
      await runtime.$disconnect();
      await admin.$disconnect();
    }
  });

  beforeEach(() => {
    stalwartCalls.length = 0;
  });

  const addr = (name: string) => `${name}-${WS.slice(0, 6)}@example.com`;
  const draftsSeen = (items: Array<{ id: string }>) =>
    Object.entries(drafts)
      .filter(([, id]) => items.some((i) => i.id === id))
      .map(([name]) => name)
      .sort();

  const personas: Array<[string, string, string[], string[], string[]]> = [
    // [persona, key, visible mailboxes, visible drafts, visible agents]
    // OWNER/ADMIN have their own matrix below (EO171-R3-8).
    [
      'member with grants',
      GRANTED,
      ['desk', 'granted', 'perry'],
      ['desk', 'nomb-perry', 'perry'],
      ['perry'],
    ],
    ['member without grants', PLAIN, [], [], []],
  ];

  describe.each(personas)('%s', (_name, key, mailboxes, visibleDrafts, visibleAgents) => {
    it('agents: REST and MCP list only granted agents', async () => {
      const rest = await agents.listAgents(WS, key);
      expect(rest.map((a) => a.key).sort()).toEqual(visibleAgents);
      const viaMcp = await mcp.listAgents(user(key), { workspace_id: WS });
      expect((viaMcp.agents as Array<{ key: string }>).map((a) => a.key).sort()).toEqual(
        visibleAgents,
      );
      await expect(agents.getAgent(WS, key, agentIds.zed)).resolves.toBeNull();
    });

    it('agent inbox list: REST and MCP show only drafts of usable mailboxes and granted agents', async () => {
      const rest = await email.listAgentInbox(WS, key, AgentInboxState.PENDING);
      expect(draftsSeen(rest)).toEqual(visibleDrafts);
      const viaMcp = await mcp.listAgentInbox(user(key), { workspace_id: WS, state: 'pending' });
      expect(draftsSeen(viaMcp.items as Array<{ id: string }>)).toEqual(visibleDrafts);
      // The pending badge counts the drafts plus the PROPOSED kits of usable mailboxes.
      const kits = mailboxes.includes('desk') ? 1 : 0;
      await expect(email.countAgentInboxPending(WS, key)).resolves.toBe(
        visibleDrafts.length + kits,
      );
    });

    it('agent inbox get/approve/reject/bulk: a foreign draft is not found and stays PENDING', async () => {
      for (const name of ['ops', 'zed', 'nomb-zed']) {
        await expect(email.peekAgentInboxKind(WS, key, drafts[name])).resolves.toBeNull();
        await expect(email.approveAgentInboxItem(WS, key, drafts[name])).resolves.toBeNull();
        await expect(email.rejectAgentInboxItem(WS, key, drafts[name])).resolves.toBeNull();
      }
      const bulk = await email.bulkApproveAgentInboxItems(WS, key, [drafts.ops, drafts.zed]);
      expect(bulk.items.every((i) => i.status !== 'approved')).toBe(true);
      const rows = await admin.agentInboxItem.findMany({
        where: { id: { in: [drafts.ops, drafts.zed, drafts['nomb-zed']] } },
      });
      expect(rows.every((r) => r.state === AgentInboxState.PENDING)).toBe(true);
    });

    it('threads list + stats: REST and MCP read only usable mailboxes', async () => {
      await email.listAggregateInbox(WS, key, 'inbox', 50);
      await mcp.listThreads(user(key), { workspace_id: WS });
      const counts = await email.getWorkspaceMailCounts(WS, key);
      const expected = mailboxes.map((m) => mb[m]).sort();
      expect(counts.map((c) => c.mailbox_id).sort()).toEqual(expected);
      const allowed = new Set(mailboxes.map(addr));
      expect(stalwartCalls.filter((a) => !allowed.has(a))).toEqual([]);
    });

    it('thread open + search: a coworker HUMAN or ungranted SHARED mailbox is not found', async () => {
      for (const name of ['ops', ...(key === OWNER ? [] : ['owner'])]) {
        await expect(
          email.listThreadMessagesPage(WS, key, `thr-${name}`, mb[name]),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
          mcp.getThread(user(key), {
            workspace_id: WS,
            thread_id: `thr-${name}`,
            mailbox_id: mb[name],
          }),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
          email.listMailboxInbox(WS, key, mb[name], 50, 'inbox', 'subject'),
        ).rejects.toBeInstanceOf(NotFoundException);
      }
    });

    it('list_threads_with_contact: REST and MCP return only threads of usable mailboxes', async () => {
      const expected = mailboxes
        .filter((m) => ['owner', 'desk', 'perry'].includes(m))
        .map((m) => `thr-${m}`)
        .sort();
      const { threads: rest } = await email.listThreadsWithContact(WS, key, CONTACT);
      expect(
        rest
          .map((t) => t.id)
          .filter((id) => id.startsWith('thr-'))
          .sort(),
      ).toEqual(expected);
      const viaMcp = await mcp.listThreadsWithContact(user(key), {
        workspace_id: WS,
        contact_id: CONTACT,
      });
      expect(
        (viaMcp.threads as Array<{ id: string }>)
          .map((t) => t.id)
          .filter((id) => id.startsWith('thr-'))
          .sort(),
      ).toEqual(expected);
    });

    it('send/compose resolution: never from an ungranted mailbox or as an ungranted agent', async () => {
      await expect(
        email.composeEmail(WS, key, {
          contactId: null,
          toAddress: 'customer@example.com',
          subject: 's',
          body: 'b',
          mode: 'draft',
          externalSource: 'vis-test',
          externalRef: randomUUID(),
          fromMailboxAccountId: mb.ops,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        email.composeEmail(WS, key, {
          contactId: null,
          toAddress: 'customer@example.com',
          subject: 's',
          body: 'b',
          mode: 'draft',
          externalSource: 'zed',
          externalRef: randomUUID(),
          draftedBy: 'zed',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('scheduled sends + send kits: only usable mailboxes', async () => {
      await expect(scheduling.listScheduledSends(user(key), WS, mb.ops)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      const desk = scheduling.listScheduledSends(user(key), WS, mb.desk);
      if (mailboxes.includes('desk')) await expect(desk).resolves.toHaveLength(1);
      else await expect(desk).rejects.toBeInstanceOf(NotFoundException);
      const kits = await email.listSendKits(WS, key);
      expect(kits.map((k) => k.kit_id)).toEqual(
        mailboxes.includes('desk') ? [`kit-desk-${WS.slice(0, 6)}`] : [],
      );
    });
  });

  // EO171-R3-8 (Kit recommendation, Aaron deciding): OWNER/ADMIN see every
  // SHARED/AGENT mailbox and agent dynamically, never a coworker HUMAN box.
  const adminPersonas: Array<[string, string, string[], string[], string[]]> = [
    // [persona, key, visible mailboxes, visible drafts, coworker HUMAN boxes]
    [
      'owner',
      OWNER,
      ['desk', 'ops', 'owner', 'perry', 'zed'],
      ['desk', 'nomb-perry', 'nomb-zed', 'ops', 'owner', 'perry', 'zed'],
      ['granted'],
    ],
    [
      'admin',
      ADMIN,
      ['desk', 'ops', 'perry', 'zed'],
      ['desk', 'nomb-perry', 'nomb-zed', 'ops', 'perry', 'zed'],
      ['granted', 'owner'],
    ],
  ];

  describe.each(adminPersonas)('%s (no grant rows)', (_n, key, mailboxes, visibleDrafts, human) => {
    it('agents: REST and MCP list every agent of the workspace', async () => {
      const rest = await agents.listAgents(WS, key);
      expect(rest.map((a) => a.key).sort()).toEqual(['perry', 'zed']);
      const viaMcp = await mcp.listAgents(user(key), { workspace_id: WS });
      expect((viaMcp.agents as Array<{ key: string }>).map((a) => a.key).sort()).toEqual([
        'perry',
        'zed',
      ]);
      await expect(agents.getAgent(WS, key, agentIds.zed)).resolves.not.toBeNull();
    });

    it('agent inbox: REST and MCP show every SHARED/AGENT draft, no coworker HUMAN one', async () => {
      const rest = await email.listAgentInbox(WS, key, AgentInboxState.PENDING);
      expect(draftsSeen(rest)).toEqual(visibleDrafts);
      const viaMcp = await mcp.listAgentInbox(user(key), { workspace_id: WS, state: 'pending' });
      expect(draftsSeen(viaMcp.items as Array<{ id: string }>)).toEqual(visibleDrafts);
      await expect(email.countAgentInboxPending(WS, key)).resolves.toBe(visibleDrafts.length + 2);
      if (key === ADMIN) {
        await expect(email.peekAgentInboxKind(WS, key, drafts.owner)).resolves.toBeNull();
        await expect(email.approveAgentInboxItem(WS, key, drafts.owner)).resolves.toBeNull();
      }
    });

    it('threads list + stats: every SHARED/AGENT mailbox and their own', async () => {
      await email.listAggregateInbox(WS, key, 'inbox', 50);
      const counts = await email.getWorkspaceMailCounts(WS, key);
      expect(counts.map((c) => c.mailbox_id).sort()).toEqual(mailboxes.map((m) => mb[m]).sort());
      const allowed = new Set(mailboxes.map(addr));
      expect(stalwartCalls.filter((a) => !allowed.has(a))).toEqual([]);
    });

    it('thread open, search, compose and scheduled sends: a coworker HUMAN box is not found', async () => {
      for (const name of human) {
        await expect(
          email.listThreadMessagesPage(WS, key, `thr-${name}`, mb[name]),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
          mcp.getThread(user(key), {
            workspace_id: WS,
            thread_id: `thr-${name}`,
            mailbox_id: mb[name],
          }),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
          email.listMailboxInbox(WS, key, mb[name], 50, 'inbox', 'subject'),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
          email.composeEmail(WS, key, {
            contactId: null,
            toAddress: 'customer@example.com',
            subject: 's',
            body: 'b',
            mode: 'draft',
            externalSource: 'vis-test',
            externalRef: randomUUID(),
            fromMailboxAccountId: mb[name],
          }),
        ).rejects.toBeInstanceOf(NotFoundException);
      }
      await expect(scheduling.listScheduledSends(user(key), WS, mb.ops)).resolves.toHaveLength(1);
      const kits = await email.listSendKits(WS, key);
      expect(kits.map((k) => k.kit_id).sort()).toEqual(
        [`kit-desk-${WS.slice(0, 6)}`, `kit-ops-${WS.slice(0, 6)}`].sort(),
      );
    });

    it('list_threads_with_contact: REST and MCP, no coworker HUMAN thread', async () => {
      const expected = mailboxes.map((m) => `thr-${m}`).sort();
      const { threads: rest } = await email.listThreadsWithContact(WS, key, CONTACT);
      expect(
        rest
          .map((t) => t.id)
          .filter((id) => /^thr-(desk|ops|owner|perry|zed|granted)$/.test(id))
          .sort(),
      ).toEqual(expected);
      const viaMcp = await mcp.listThreadsWithContact(user(key), {
        workspace_id: WS,
        contact_id: CONTACT,
      });
      expect(
        (viaMcp.threads as Array<{ id: string }>)
          .map((t) => t.id)
          .filter((id) => /^thr-(desk|ops|owner|perry|zed|granted)$/.test(id))
          .sort(),
      ).toEqual(expected);
    });
  });

  it('a granted agent composes through its own AGENT mailbox', async () => {
    const view = await email.composeEmail(WS, GRANTED, {
      contactId: null,
      toAddress: 'customer@example.com',
      subject: 's',
      body: 'b',
      mode: 'draft',
      externalSource: 'perry',
      externalRef: randomUUID(),
      draftedBy: 'perry',
    });
    expect(view.from_address).toBe(addr('perry'));
  });

  it('an agent cannot be bound to a mailbox the caller may not use (coworker HUMAN)', async () => {
    await expect(
      agents.bindMailbox(WS, GRANTED, agentIds.perry, { mailboxAccountId: mb.owner }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  // EO171-R2-2: a queue item with no email message (SMS, notice, cleanup)
  // staged by an agent follows that agent's grant, like an email draft. An
  // item raised by a system source (a mail rule) is not an agent's draft.
  describe('mailbox-less agent-inbox items and the SMS inbox follow the agent grant', () => {
    const extra: Record<string, string> = {};
    let sms: SmsService;
    const twilioSends: unknown[] = [];

    beforeAll(async () => {
      const notice = async (name: string, draftedBy: string, kind: AgentInboxKind) => {
        extra[name] = (
          await admin.agentInboxItem.create({
            data: {
              workspaceId: WS,
              messageId: null,
              kind,
              state: AgentInboxState.PENDING,
              draftedBy,
              summary: name,
              payload: {},
            },
          })
        ).id;
      };
      await notice('notice-perry', 'perry', AgentInboxKind.NOTICE);
      await notice('notice-zed', 'zed', AgentInboxKind.NOTICE);
      await notice('cleanup-zed', 'zed', AgentInboxKind.CLEANUP);
      await notice('notice-rule', 'mail-rule:r-1', AgentInboxKind.NOTICE);
      for (const key of ['perry', 'zed']) {
        const msg = await admin.smsMessage.create({
          data: {
            workspaceId: WS,
            mode: 'SEND',
            status: 'PENDING_APPROVAL',
            fromPhoneNumber: '+15550000001',
            toPhoneNumber: '+15550000002',
            body: `sms from ${key}`,
          } as never,
        });
        extra[`sms-${key}`] = (
          await admin.agentInboxItem.create({
            data: {
              workspaceId: WS,
              smsMessageId: msg.id,
              kind: AgentInboxKind.EMAIL,
              state: AgentInboxState.PENDING,
              draftedBy: key,
            },
          })
        ).id;
      }
      const twilio = {
        isConfigured: () => true,
        send: async (req: unknown) => {
          twilioSends.push(req);
          return { accepted: true, providerMessageId: `SM-${randomUUID()}`, lane: 'twilio' };
        },
      } as unknown as TwilioPort;
      sms = new SmsService(runtime, twilio);
    });

    afterAll(async () => {
      await admin.agentInboxItem.deleteMany({ where: { id: { in: Object.values(extra) } } });
    });

    const seen = (items: Array<{ id: string }>) =>
      Object.entries(extra)
        .filter(([, id]) => items.some((i) => i.id === id))
        .map(([name]) => name)
        .sort();

    it.each([
      ['member with grants', GRANTED, ['notice-perry', 'notice-rule']],
      ['member without grants', PLAIN, ['notice-rule']],
    ])('%s: the queue shows agent notices only for granted agents', async (_n, key, want) => {
      const rest = await email.listAgentInbox(WS, key, AgentInboxState.PENDING);
      expect(seen(rest).filter((n) => !n.startsWith('sms-'))).toEqual(want);
      await expect(email.peekAgentInboxKind(WS, key, extra['notice-zed'])).resolves.toBeNull();
      await expect(email.peekAgentInboxKind(WS, key, extra['cleanup-zed'])).resolves.toBeNull();
    });

    // EO171-R3-8: an admin sees every agent, so every agent notice.
    it('admin: the queue shows every agent notice', async () => {
      const rest = await email.listAgentInbox(WS, ADMIN, AgentInboxState.PENDING);
      expect(seen(rest).filter((n) => !n.startsWith('sms-'))).toEqual([
        'cleanup-zed',
        'notice-perry',
        'notice-rule',
        'notice-zed',
      ]);
    });

    it('SMS inbox: list, approve and reject follow the agent grant', async () => {
      const listed = await sms.listSmsInbox(WS, GRANTED);
      expect(seen(listed)).toEqual(['sms-perry']);
      await expect(sms.listSmsInbox(WS, PLAIN)).resolves.toEqual([]);

      await expect(sms.approveSmsInboxItem(WS, GRANTED, extra['sms-zed'])).resolves.toBeNull();
      await expect(sms.rejectSmsInboxItem(WS, GRANTED, extra['sms-zed'])).resolves.toBeNull();
      await expect(sms.rejectSmsInboxItem(WS, PLAIN, extra['sms-perry'])).resolves.toBeNull();
      expect(twilioSends).toHaveLength(0);
      const rows = await admin.agentInboxItem.findMany({
        where: { id: { in: [extra['sms-zed'], extra['sms-perry']] } },
      });
      expect(rows.every((r) => r.state === AgentInboxState.PENDING)).toBe(true);

      const rejected = await sms.rejectSmsInboxItem(WS, GRANTED, extra['sms-perry'], 'no');
      expect(rejected?.id).toBe(extra['sms-perry']);
    });
  });

  // EO171-R2-4 (decision): the migration backfill is a one-time snapshot of
  // yesterday's ALL access. A SHARED mailbox or agent created later is granted
  // to its creator only; everyone else (an ALL-scope member or an admin
  // included) gets it from an explicit grant. An AGENT mailbox bound later to
  // an agent the member was granted follows that agent grant with no new row.
  describe('mailboxes created after the migration', () => {
    it('a later SHARED mailbox is creator-only until an admin grants it', async () => {
      const domain = `late-${WS.slice(0, 8)}.example.com`;
      await admin.mailDomain.create({ data: { workspaceId: WS, domain, verified: true } });
      const accounts = new MailboxAccountsService(
        runtime,
        { isConfigured: () => false } as never,
        {} as never,
      );
      const late = await accounts.createMailbox(WS, OWNER, {
        emailAddress: `desk2@${domain}`,
        ownerKind: MailboxOwnerKind.SHARED,
      });
      try {
        const ids = async (key: string) => (await accounts.listMailboxes(WS, key)).map((m) => m.id);
        await expect(ids(OWNER)).resolves.toContain(late.id);
        await expect(ids(PLAIN)).resolves.not.toContain(late.id);
        // EO171-R3-8: an admin sees it with no grant row; a non-admin does not.
        await expect(ids(ADMIN)).resolves.toContain(late.id);
        await workspaces.setMemberGrants(WS, user(ADMIN), PLAIN, {
          mailboxIds: [late.id],
          agentIds: [],
        });
        await expect(ids(PLAIN)).resolves.toContain(late.id);
      } finally {
        await workspaces.setMemberGrants(WS, user(ADMIN), PLAIN, { mailboxIds: [], agentIds: [] });
        await admin.mailboxAccount.delete({ where: { id: late.id } });
      }
    });

    it('a later AGENT mailbox bound to a granted agent follows the agent grant', async () => {
      const row = await admin.mailboxAccount.create({
        data: {
          workspaceId: WS,
          emailAddress: `perry2-${WS.slice(0, 6)}@example.com`,
          provider: 'stalwart',
          ownerKind: MailboxOwnerKind.AGENT,
          ownerKey: null,
          kind: 'agent',
        },
      });
      await admin.agentMailbox.create({
        data: { workspaceId: WS, agentId: agentIds.perry, mailboxAccountId: row.id },
      });
      try {
        const accounts = new MailboxAccountsService(
          runtime,
          { isConfigured: () => false } as never,
          {} as never,
        );
        const ids = async (key: string) => (await accounts.listMailboxes(WS, key)).map((m) => m.id);
        await expect(ids(GRANTED)).resolves.toContain(row.id);
        await expect(ids(PLAIN)).resolves.not.toContain(row.id);
      } finally {
        await admin.mailboxAccount.delete({ where: { id: row.id } });
      }
    });
  });

  // EO171-R3-4: an email draft staged with no mailbox by a drafter that is not
  // an agent of the workspace is visible to its drafter and to OWNER/ADMIN,
  // never orphaned.
  describe('mailbox-less drafts by a non-agent drafter', () => {
    const made: Record<string, string> = {};
    beforeAll(async () => {
      for (const [name, draftedBy] of [
        ['writer', 'brigade-writer'],
        ['nobody', null],
        ['by-plain', PLAIN],
      ] as Array<[string, string | null]>) {
        const msg = await admin.emailMessage.create({
          data: {
            workspaceId: WS,
            mailboxAccountId: null,
            threadId: `thr-orphan-${name}`,
            toAddress: 'customer@example.com',
            subject: `orphan-${name}`,
            body: 'b',
            status: 'PENDING_APPROVAL',
          },
        });
        made[name] = (
          await admin.agentInboxItem.create({
            data: {
              workspaceId: WS,
              messageId: msg.id,
              kind: AgentInboxKind.EMAIL,
              state: AgentInboxState.PENDING,
              draftedBy,
            },
          })
        ).id;
      }
    });
    afterAll(async () => {
      const items = await admin.agentInboxItem.findMany({
        where: { id: { in: Object.values(made) } },
      });
      await admin.agentInboxItem.deleteMany({ where: { id: { in: Object.values(made) } } });
      await admin.emailMessage.deleteMany({
        where: { id: { in: items.map((i) => i.messageId!).filter(Boolean) } },
      });
    });
    const seen = async (key: string) => {
      const rest = await email.listAgentInbox(WS, key, AgentInboxState.PENDING);
      const mcpList = await mcp.listAgentInbox(user(key), { workspace_id: WS, state: 'pending' });
      const names = (items: Array<{ id: string }>) =>
        Object.entries(made)
          .filter(([, id]) => items.some((i) => i.id === id))
          .map(([n]) => n)
          .sort();
      return { rest: names(rest), mcp: names(mcpList.items as Array<{ id: string }>) };
    };

    it.each([
      ['owner', OWNER, ['by-plain', 'nobody', 'writer']],
      ['admin', ADMIN, ['by-plain', 'nobody', 'writer']],
      ['member with grants', GRANTED, []],
      ['the drafter', PLAIN, ['by-plain']],
    ])('%s sees the expected orphan drafts on REST and MCP', async (_n, key, expected) => {
      await expect(seen(key)).resolves.toEqual({ rest: expected, mcp: expected });
    });

    it('an admin can reject one, so it never stays PENDING forever', async () => {
      await email.rejectAgentInboxItem(WS, ADMIN, made.nobody, 'stale');
      const row = await admin.agentInboxItem.findUnique({ where: { id: made.nobody } });
      expect(row?.state).toBe(AgentInboxState.REJECTED);
    });
  });

  // EO171-R3-3 (Kit recommendation, Aaron deciding): OWNER/ADMIN manage a
  // coworker's HUMAN mailbox ACCOUNT (list, deactivate, reassign, delete) but
  // never read its mail, threads or drafts.
  describe('admins manage a coworker HUMAN mailbox account, never its mail', () => {
    const accountsSvc = () =>
      new MailboxAccountsService(runtime, { isConfigured: () => false } as never, {} as never);

    it.each([
      ['owner', OWNER],
      ['admin', ADMIN],
    ])(
      '%s lists every mailbox account with ?manage, and only usable ones without',
      async (_n, key) => {
        const accounts = accountsSvc();
        const managed = (await accounts.listMailboxes(WS, key, { manage: true })).map((m) => m.id);
        expect(managed).toEqual(expect.arrayContaining([mb.granted, mb.owner, mb.desk, mb.perry]));
        const plain = (await accounts.listMailboxes(WS, key)).map((m) => m.id);
        expect(plain).not.toContain(mb.granted);
      },
    );

    it('a member without admin gets no wider list with ?manage', async () => {
      const accounts = accountsSvc();
      const ids = (await accounts.listMailboxes(WS, PLAIN, { manage: true })).map((m) => m.id);
      expect(ids).not.toContain(mb.granted);
      expect(ids).not.toContain(mb.owner);
      await expect(
        accounts.updateMailbox(WS, PLAIN, mb.granted, { active: false }),
      ).resolves.toBeNull();
    });

    it('an admin deactivates, reassigns and deletes a coworker HUMAN mailbox account', async () => {
      const accounts = accountsSvc();
      const off = await accounts.updateMailbox(WS, ADMIN, mb.granted, { active: false });
      expect(off).toMatchObject({ id: mb.granted, active: false });
      await accounts.updateMailbox(WS, ADMIN, mb.granted, { active: true });

      const leaver = await admin.mailboxAccount.create({
        data: {
          workspaceId: WS,
          emailAddress: `leaver-${WS.slice(0, 6)}@example.com`,
          provider: 'stalwart',
          ownerKind: MailboxOwnerKind.HUMAN,
          ownerKey: GRANTED,
          kind: 'human',
        },
      });
      const moved = await accounts.updateMailbox(WS, OWNER, leaver.id, { ownerKey: PLAIN });
      expect(moved).toMatchObject({ id: leaver.id, owner_key: PLAIN });
      await expect(accounts.deleteMailbox(WS, OWNER, leaver.id)).resolves.toEqual({
        id: leaver.id,
        deleted: true,
      });
    });

    // EO171-R4-2: on a mailbox the caller manages but does not use, only
    // active and owner_key change; never to the caller, never the owner kind.
    it('an admin may not take a coworker HUMAN mailbox over, nor change its kind', async () => {
      const accounts = accountsSvc();
      const box = await admin.mailboxAccount.create({
        data: {
          workspaceId: WS,
          emailAddress: `takeover-${WS.slice(0, 6)}@example.com`,
          provider: 'stalwart',
          ownerKind: MailboxOwnerKind.HUMAN,
          ownerKey: GRANTED,
          kind: 'human',
        },
      });
      for (const key of [ADMIN, OWNER]) {
        await expect(
          accounts.updateMailbox(WS, key, box.id, { ownerKey: key }),
        ).rejects.toBeInstanceOf(ForbiddenException);
      }
      await expect(
        accounts.updateMailbox(WS, ADMIN, box.id, { ownerKind: MailboxOwnerKind.SHARED }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        accounts.updateMailbox(WS, ADMIN, box.id, { displayName: 'Taken' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(await admin.mailboxAccount.findUnique({ where: { id: box.id } })).toMatchObject({
        ownerKind: MailboxOwnerKind.HUMAN,
        ownerKey: GRANTED,
        displayName: null,
      });

      await accounts.updateMailbox(WS, ADMIN, box.id, { ownerKey: PLAIN });
      const event = await admin.agentActionEvent.findFirst({
        where: { workspaceId: WS, actorUcUid: ADMIN, detail: { startsWith: box.emailAddress } },
        orderBy: { createdAt: 'desc' },
      });
      expect(event?.detail).toBe(`${box.emailAddress} owner HUMAN:${GRANTED} -> HUMAN:${PLAIN}`);
      await admin.mailboxAccount.delete({ where: { id: box.id } });
    });

    it('managing the account opens none of its mail to the admin (REST and MCP)', async () => {
      for (const key of [OWNER, ADMIN]) {
        await expect(
          email.listThreadMessagesPage(WS, key, 'thr-granted', mb.granted),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
          mcp.getThread(user(key), {
            workspace_id: WS,
            thread_id: 'thr-granted',
            mailbox_id: mb.granted,
          }),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
          email.listMailboxInbox(WS, key, mb.granted, 50, 'inbox', 'subject'),
        ).rejects.toBeInstanceOf(NotFoundException);
      }
    });
  });

  // EO171-R4-1/R4-2: drive the real PATCH controller. For a coworker's HUMAN
  // mailbox an OWNER/ADMIN may change only active and owner_key, never to
  // themselves and never the owner kind; the audit row names old and new owner;
  // and none of it opens the mailbox's mail to the admin.
  describe('PATCH /mailboxes/:id on a coworker HUMAN mailbox (controller)', () => {
    const controller = () =>
      new MailboxAccountsController(
        new MailboxAccountsService(runtime, { isConfigured: () => false } as never, {} as never),
        new ProvisioningPolicyService(runtime),
        provider,
        {} as never,
        {} as never,
        {} as never,
      );
    const roleOf: Record<string, WorkspaceRole> = {
      [OWNER]: WorkspaceRole.OWNER,
      [ADMIN]: WorkspaceRole.ADMIN,
      [PLAIN]: WorkspaceRole.MEMBER,
    };
    const patch = (key: string, id: string, body: Record<string, unknown>) =>
      controller().update(WS, user(key), roleOf[key], id, body as never);

    let seq = 0;
    const coworkerBox = async () => {
      const row = await admin.mailboxAccount.create({
        data: {
          workspaceId: WS,
          emailAddress: `cw-${++seq}-${WS.slice(0, 6)}@example.com`,
          provider: 'stalwart',
          ownerKind: MailboxOwnerKind.HUMAN,
          ownerKey: GRANTED,
          kind: 'human',
        },
      });
      return row;
    };
    /** The admin still reads none of the mailbox's mail. */
    const stillUnreadable = async (key: string, id: string, address: string) => {
      const before = stalwartCalls.length;
      await expect(
        email.listMailboxInbox(WS, key, id, 50, 'inbox', 'subject'),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(email.listThreadMessagesPage(WS, key, 'thr-granted', id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(stalwartCalls.slice(before)).not.toContain(address);
    };

    it.each([
      ['admin', ADMIN],
      ['owner', OWNER],
    ])('%s deactivates it (200) and still cannot read it', async (_n, key) => {
      const box = await coworkerBox();
      await expect(patch(key, box.id, { active: false })).resolves.toMatchObject({
        id: box.id,
        active: false,
      });
      await stillUnreadable(key, box.id, box.emailAddress);
    });

    it('an admin reassigns it to a third member (200), audited with old and new owner', async () => {
      const box = await coworkerBox();
      await expect(patch(ADMIN, box.id, { owner_key: PLAIN })).resolves.toMatchObject({
        id: box.id,
        owner_key: PLAIN,
      });
      const event = await admin.agentActionEvent.findFirst({
        where: { workspaceId: WS, actorUcUid: ADMIN, detail: { startsWith: box.emailAddress } },
        orderBy: { createdAt: 'desc' },
      });
      expect(event?.detail).toBe(`${box.emailAddress} owner HUMAN:${GRANTED} -> HUMAN:${PLAIN}`);
      await stillUnreadable(ADMIN, box.id, box.emailAddress);
    });

    it.each([
      ['admin', ADMIN],
      ['owner', OWNER],
    ])('%s may not reassign it to themselves (403)', async (_n, key) => {
      const box = await coworkerBox();
      await expect(patch(key, box.id, { owner_key: key })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      const row = await admin.mailboxAccount.findUnique({ where: { id: box.id } });
      expect(row?.ownerKey).toBe(GRANTED);
      await stillUnreadable(key, box.id, box.emailAddress);
    });

    it.each([
      ['owner_kind', { owner_kind: MailboxOwnerKind.SHARED }],
      ['display_name', { display_name: 'Taken' }],
      ['is_default', { is_default: true }],
    ])('an admin may not change %s (403)', async (_n, body) => {
      const box = await coworkerBox();
      await expect(patch(ADMIN, box.id, body)).rejects.toBeInstanceOf(ForbiddenException);
      const row = await admin.mailboxAccount.findUnique({ where: { id: box.id } });
      expect(row).toMatchObject({
        ownerKind: MailboxOwnerKind.HUMAN,
        displayName: null,
        isDefault: false,
      });
      await stillUnreadable(ADMIN, box.id, box.emailAddress);
    });

    it('a plain member gets 404 and the row is unchanged', async () => {
      const box = await coworkerBox();
      await expect(patch(PLAIN, box.id, { active: false })).rejects.toBeInstanceOf(
        NotFoundException,
      );
      const row = await admin.mailboxAccount.findUnique({ where: { id: box.id } });
      expect(row?.active).toBe(true);
      await stillUnreadable(PLAIN, box.id, box.emailAddress);
    });
  });

  // EO171-R5-1..R5-4: with humanMailboxEditMode = APPROVAL the manage-only
  // rule judges the REQUESTER (at filing and at replay), a member's edit of
  // their own HUMAN mailbox still applies, the request summary shows the
  // patch, and owner_key must name an ACTIVE member of the workspace.
  describe('approval-gated PATCH of a HUMAN mailbox (controller + approval replay)', () => {
    const SUSPENDED = `vis-susp-${WS.slice(0, 6)}`;
    const mailboxesSvc = () =>
      new MailboxAccountsService(runtime, { isConfigured: () => false } as never, {} as never);
    const controller = () =>
      new MailboxAccountsController(
        mailboxesSvc(),
        new ProvisioningPolicyService(runtime),
        provider,
        {} as never,
        {} as never,
        {} as never,
      );
    const requests = () =>
      new ProvisioningRequestsService(
        runtime,
        new ProvisioningPolicyService(runtime),
        mailboxesSvc(),
        {} as never,
      );
    const roleOf: Record<string, WorkspaceRole> = {
      [OWNER]: WorkspaceRole.OWNER,
      [ADMIN]: WorkspaceRole.ADMIN,
      [GRANTED]: WorkspaceRole.MEMBER,
      [PLAIN]: WorkspaceRole.MEMBER,
    };
    const patch = (key: string, id: string, body: Record<string, unknown>) =>
      controller().update(WS, user(key), roleOf[key], id, body as never);
    const policy = (approverMinRole: WorkspaceRole) =>
      admin.provisioningPolicy.upsert({
        where: { workspaceId: WS },
        create: { workspaceId: WS, humanMailboxEditMode: 'APPROVAL', approverMinRole },
        update: { humanMailboxEditMode: 'APPROVAL', approverMinRole },
      });
    let seq = 0;
    const humanBox = (ownerKey: string) =>
      admin.mailboxAccount.create({
        data: {
          workspaceId: WS,
          emailAddress: `apr-${++seq}-${WS.slice(0, 6)}@example.com`,
          provider: 'stalwart',
          ownerKind: MailboxOwnerKind.HUMAN,
          ownerKey,
          kind: 'human',
        },
      });

    beforeAll(async () => {
      await admin.user.create({
        data: {
          id: SUSPENDED,
          keycloakId: SUSPENDED,
          email: `${SUSPENDED}@example.com`,
          username: SUSPENDED,
          firstName: 'Sam',
          lastName: 'Example',
        },
      });
      await admin.membership.create({
        data: {
          userKey: SUSPENDED,
          workspaceId: WS,
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.SUSPENDED,
        },
      });
      await admin.user.update({
        where: { id: PLAIN },
        data: { firstName: 'Pat', lastName: 'Example' },
      });
    });
    afterAll(async () => {
      await admin.provisioningPolicy.deleteMany({ where: { workspaceId: WS } });
    });

    it('R5-1: an ADMIN cannot even file a reassign of a coworker HUMAN mailbox to themselves', async () => {
      await policy(WorkspaceRole.OWNER);
      const box = await humanBox(GRANTED);
      const before = await admin.mailboxProvisioningRequest.count({ where: { workspaceId: WS } });
      await expect(patch(ADMIN, box.id, { owner_key: ADMIN })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(await admin.mailboxProvisioningRequest.count({ where: { workspaceId: WS } })).toBe(
        before,
      );
      expect((await admin.mailboxAccount.findUnique({ where: { id: box.id } }))?.ownerKey).toBe(
        GRANTED,
      );
    });

    it('R5-1: a self-reassign request filed earlier FAILS when the OWNER approves it', async () => {
      await policy(WorkspaceRole.OWNER);
      const box = await humanBox(GRANTED);
      // The exact repro: a request as the pre-R5 controller filed it.
      const req = await admin.mailboxProvisioningRequest.create({
        data: {
          workspaceId: WS,
          kind: 'HUMAN_MAILBOX',
          action: 'update',
          state: 'PENDING',
          payload: { id: box.id, patch: { ownerKey: ADMIN } },
          summary: `Update mailbox ${box.emailAddress}`,
          requestedByUcUid: ADMIN,
        },
      });
      const view = await requests().approve(WS, OWNER, WorkspaceRole.OWNER, req.id);
      expect(view.state).toBe('FAILED');
      expect(
        (await admin.mailboxProvisioningRequest.findUnique({ where: { id: req.id } }))
          ?.failureReason,
      ).toMatch(/to yourself/);
      expect((await admin.mailboxAccount.findUnique({ where: { id: box.id } }))?.ownerKey).toBe(
        GRANTED,
      );
      await expect(
        email.listMailboxInbox(WS, ADMIN, box.id, 50, 'inbox', 'subject'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('R5-1: an ADMIN reassign to a third member is filed, approved and applied', async () => {
      await policy(WorkspaceRole.OWNER);
      const box = await humanBox(GRANTED);
      const filed = (await patch(ADMIN, box.id, { owner_key: PLAIN })) as unknown as {
        provisioning_request: { id: string; summary: string };
      };
      expect(filed.provisioning_request.summary).toBe(
        `Update mailbox ${box.emailAddress}: owner_key -> Pat Example <${PLAIN}@example.com>`,
      );
      const view = await requests().approve(
        WS,
        OWNER,
        WorkspaceRole.OWNER,
        filed.provisioning_request.id,
      );
      expect(view.state).toBe('APPLIED');
      expect((await admin.mailboxAccount.findUnique({ where: { id: box.id } }))?.ownerKey).toBe(
        PLAIN,
      );
      await expect(
        email.listMailboxInbox(WS, ADMIN, box.id, 50, 'inbox', 'subject'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('R5-2: a MEMBER edit of their OWN HUMAN mailbox applies when an ADMIN approves', async () => {
      await policy(WorkspaceRole.ADMIN);
      const box = await humanBox(GRANTED);
      const filed = (await patch(GRANTED, box.id, {
        display_name: 'Greta Example',
        postmark_lane: true,
      })) as unknown as { provisioning_request: { id: string; summary: string } };
      expect(filed.provisioning_request.summary).toBe(
        `Update mailbox ${box.emailAddress}: display_name -> Greta Example; postmark_lane -> true`,
      );
      const view = await requests().approve(
        WS,
        ADMIN,
        WorkspaceRole.ADMIN,
        filed.provisioning_request.id,
      );
      expect(view.state).toBe('APPLIED');
      expect(await admin.mailboxAccount.findUnique({ where: { id: box.id } })).toMatchObject({
        displayName: 'Greta Example',
        postmarkLane: true,
        ownerKey: GRANTED,
      });
    });

    it('R5-1: an ADMIN request for display_name on a coworker box is refused at filing', async () => {
      await policy(WorkspaceRole.OWNER);
      const box = await humanBox(GRANTED);
      await expect(patch(ADMIN, box.id, { display_name: 'Taken' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it.each([
      ['null', null],
      ['empty', '   '],
      ['an unknown key', 'nobody-at-all'],
      ['a case variant of a member', PLAIN.toUpperCase()],
      ['a SUSPENDED member', SUSPENDED],
    ])('R5-4: owner_key %s is refused 400 on a managed coworker box', async (_n, ownerKey) => {
      await admin.provisioningPolicy.deleteMany({ where: { workspaceId: WS } });
      const box = await humanBox(GRANTED);
      await expect(patch(ADMIN, box.id, { owner_key: ownerKey })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect((await admin.mailboxAccount.findUnique({ where: { id: box.id } }))?.ownerKey).toBe(
        GRANTED,
      );
    });

    it('R5-4: owner_key is trimmed; a padded self key is still refused 403', async () => {
      await admin.provisioningPolicy.deleteMany({ where: { workspaceId: WS } });
      const box = await humanBox(GRANTED);
      await expect(patch(ADMIN, box.id, { owner_key: ` ${ADMIN} ` })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(patch(ADMIN, box.id, { owner_key: ` ${PLAIN} ` })).resolves.toMatchObject({
        owner_key: PLAIN,
      });
    });
  });

  describe('grant management (REST)', () => {
    it('a MEMBER cannot read or change grants', async () => {
      await expect(workspaces.getMemberGrants(WS, user(PLAIN), GRANTED)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(
        workspaces.setMemberGrants(WS, user(GRANTED), GRANTED, {
          mailboxIds: [mb.ops],
          agentIds: [],
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    // EO171-R2-3 (decision): an admin may grant themselves, audited; a member never.
    it('an ADMIN may grant themselves, audited by grantedByKey; never a HUMAN box', async () => {
      const warn = jest
        .spyOn((workspaces as any).logger, 'warn')
        .mockImplementation(() => undefined);
      try {
        await workspaces.setMemberGrants(WS, user(ADMIN), ADMIN, {
          mailboxIds: [mb.ops],
          agentIds: [agentIds.zed],
        });
        const rows = await admin.mailboxGrant.findMany({
          where: { workspaceId: WS, memberKey: ADMIN },
        });
        expect(rows.map((r) => [r.mailboxAccountId, r.grantedByKey])).toEqual([[mb.ops, ADMIN]]);
        expect(String(warn.mock.calls.at(-1)?.[0])).toContain('member self-grant');
        // EO171-R3-8: the row is an audit trail; an admin already sees ops/zed.
        const seen = await email.listAgentInbox(WS, ADMIN, AgentInboxState.PENDING);
        expect(draftsSeen(seen)).toEqual(['desk', 'nomb-perry', 'nomb-zed', 'ops', 'perry', 'zed']);
        await expect(
          workspaces.setMemberGrants(WS, user(ADMIN), ADMIN, {
            mailboxIds: [mb.owner],
            agentIds: [],
          }),
        ).rejects.toBeInstanceOf(BadRequestException);
      } finally {
        warn.mockRestore();
        await workspaces.setMemberGrants(WS, user(ADMIN), ADMIN, { mailboxIds: [], agentIds: [] });
      }
    });

    it('an ADMIN cannot grant a HUMAN mailbox, and grantables never list one', async () => {
      await expect(
        workspaces.setMemberGrants(WS, user(ADMIN), PLAIN, {
          mailboxIds: [mb.owner],
          agentIds: [],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      const view = await workspaces.getMemberGrants(WS, user(ADMIN), GRANTED);
      expect(view?.mailbox_ids).toEqual([mb.desk]);
      expect(view?.agent_ids).toEqual([agentIds.perry]);
      const grantable = view!.grantable_mailboxes.map((m) => m.id);
      expect(grantable).not.toContain(mb.owner);
      expect(grantable).not.toContain(mb.granted);
    });

    it('an ADMIN grant takes effect on the next read, and a replace removes it', async () => {
      await workspaces.setMemberGrants(WS, user(ADMIN), PLAIN, {
        mailboxIds: [mb.ops],
        agentIds: [agentIds.zed],
      });
      const seen = await email.listAgentInbox(WS, PLAIN, AgentInboxState.PENDING);
      expect(draftsSeen(seen)).toEqual(['nomb-zed', 'ops', 'zed']);
      expect((await agents.listAgents(WS, PLAIN)).map((a) => a.key)).toEqual(['zed']);
      await workspaces.setMemberGrants(WS, user(ADMIN), PLAIN, { mailboxIds: [], agentIds: [] });
      expect(await email.listAgentInbox(WS, PLAIN, AgentInboxState.PENDING)).toEqual([]);
    });
  });

  // EO171-R3-5: the backfill must never succeed EMPTY. Run as a role RLS
  // filters, it fails loudly; run as a superuser it grants the rows.
  describe('migration backfill (20261124180000_member_grants)', () => {
    const sql = readFileSync(
      join(__dirname, '../../../prisma/migrations/20261124180000_member_grants/migration.sql'),
      'utf8',
    );
    const section = sql.slice(sql.indexOf('-- BACKFILL:BEGIN'), sql.indexOf('-- BACKFILL:END'));
    const statements = section
      .split(/;\s*\n/)
      .map((st) => st.replace(/^\s*--.*$/gm, '').trim())
      .filter(Boolean);
    const ROLLBACK = new Error('rollback');

    it('has a backfill section that turns row_security off', () => {
      expect(statements[0]).toBe('SET row_security = off');
      expect(statements.some((st) => st.startsWith('INSERT INTO "mailbox_grants"'))).toBe(true);
    });

    it('fails loudly as a role row level security would filter (never succeeds empty)', async () => {
      const run = admin.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE email_ops_app');
        for (const st of statements) await tx.$executeRawUnsafe(st);
      });
      await expect(run).rejects.toThrow(/row-level security/);
    });

    it('as a superuser grants an ALL member every SHARED/AGENT mailbox and agent, never HUMAN', async () => {
      let seen: { mailboxes: string[]; agents: string[]; adminRows: number } | null = null;
      await admin
        .$transaction(async (tx) => {
          for (const st of statements) await tx.$executeRawUnsafe(st);
          const rows = await tx.mailboxGrant.findMany({
            where: { workspaceId: WS, memberKey: PLAIN },
            select: { mailboxAccountId: true },
          });
          const agentRows = await tx.agentGrant.findMany({
            where: { workspaceId: WS, memberKey: PLAIN },
            select: { agentId: true },
          });
          // EO171-R3-8: OWNER/ADMIN see SHARED/AGENT dynamically; no snapshot row.
          const adminRows =
            (await tx.mailboxGrant.count({
              where: { workspaceId: WS, memberKey: { in: [OWNER, ADMIN] } },
            })) +
            (await tx.agentGrant.count({
              where: { workspaceId: WS, memberKey: { in: [OWNER, ADMIN] } },
            }));
          seen = {
            mailboxes: rows.map((r) => r.mailboxAccountId).sort(),
            agents: agentRows.map((r) => r.agentId).sort(),
            adminRows,
          };
          throw ROLLBACK;
        })
        .catch((e) => {
          if (e !== ROLLBACK) throw e;
        });
      expect(seen).toEqual({
        mailboxes: [mb.desk, mb.ops, mb.perry, mb.zed].sort(),
        agents: [agentIds.perry, agentIds.zed].sort(),
        adminRows: 0,
      });
    });
  });

  // EO171-R3-7 (Kit recommendation, Aaron deciding): an OWNED non-admin keeps
  // every agent they CREATED; other agents only by grant.
  describe('migration 20261124200000_agent_creator_grants', () => {
    const WS3 = randomUUID();
    const MAKER = `vis-maker-${WS3.slice(0, 6)}`;
    const OTHER = `vis-other-${WS3.slice(0, 6)}`;
    const LEGACY = `vis-legacy-${WS3.slice(0, 6)}`;
    const ids: Record<string, string> = {};
    const sql = readFileSync(
      join(
        __dirname,
        '../../../prisma/migrations/20261124200000_agent_creator_grants/migration.sql',
      ),
      'utf8',
    );
    const statements = sql
      .slice(sql.indexOf('-- BACKFILL:BEGIN'), sql.indexOf('-- BACKFILL:END'))
      .split(/;\s*\n/)
      .map((st) => st.replace(/^\s*--.*$/gm, '').trim())
      .filter(Boolean);
    const ROLLBACK = new Error('rollback');

    beforeAll(async () => {
      await admin.workspace.create({
        data: { id: WS3, slug: `vis-${WS3.slice(0, 8)}`, displayName: 'EO171-R3-7' },
      });
      for (const key of [MAKER, OTHER]) {
        await admin.user.create({
          data: { id: key, keycloakId: key, email: `${key}@example.com`, username: key },
        });
      }
      // LEGACY's audit row names the legacy User.id; the membership uses keycloakId.
      await admin.user.create({
        data: {
          id: LEGACY,
          keycloakId: `kc-${LEGACY}`,
          email: `${LEGACY}@example.com`,
          username: LEGACY,
        },
      });
      await admin.membership.createMany({
        data: [
          {
            userKey: MAKER,
            workspaceId: WS3,
            role: WorkspaceRole.MEMBER,
            mailboxScope: MailboxScope.OWNED,
          },
          {
            userKey: OTHER,
            workspaceId: WS3,
            role: WorkspaceRole.MEMBER,
            mailboxScope: MailboxScope.OWNED,
          },
          {
            userKey: `kc-${LEGACY}`,
            workspaceId: WS3,
            role: WorkspaceRole.MEMBER,
            mailboxScope: MailboxScope.OWNED,
          },
        ],
      });
      for (const [key, actor] of [
        ['made-by-maker', MAKER],
        ['made-by-other', OTHER],
        ['made-by-legacy', LEGACY],
        ['seeded', null],
      ] as Array<[string, string | null]>) {
        ids[key] = (
          await admin.agent.create({ data: { workspaceId: WS3, key, displayName: key } })
        ).id;
        if (actor) {
          await admin.agentActionEvent.create({
            data: { workspaceId: WS3, kind: 'AGENT_CREATED', agentKey: key, actorUcUid: actor },
          });
        }
      }
    });
    afterAll(async () => {
      await admin.workspace.deleteMany({ where: { id: WS3 } });
      await admin.user.deleteMany({ where: { id: { in: [MAKER, OTHER, LEGACY] } } });
    });

    it('fails loudly as a role row level security would filter', async () => {
      const run = admin.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE email_ops_app');
        for (const st of statements) await tx.$executeRawUnsafe(st);
      });
      await expect(run).rejects.toThrow(/row-level security/);
    });

    it('an OWNED member keeps the agents they created, and only those', async () => {
      const seen: Record<string, string[]> = {};
      await admin
        .$transaction(async (tx) => {
          for (const st of statements) await tx.$executeRawUnsafe(st);
          for (const key of [MAKER, OTHER, `kc-${LEGACY}`]) {
            seen[key] = ((await resolveMailboxScope(tx, WS3, key)).agentIds ?? []).sort();
          }
          throw ROLLBACK;
        })
        .catch((e) => {
          if (e !== ROLLBACK) throw e;
        });
      expect(seen).toEqual({
        [MAKER]: [ids['made-by-maker']],
        [OTHER]: [ids['made-by-other']],
        [`kc-${LEGACY}`]: [ids['made-by-legacy']],
      });
    });
  });

  describe('RLS on the grant tables (runtime role)', () => {
    it('enables and forces RLS on both tables', async () => {
      const rows = await admin.$queryRaw<
        { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]
      >`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relname IN ('mailbox_grants', 'agent_grants') ORDER BY relname`;
      expect(rows).toEqual([
        { relname: 'agent_grants', relrowsecurity: true, relforcerowsecurity: true },
        { relname: 'mailbox_grants', relrowsecurity: true, relforcerowsecurity: true },
      ]);
    });

    it('another workspace sees no grant rows and cannot write one into this workspace', async () => {
      const seen = await runtime.withWorkspace(WS2, GRANTED, (tx) =>
        tx.mailboxGrant.findMany({ where: { memberKey: GRANTED } }),
      );
      expect(seen).toEqual([]);
      await expect(
        runtime.withWorkspace(WS2, GRANTED, (tx) =>
          tx.mailboxGrant.create({
            data: { workspaceId: WS, memberKey: GRANTED, mailboxAccountId: mb.ops },
          }),
        ),
      ).rejects.toThrow();
      const own = await runtime.withWorkspace(WS, GRANTED, (tx) =>
        tx.agentGrant.findMany({ where: { memberKey: GRANTED } }),
      );
      expect(own.map((g) => g.agentId)).toEqual([agentIds.perry]);
    });

    it('a read with no workspace GUC returns nothing (fail closed)', async () => {
      const rows = await admin.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL ROLE email_ops_app`;
        return tx.mailboxGrant.findMany({ where: { workspaceId: WS } });
      });
      expect(rows).toEqual([]);
    });
  });
});
