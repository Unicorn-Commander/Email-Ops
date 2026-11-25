import { ForbiddenException } from '@nestjs/common';
import { User, WorkspaceRole } from '@prisma/client';
import {
  Agent,
  AgentAutonomyLevel,
  AgentTier,
  MailboxAccount,
  MailboxOwnerKind,
  MailboxProvisionState,
} from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';
import { WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { PrismaService } from '../prisma/prisma.service';
import { AgentsService } from '../agents/agents.service';
import { MailboxAccountsService } from '../mailbox-accounts/mailbox-accounts.service';
import { EmailOpsTools } from './mcp.tools';

/**
 * EO-MCP-1 / EO-MCP-2 / EO-MCP-3: the MCP provision_agent door must apply the SAME
 * create rules the REST door does (agents.service.authorizeAndCreateAgent) and the
 * MCP provision_mailbox door must enforce the SAME mailbox cap (the service's
 * shared authorizeAndCreateMailbox). These use the REAL service over a fake tx so
 * the policy gates actually run; each test FAILS on main, where provisionAgent
 * only authorizes 'agent.create' and provisionMailbox skips the mailbox cap.
 *
 * Roles are driven through the REAL ProvisioningPolicyService + decideProvision
 * (Balanced DEFAULT: agent.create = MANAGER, agentMailbox.* = ADMIN_ONLY,
 * approverMinRole = ADMIN). Fixtures are fictional (example.com).
 */
describe('MCP provision_agent applies the REST mailbox gate and caps (EO-MCP)', () => {
  const WS = '0190a000-7e57-7000-8000-00000000f001';

  function caller(): User {
    const u: WithWorkspaceClaim = {
      id: 'local-casey',
      email: 'casey.rivera@example.com',
      username: 'casey',
      firstName: 'Casey',
      lastName: 'Rivera',
      avatarUrl: null,
      keycloakId: 'kc-casey',
      passwordHash: null,
      kcRefreshTokenEnc: null,
      kcRefreshUpdatedAt: null,
      isActive: true,
      lastLoginAt: null,
      createdAt: new Date('2026-11-23T00:00:00Z'),
      updatedAt: new Date('2026-11-23T00:00:00Z'),
      __ucUid: 'kc-casey',
      __entitlements: [],
      __workspaceClaim: WS,
    };
    return u as User;
  }

  function mailboxRow(id: string): MailboxAccount {
    return {
      id,
      workspaceId: WS,
      emailAddress: `desk@org-a.example`,
      displayName: null,
      ownerKind: MailboxOwnerKind.SHARED,
      ownerKey: null,
      kind: 'shared',
      provider: 'stalwart',
      provisionState: MailboxProvisionState.REGISTERED,
      isDefault: true,
      postmarkLane: false,
      active: true,
      createdAt: new Date('2026-11-23T00:00:00Z'),
      updatedAt: new Date('2026-11-23T00:00:00Z'),
    } as MailboxAccount;
  }

  function agentRow(key: string): Agent {
    return {
      id: 'ag-created',
      workspaceId: WS,
      key,
      displayName: key,
      description: null,
      avatarUrl: null,
      mailboxAccountId: null,
      autonomyLevel: AgentAutonomyLevel.L1_APPROVE_TO_SEND,
      recipientPolicy: null,
      tier: AgentTier.SPECIALIST,
      managerAgentKey: null,
      paused: false,
      active: true,
      createdAt: new Date('2026-11-23T00:00:00Z'),
      updatedAt: new Date('2026-11-23T00:00:00Z'),
    } as Agent;
  }

  interface PolicyRow {
    humanMailboxCreateMode: 'MANAGER';
    humanMailboxEditMode: 'MANAGER';
    agentMailboxCreateMode: 'ADMIN_ONLY';
    agentMailboxEditMode: 'ADMIN_ONLY' | 'APPROVAL';
    agentCreateMode: 'MANAGER' | 'APPROVAL';
    agentEditMode: 'MANAGER';
    approverMinRole: WorkspaceRole;
    allowSelfServiceOwnMailbox: boolean;
    maxAgentsPerWorkspace: number | null;
    maxMailboxesPerWorkspace: number | null;
  }

  const BASE_POLICY: PolicyRow = {
    humanMailboxCreateMode: 'MANAGER',
    humanMailboxEditMode: 'MANAGER',
    agentMailboxCreateMode: 'ADMIN_ONLY',
    agentMailboxEditMode: 'ADMIN_ONLY',
    agentCreateMode: 'MANAGER',
    agentEditMode: 'MANAGER',
    approverMinRole: WorkspaceRole.ADMIN,
    allowSelfServiceOwnMailbox: false,
    maxAgentsPerWorkspace: null,
    maxMailboxesPerWorkspace: null,
  };

  interface Harness {
    tools: EmailOpsTools;
    tx: {
      agent: {
        create: jest.Mock;
        findFirst: jest.Mock;
        findFirstOrThrow: jest.Mock;
        update: jest.Mock;
        count: jest.Mock;
      };
      mailboxAccount: {
        findFirst: jest.Mock;
        count: jest.Mock;
        findMany: jest.Mock;
      };
      agentMailbox: {
        findMany: jest.Mock;
        findFirst: jest.Mock;
        updateMany: jest.Mock;
        update: jest.Mock;
        create: jest.Mock;
      };
      agentInboxItem: { groupBy: jest.Mock; count: jest.Mock };
      agentActionEvent: { create: jest.Mock };
    };
  }

  function harness(opts: {
    role: WorkspaceRole;
    policy?: Partial<PolicyRow>;
    agentCount?: number;
    existingMailbox?: boolean;
  }): Harness {
    const { role, policy = {}, agentCount = 0, existingMailbox = false } = opts;
    const policyRow = { ...BASE_POLICY, ...policy };
    let createdKey = 'k';

    const tx = {
      // The cap guard's per-workspace advisory lock (EO167-F-2).
      $executeRaw: jest.fn().mockResolvedValue(1),
      agent: {
        create: jest.fn(async ({ data }: { data: Partial<Agent> }) => {
          createdKey = data.key ?? 'k';
          return agentRow(createdKey);
        }),
        findFirst: jest.fn(async ({ where }: { where: { id: string } }) =>
          where.id === 'ag-created' ? agentRow(createdKey) : null,
        ),
        findFirstOrThrow: jest.fn(async ({ where }: { where: { id: string } }) =>
          where.id === 'ag-created' ? agentRow(createdKey) : Promise.reject(new Error('nf')),
        ),
        update: jest.fn().mockResolvedValue({}),
        count: jest.fn().mockResolvedValue(agentCount),
      },
      mailboxAccount: {
        findFirst: jest.fn(async () => (existingMailbox ? mailboxRow('mb-1') : null)),
        count: jest.fn().mockResolvedValue(existingMailbox ? 1 : 0),
        findMany: jest.fn().mockResolvedValue(existingMailbox ? [mailboxRow('mb-1')] : []),
      },
      agentMailbox: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({}),
      },
      agentInboxItem: {
        groupBy: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
      // fileRequest writes a PENDING provisioning request + an audit event.
      mailboxProvisioningRequest: {
        create: jest.fn(async () => ({
          id: 'req-1',
          state: 'PENDING',
          summary: 'Create agent k',
          kind: 'AGENT',
          action: 'create',
        })),
      },
      provisioningPolicy: { findUnique: jest.fn().mockResolvedValue(policyRow) },
    };
    const prisma = {
      withWorkspace: jest.fn((_ws: string, _uid: string | null, fn: (t: typeof tx) => unknown) =>
        fn(tx),
      ),
    };
    const agents = new AgentsService(prisma as unknown as PrismaService);
    const mailboxes = new MailboxAccountsService(
      prisma as unknown as PrismaService,
      { isConfigured: () => false } as never,
      {} as never,
    );
    const membership = {
      resolveWithRole: jest.fn().mockResolvedValue({ workspaceId: WS, role }),
    };
    const tools = new EmailOpsTools(
      membership as unknown as MembershipService,
      {} as never,
      agents,
      {} as never,
      {} as never,
      mailboxes,
      {} as never,
      {} as never,
      { isConfigured: () => false } as never,
      {} as never,
    );
    return { tools, tx };
  }

  describe('provision_agent mailbox gate (EO-MCP-1)', () => {
    it('MANAGER + mailbox_account_id (agentMailbox.edit denied by default) -> refused, no agent row', async () => {
      const { tools, tx } = harness({ role: WorkspaceRole.MANAGER, existingMailbox: true });
      await expect(
        tools.provisionAgent(caller(), {
          key: 'customer-ops',
          display_name: 'Customer-Ops',
          mailbox_account_id: 'mb-1',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(tx.agent.create).not.toHaveBeenCalled();
      expect(tx.agentActionEvent.create).not.toHaveBeenCalled();
    });

    it('MANAGER + mailbox_account_id when agentMailbox.edit is approval-gated -> pending_approval, no agent row', async () => {
      const { tools, tx } = harness({
        role: WorkspaceRole.MANAGER,
        existingMailbox: true,
        policy: { agentMailboxEditMode: 'APPROVAL' },
      });
      const out = await tools.provisionAgent(caller(), {
        key: 'customer-ops',
        display_name: 'Customer-Ops',
        mailbox_account_id: 'mb-1',
      });
      expect(out).toMatchObject({
        status: 'pending_approval',
        request: { state: 'PENDING', kind: 'AGENT' },
      });
      expect(tx.agent.create).not.toHaveBeenCalled();
    });

    it('OWNER + mailbox_account_id -> created (today + fix identical)', async () => {
      const { tools, tx } = harness({ role: WorkspaceRole.OWNER, existingMailbox: true });
      const out = await tools.provisionAgent(caller(), {
        key: 'customer-ops',
        display_name: 'Customer-Ops',
        mailbox_account_id: 'mb-1',
      });
      expect(out).toMatchObject({ status: 'created', agent: { key: 'customer-ops' } });
      expect(tx.agent.create).toHaveBeenCalledTimes(1);
    });

    it('ADMIN + mailbox_account_id -> created (the gate allows admin)', async () => {
      const { tools, tx } = harness({ role: WorkspaceRole.ADMIN, existingMailbox: true });
      const out = await tools.provisionAgent(caller(), {
        key: 'customer-ops',
        display_name: 'Customer-Ops',
        mailbox_account_id: 'mb-1',
      });
      expect(out).toMatchObject({ status: 'created' });
      expect(tx.agent.create).toHaveBeenCalledTimes(1);
    });

    it("MANAGER without a mailbox -> created (today's agent.create result is unchanged)", async () => {
      const { tools, tx } = harness({ role: WorkspaceRole.MANAGER });
      const out = await tools.provisionAgent(caller(), {
        key: 'plain-agent',
        display_name: 'Plain Agent',
      });
      expect(out).toMatchObject({ status: 'created', agent: { key: 'plain-agent' } });
      expect(tx.agent.create).toHaveBeenCalledTimes(1);
    });

    it('MANAGER when agent.create is approval-gated -> pending_approval, no agent row', async () => {
      const { tools, tx } = harness({
        role: WorkspaceRole.MANAGER,
        policy: { agentCreateMode: 'APPROVAL' },
      });
      const out = await tools.provisionAgent(caller(), {
        key: 'plain-agent',
        display_name: 'Plain Agent',
      });
      expect(out).toMatchObject({
        status: 'pending_approval',
        request: { state: 'PENDING', kind: 'AGENT' },
      });
      expect(tx.agent.create).not.toHaveBeenCalled();
    });
  });

  describe('agent cap over MCP (EO-MCP-1)', () => {
    it('agent cap reached -> refused over MCP (409), no agent row', async () => {
      const { tools, tx } = harness({
        role: WorkspaceRole.OWNER,
        policy: { maxAgentsPerWorkspace: 1 },
        agentCount: 1,
      });
      await expect(
        tools.provisionAgent(caller(), { key: 'over-cap', display_name: 'Over Cap' }),
      ).rejects.toThrow(/agent limit/);
      expect(tx.agent.create).not.toHaveBeenCalled();
    });

    it('agent cap NOT reached -> created (control)', async () => {
      const { tools, tx } = harness({
        role: WorkspaceRole.OWNER,
        policy: { maxAgentsPerWorkspace: 5 },
        agentCount: 1,
      });
      const out = await tools.provisionAgent(caller(), {
        key: 'under-cap',
        display_name: 'Under Cap',
      });
      expect(out).toMatchObject({ status: 'created' });
      expect(tx.agent.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('mailbox cap over MCP provision_mailbox (EO-MCP-2)', () => {
    function mailboxHarness(
      role: WorkspaceRole,
      opts: {
        mailboxCap?: number | null;
        mailboxCount?: number;
        entitlements?: string[];
      } = {},
    ) {
      const { mailboxCap = null, mailboxCount = 0, entitlements = [] } = opts;
      const user = caller();
      (user as WithWorkspaceClaim).__entitlements = entitlements;
      const tx = {
        $executeRaw: jest.fn().mockResolvedValue(1),
        mailDomain: { findFirst: jest.fn().mockResolvedValue({ id: 'domain-1' }) },
        mailboxAccount: {
          findFirst: jest.fn().mockResolvedValue(null),
          count: jest.fn().mockResolvedValue(mailboxCount),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          create: jest.fn(async ({ data }: { data: Partial<MailboxAccount> }) =>
            mailboxRow(data.id ?? 'mb-created'),
          ),
        },
        agentMailbox: { count: jest.fn().mockResolvedValue(0) },
        agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
        provisioningPolicy: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ ...BASE_POLICY, maxMailboxesPerWorkspace: mailboxCap }),
        },
      };
      const prisma = {
        withWorkspace: jest.fn((_ws: string, _uid: string | null, fn: (t: typeof tx) => unknown) =>
          fn(tx),
        ),
      };
      const mailboxes = new MailboxAccountsService(
        prisma as unknown as PrismaService,
        { isConfigured: () => false } as never,
        {} as never,
      );
      const membership = {
        resolveWithRole: jest.fn().mockResolvedValue({ workspaceId: WS, role }),
      };
      const tools = new EmailOpsTools(
        membership as unknown as MembershipService,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        mailboxes,
        {} as never,
        {} as never,
        { isConfigured: () => false } as never,
        {} as never,
      );
      return { tools, tx, user };
    }

    it('mailbox cap reached over MCP -> refused (409), no mailbox row', async () => {
      const { tools, tx, user } = mailboxHarness(WorkspaceRole.OWNER, {
        mailboxCap: 1,
        mailboxCount: 1,
        entitlements: ['email-ops:mailbox'],
      });
      await expect(
        tools.provisionMailbox(user, { email_address: 'new@org-a.example' }),
      ).rejects.toThrow(/mailbox limit/);
      expect(tx.mailboxAccount.create).not.toHaveBeenCalled();
    });

    it('mailbox cap NOT reached over MCP -> created (control)', async () => {
      const { tools, tx, user } = mailboxHarness(WorkspaceRole.OWNER, {
        mailboxCap: 5,
        mailboxCount: 1,
        entitlements: ['email-ops:mailbox'],
      });
      const out = await tools.provisionMailbox(user, {
        email_address: 'new@org-a.example',
      });
      expect(out).toMatchObject({ status: 'created' });
      expect(tx.mailboxAccount.create).toHaveBeenCalledTimes(1);
    });
  });
});
