/**
 * AgentsService — the agent registry (autonomy dial + multi-mailbox + hierarchy).
 *
 * The system-of-record for each workspace's registered agents: identity, the
 * autonomy dial (L0/L1/L2), the mailboxes the agent may act through (the
 * AgentMailbox join — multi-mailbox), and the org-chart hierarchy. Every method
 * runs inside `withWorkspace(workspaceId, ucUid, …)` (RLS chokepoint) and scopes
 * reads by workspaceId explicitly (correct even under the pre-flip owner role).
 *
 * Invariant maintained here: an agent has at most ONE primary binding, and
 * Agent.mailboxAccountId is the denormalized cache of that primary mailbox (the
 * send-identity resolver in EmailService reads the cache). Governance actions are
 * audited into the shared AgentActionEvent log.
 */

import {
  Agent,
  AgentActionKind,
  AgentAutonomyLevel,
  AgentInboxState,
  AgentMailbox,
  MailboxAccessLevel,
  Prisma,
  WorkspaceRole,
} from '@prisma/client';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { assertUnderWorkspaceCap } from '../common/workspace-cap-guard';
import {
  agentVisibleWhere,
  isWorkspaceAdmin,
  resolveMailboxScope,
} from '../common/mailbox/mailbox-scope';
import { grantToCreator } from '../common/mailbox/member-grants';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { ProvisioningPolicyService } from '../provisioning/provisioning-policy.service';
import {
  AgentMailboxView,
  AgentView,
  BindMailboxInput,
  CreateAgentInput,
  UpdateAgentInput,
} from './agents.types';

type MailboxProjectionScope = Awaited<ReturnType<typeof resolveMailboxScope>>;

/**
 * The one outcome of a policy-gated agent create, shared by EVERY door (the REST
 * controller and the MCP provisionAgent tool) so the gates live in exactly one
 * place: a created agent, or a filed approval request (no agent row yet).
 */
export type CreateAgentOutcome =
  | { status: 'created'; agent: AgentView }
  | { status: 'pending_approval'; request: unknown };

@Injectable()
export class AgentsService {
  private readonly policy = new ProvisioningPolicyService(this.prisma);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * The ONE shared agent-create rule the REST POST and the MCP provision_agent
   * tool both run, in order:
   *   1. agent.create gate (authorize throws 403 on a hard deny);
   *   2. the higher-trust agentMailbox.edit gate when a mailbox is wired at
   *      create (so binding the send identity at create time can't bypass it);
   *   3. either gate requiring approval → file a PENDING request, create nothing;
   *   4. the per-workspace maxAgentsPerWorkspace cap (409).
   * Then the row is created. A door keeps its own response shape by mapping the
   * returned outcome.
   */
  async authorizeAndCreateAgent(
    workspaceId: string,
    ucUid: string | null,
    callerRole: WorkspaceRole,
    input: CreateAgentInput,
  ): Promise<CreateAgentOutcome> {
    const d1 = await this.policy.authorize(workspaceId, ucUid, callerRole, 'agent.create');
    const d2 = input.mailboxAccountId
      ? await this.policy.authorize(workspaceId, ucUid, callerRole, 'agentMailbox.edit')
      : 'allow';
    if (d1 === 'requires_approval' || d2 === 'requires_approval') {
      const request = await this.policy.fileRequest(workspaceId, ucUid, {
        kind: 'AGENT',
        action: 'create',
        payload: input,
        summary: `Create agent ${input.key}`,
      });
      return { status: 'pending_approval', request };
    }
    const policy = await this.policy.getEffectivePolicy(workspaceId, ucUid);
    const agent = await this.createAgent(workspaceId, ucUid, input, {
      maxAgentsPerWorkspace: policy.maxAgentsPerWorkspace,
    });
    return { status: 'created', agent };
  }

  /** The workspace's agents — active first, then alphabetical. */
  async listAgents(workspaceId: string, ucUid: string | null): Promise<AgentView[]> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      // EO-VIS-1: a member lists only the agents granted to them.
      const agents = await tx.agent.findMany({
        where: { workspaceId, ...agentVisibleWhere(scope) },
        orderBy: [{ active: 'desc' }, { displayName: 'asc' }],
      });
      return this.toViews(tx, workspaceId, agents, scope);
    });
  }

  /** How many agents the workspace has (for the policy cap). */
  async countAgents(workspaceId: string, ucUid: string | null): Promise<number> {
    return this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.agent.count({ where: { workspaceId } }),
    );
  }

  /** One agent by id (scoped to the workspace). Null → 404 at the controller. */
  async getAgent(workspaceId: string, ucUid: string | null, id: string): Promise<AgentView | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const agent = await tx.agent.findFirst({
        where: { id, workspaceId, ...agentVisibleWhere(scope) },
      });
      return agent ? this.toViewOne(tx, workspaceId, agent, scope) : null;
    });
  }

  /**
   * Register a new agent. 409 on a duplicate key or at the workspace cap; 400 on
   * a foreign mailbox. The cap (when given) is checked under a per-workspace
   * lock in the same transaction as the insert.
   */
  /**
   * EO-MASS-2: the autonomy dial is a send-safety control. The workspace default
   * (L1_APPROVE_TO_SEND) stages every send for human agent-inbox approval; only
   * L2_AUTONOMOUS_AUDIT lets an agent send externally WITHOUT that approval. A
   * creator holding only the agent.create gate must not self-escalate to it, so
   * any level above the default requires a workspace OWNER/ADMIN (create + patch).
   */
  private assertAutonomyAllowed(
    autonomyLevel: AgentAutonomyLevel | undefined,
    scope: MailboxProjectionScope,
  ): void {
    if (autonomyLevel === AgentAutonomyLevel.L2_AUTONOMOUS_AUDIT && !isWorkspaceAdmin(scope)) {
      throw new ForbiddenException(
        'Only a workspace OWNER or ADMIN may set an agent autonomy level above the workspace default (L2_AUTONOMOUS_AUDIT sends without agent-inbox approval).',
      );
    }
  }

  async createAgent(
    workspaceId: string,
    ucUid: string | null,
    input: CreateAgentInput,
    opts?: { maxAgentsPerWorkspace?: number | null },
  ): Promise<AgentView> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      await assertUnderWorkspaceCap(tx, 'agent', workspaceId, opts?.maxAgentsPerWorkspace, () =>
        tx.agent.count({ where: { workspaceId } }),
      );
      if (input.mailboxAccountId) {
        await this.assertMailboxInWorkspace(
          tx,
          workspaceId,
          input.mailboxAccountId,
          await resolveMailboxScope(tx, workspaceId, ucUid),
        );
      }
      // EO-MASS-2: gate an above-default autonomy level on OWNER/ADMIN.
      if (input.autonomyLevel !== undefined) {
        this.assertAutonomyAllowed(
          input.autonomyLevel,
          await resolveMailboxScope(tx, workspaceId, ucUid),
        );
      }

      const data: Prisma.AgentUncheckedCreateInput = {
        workspaceId,
        key: input.key,
        displayName: input.displayName,
        description: input.description ?? null,
        avatarUrl: input.avatarUrl ?? null,
        autonomyLevel: input.autonomyLevel ?? AgentAutonomyLevel.L1_APPROVE_TO_SEND,
        managerAgentKey: input.managerAgentKey ?? null,
      };
      if (input.tier) data.tier = input.tier;
      if (input.recipientPolicy != null) {
        data.recipientPolicy = input.recipientPolicy as Prisma.InputJsonValue;
      }

      let created: Agent;
      try {
        created = await tx.agent.create({ data });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new ConflictException(
            `An agent with key "${input.key}" already exists in this workspace.`,
          );
        }
        throw err;
      }

      // EO-VIS-1: the member who registers an agent may use it.
      await grantToCreator(tx, workspaceId, ucUid, { agentId: created.id });

      // The primary mailbox (if any) goes through the canonical binding path so
      // the AgentMailbox row + the mailboxAccountId cache stay in sync.
      if (input.mailboxAccountId) {
        await this.setPrimaryMailbox(tx, workspaceId, created.id, input.mailboxAccountId);
      }
      await this.recordAgentAction(
        tx,
        workspaceId,
        AgentActionKind.AGENT_CREATED,
        created.key,
        ucUid,
        null,
      );

      const fresh = await tx.agent.findFirstOrThrow({ where: { id: created.id } });
      return this.toViewOne(
        tx,
        workspaceId,
        fresh,
        await resolveMailboxScope(tx, workspaceId, ucUid),
      );
    });
  }

  /** Patch an agent (partial). Null → 404; explicit null clears a nullable field. */
  async updateAgent(
    workspaceId: string,
    ucUid: string | null,
    id: string,
    patch: UpdateAgentInput,
  ): Promise<AgentView | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const existing = await tx.agent.findFirst({
        where: {
          id,
          workspaceId,
          ...agentVisibleWhere(scope),
        },
      });
      if (!existing) return null;

      // EO-MASS-2: raising an agent above the workspace default autonomy requires
      // OWNER/ADMIN (lowering it stays open to the creator).
      if (patch.autonomyLevel !== undefined) {
        this.assertAutonomyAllowed(patch.autonomyLevel, scope);
      }

      if (patch.mailboxAccountId) {
        await this.assertMailboxInWorkspace(
          tx,
          workspaceId,
          patch.mailboxAccountId,
          await resolveMailboxScope(tx, workspaceId, ucUid),
        );
      }

      const data: Prisma.AgentUncheckedUpdateInput = {};
      if (patch.displayName !== undefined) data.displayName = patch.displayName;
      if (patch.description !== undefined) data.description = patch.description;
      if (patch.avatarUrl !== undefined) data.avatarUrl = patch.avatarUrl;
      if (patch.autonomyLevel !== undefined) data.autonomyLevel = patch.autonomyLevel;
      if (patch.tier !== undefined) data.tier = patch.tier;
      if (patch.managerAgentKey !== undefined) data.managerAgentKey = patch.managerAgentKey;
      if (patch.paused !== undefined) data.paused = patch.paused;
      if (patch.active !== undefined) data.active = patch.active;
      if (patch.recipientPolicy !== undefined) {
        data.recipientPolicy =
          patch.recipientPolicy === null
            ? Prisma.DbNull
            : (patch.recipientPolicy as Prisma.InputJsonValue);
      }
      if (Object.keys(data).length > 0) {
        await tx.agent.update({ where: { id: existing.id }, data });
      }

      // Re-point the primary mailbox through the canonical binding path.
      if (patch.mailboxAccountId !== undefined) {
        await this.setPrimaryMailbox(tx, workspaceId, existing.id, patch.mailboxAccountId);
      }

      const auditKind =
        patch.paused !== undefined && patch.paused !== existing.paused
          ? patch.paused
            ? AgentActionKind.PAUSED
            : AgentActionKind.RESUMED
          : patch.autonomyLevel !== undefined
            ? AgentActionKind.AUTONOMY_CHANGED
            : AgentActionKind.AGENT_UPDATED;
      await this.recordAgentAction(tx, workspaceId, auditKind, existing.key, ucUid, null);

      const updated = await tx.agent.findFirstOrThrow({ where: { id: existing.id } });
      return this.toViewOne(
        tx,
        workspaceId,
        updated,
        await resolveMailboxScope(tx, workspaceId, ucUid),
      );
    });
  }

  /** Toggle one agent's kill switch and record the governance event. */
  async setPaused(
    workspaceId: string,
    ucUid: string | null,
    id: string,
    paused: boolean,
  ): Promise<AgentView | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const existing = await tx.agent.findFirst({
        where: {
          id,
          workspaceId,
          ...agentVisibleWhere(await resolveMailboxScope(tx, workspaceId, ucUid)),
        },
      });
      if (!existing) return null;

      if (existing.paused !== paused) {
        await tx.agent.update({ where: { id: existing.id }, data: { paused } });
        await this.recordAgentAction(
          tx,
          workspaceId,
          paused ? AgentActionKind.PAUSED : AgentActionKind.RESUMED,
          existing.key,
          ucUid,
          paused ? 'Agent paused' : 'Agent resumed',
        );
      }

      const updated = await tx.agent.findFirstOrThrow({ where: { id: existing.id } });
      return this.toViewOne(
        tx,
        workspaceId,
        updated,
        await resolveMailboxScope(tx, workspaceId, ucUid),
      );
    });
  }

  // ── multi-mailbox bindings ──────────────────────────────────────────────

  /** Grant/raise an agent's access to a mailbox (optionally as its primary From). */
  async bindMailbox(
    workspaceId: string,
    ucUid: string | null,
    agentId: string,
    input: BindMailboxInput,
  ): Promise<AgentView | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const agent = await tx.agent.findFirst({
        where: { id: agentId, workspaceId, ...agentVisibleWhere(scope) },
      });
      if (!agent) return null;
      await this.assertMailboxInWorkspace(tx, workspaceId, input.mailboxAccountId, scope);

      const requested = input.access ?? MailboxAccessLevel.SEND;
      if (input.isPrimary) {
        // A primary mailbox must be sendable — upgrade READ → BOTH.
        const access = requested === MailboxAccessLevel.READ ? MailboxAccessLevel.BOTH : requested;
        await this.upsertBinding(tx, workspaceId, agentId, input.mailboxAccountId, access, false);
        await this.setPrimaryMailbox(tx, workspaceId, agentId, input.mailboxAccountId);
      } else {
        await this.upsertBinding(
          tx,
          workspaceId,
          agentId,
          input.mailboxAccountId,
          requested,
          false,
        );
      }
      // Safety net: enforce the one-primary + cache invariant from ANY state
      // (e.g. re-binding the current primary as non-primary must not orphan the
      // send identity). Idempotent.
      await this.reconcilePrimary(tx, workspaceId, agentId);

      await this.recordAgentAction(
        tx,
        workspaceId,
        AgentActionKind.MAILBOX_ACCESS_GRANTED,
        agent.key,
        ucUid,
        `${input.mailboxAccountId}${input.isPrimary ? ' (primary)' : ''}`,
      );
      const fresh = await tx.agent.findFirstOrThrow({ where: { id: agentId } });
      return this.toViewOne(
        tx,
        workspaceId,
        fresh,
        await resolveMailboxScope(tx, workspaceId, ucUid),
      );
    });
  }

  /** Revoke an agent's access to a mailbox. If it was primary, repoint the cache. */
  async unbindMailbox(
    workspaceId: string,
    ucUid: string | null,
    agentId: string,
    mailboxAccountId: string,
  ): Promise<AgentView | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const agent = await tx.agent.findFirst({
        where: { id: agentId, workspaceId, ...agentVisibleWhere(scope) },
      });
      if (!agent) return null;
      const binding = await tx.agentMailbox.findFirst({
        where: { workspaceId, agentId, mailboxAccountId },
      });
      if (binding) {
        await tx.agentMailbox.delete({ where: { id: binding.id } });
        // Re-establish the primary + cache invariant. Handles removing the primary
        // AND a desynced cache that pointed at this now-removed binding regardless
        // of its isPrimary flag.
        await this.reconcilePrimary(tx, workspaceId, agentId);
        await this.recordAgentAction(
          tx,
          workspaceId,
          AgentActionKind.MAILBOX_ACCESS_REVOKED,
          agent.key,
          ucUid,
          mailboxAccountId,
        );
      }
      const fresh = await tx.agent.findFirstOrThrow({ where: { id: agentId } });
      return this.toViewOne(
        tx,
        workspaceId,
        fresh,
        await resolveMailboxScope(tx, workspaceId, ucUid),
      );
    });
  }

  /** Upsert a binding's access (idempotent on (agent, mailbox)). */
  private async upsertBinding(
    tx: WorkspaceTxClient,
    workspaceId: string,
    agentId: string,
    mailboxAccountId: string,
    access: MailboxAccessLevel,
    isPrimary: boolean,
  ): Promise<void> {
    const existing = await tx.agentMailbox.findFirst({
      where: { workspaceId, agentId, mailboxAccountId },
    });
    if (existing) {
      await tx.agentMailbox.update({ where: { id: existing.id }, data: { access, isPrimary } });
    } else {
      await tx.agentMailbox.create({
        data: { workspaceId, agentId, mailboxAccountId, access, isPrimary },
      });
    }
  }

  /**
   * Make `mailboxAccountId` the agent's primary (unset other primaries, upsert a
   * sendable binding, write the cache). Null → clear all primaries + the cache.
   */
  private async setPrimaryMailbox(
    tx: WorkspaceTxClient,
    workspaceId: string,
    agentId: string,
    mailboxAccountId: string | null,
  ): Promise<void> {
    await tx.agentMailbox.updateMany({
      where: { workspaceId, agentId, isPrimary: true },
      data: { isPrimary: false },
    });
    if (mailboxAccountId) {
      const existing = await tx.agentMailbox.findFirst({
        where: { workspaceId, agentId, mailboxAccountId },
      });
      const access =
        existing && existing.access === MailboxAccessLevel.READ
          ? MailboxAccessLevel.BOTH
          : (existing?.access ?? MailboxAccessLevel.BOTH);
      await this.upsertBinding(tx, workspaceId, agentId, mailboxAccountId, access, true);
    }
    await tx.agent.update({ where: { id: agentId }, data: { mailboxAccountId } });
  }

  /**
   * Enforce the binding invariant from ANY state: at most one primary binding,
   * and Agent.mailboxAccountId (the send-identity cache resolveSendMailbox reads)
   * === that primary's mailbox, or null when no sendable binding exists. Collapses
   * stray extra primaries and promotes the oldest sendable binding when none is
   * primary. Idempotent — the safety net every bind/unbind ends with.
   */
  private async reconcilePrimary(
    tx: WorkspaceTxClient,
    workspaceId: string,
    agentId: string,
  ): Promise<void> {
    const bindings = await tx.agentMailbox.findMany({
      where: { workspaceId, agentId },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    });
    const isSendable = (a: MailboxAccessLevel) =>
      a === MailboxAccessLevel.SEND || a === MailboxAccessLevel.BOTH;
    const primaries = bindings.filter((b) => b.isPrimary);
    // Collapse any extra primaries down to the first.
    for (const extra of primaries.slice(1)) {
      await tx.agentMailbox.update({ where: { id: extra.id }, data: { isPrimary: false } });
    }
    let primary: AgentMailbox | null = primaries[0] ?? null;
    // No primary (or a non-sendable one) → promote the oldest sendable binding.
    if (!primary || !isSendable(primary.access)) {
      if (primary && !isSendable(primary.access)) {
        await tx.agentMailbox.update({ where: { id: primary.id }, data: { isPrimary: false } });
      }
      const next = bindings.find((b) => isSendable(b.access));
      if (next) {
        await tx.agentMailbox.update({ where: { id: next.id }, data: { isPrimary: true } });
        primary = { ...next, isPrimary: true };
      } else {
        primary = null;
      }
    }
    await tx.agent.update({
      where: { id: agentId },
      data: { mailboxAccountId: primary ? primary.mailboxAccountId : null },
    });
  }

  // ── view mapping ────────────────────────────────────────────────────────

  private async toViews(
    tx: WorkspaceTxClient,
    workspaceId: string,
    agents: Agent[],
    scope: MailboxProjectionScope,
  ): Promise<AgentView[]> {
    if (agents.length === 0) return [];
    const agentIds = agents.map((a) => a.id);

    const bindings = await tx.agentMailbox.findMany({
      where: { workspaceId, agentId: { in: agentIds } },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    });

    const visibleMailboxIds = scope.governed ? new Set(scope.ids) : null;
    const visibleBindings = visibleMailboxIds
      ? bindings.filter((binding) => visibleMailboxIds.has(binding.mailboxAccountId))
      : bindings;
    const mailboxIds = [
      ...new Set([
        ...visibleBindings.map((b) => b.mailboxAccountId),
        ...agents
          .map((a) => a.mailboxAccountId)
          .filter((v): v is string => !!v && (!visibleMailboxIds || visibleMailboxIds.has(v))),
      ]),
    ];
    const mailboxes = mailboxIds.length
      ? await tx.mailboxAccount.findMany({
          where: { id: { in: mailboxIds }, workspaceId },
          select: { id: true, emailAddress: true },
        })
      : [];
    const addrById = new Map(mailboxes.map((m) => [m.id, m.emailAddress]));

    const keys = agents.map((a) => a.key);
    const grouped = await tx.agentInboxItem.groupBy({
      by: ['draftedBy'],
      where: {
        workspaceId,
        state: AgentInboxState.PENDING,
        draftedBy: { in: keys },
        ...(visibleMailboxIds
          ? {
              OR: [
                { messageId: null },
                { message: { is: { mailboxAccountId: { in: [...visibleMailboxIds] } } } },
              ],
            }
          : {}),
      },
      _count: { _all: true },
    });
    const pendingByKey = new Map(grouped.map((g) => [g.draftedBy ?? '', g._count._all]));

    const bindingsByAgent = new Map<string, AgentMailbox[]>();
    for (const b of visibleBindings) {
      const list = bindingsByAgent.get(b.agentId);
      if (list) list.push(b);
      else bindingsByAgent.set(b.agentId, [b]);
    }

    return agents.map((a) =>
      this.toView(
        a,
        addrById,
        bindingsByAgent.get(a.id) ?? [],
        pendingByKey.get(a.key) ?? 0,
        visibleMailboxIds,
      ),
    );
  }

  private async toViewOne(
    tx: WorkspaceTxClient,
    workspaceId: string,
    agent: Agent,
    scope: MailboxProjectionScope,
  ): Promise<AgentView> {
    const bindings = await tx.agentMailbox.findMany({
      where: { workspaceId, agentId: agent.id },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    });
    const visibleMailboxIds = scope.governed ? new Set(scope.ids) : null;
    const visibleBindings = visibleMailboxIds
      ? bindings.filter((binding) => visibleMailboxIds.has(binding.mailboxAccountId))
      : bindings;
    const mailboxIds = [
      ...new Set([
        ...visibleBindings.map((b) => b.mailboxAccountId),
        ...(agent.mailboxAccountId &&
        (!visibleMailboxIds || visibleMailboxIds.has(agent.mailboxAccountId))
          ? [agent.mailboxAccountId]
          : []),
      ]),
    ];
    const mailboxes = mailboxIds.length
      ? await tx.mailboxAccount.findMany({
          where: { id: { in: mailboxIds }, workspaceId },
          select: { id: true, emailAddress: true },
        })
      : [];
    const addrById = new Map(mailboxes.map((m) => [m.id, m.emailAddress]));
    const pending = await tx.agentInboxItem.count({
      where: {
        workspaceId,
        state: AgentInboxState.PENDING,
        draftedBy: agent.key,
        ...(visibleMailboxIds
          ? {
              OR: [
                { messageId: null },
                { message: { is: { mailboxAccountId: { in: [...visibleMailboxIds] } } } },
              ],
            }
          : {}),
      },
    });
    return this.toView(agent, addrById, visibleBindings, pending, visibleMailboxIds);
  }

  private toView(
    agent: Agent,
    addrById: Map<string, string>,
    bindings: AgentMailbox[],
    pendingCount: number,
    visibleMailboxIds: Set<string> | null = null,
  ): AgentView {
    const visiblePrimaryMailboxId =
      agent.mailboxAccountId &&
      (!visibleMailboxIds || visibleMailboxIds.has(agent.mailboxAccountId))
        ? agent.mailboxAccountId
        : null;
    const mailboxes: AgentMailboxView[] = bindings.map((b) => ({
      mailbox_account_id: b.mailboxAccountId,
      mailbox_address: addrById.get(b.mailboxAccountId) ?? null,
      access: b.access,
      is_primary: b.isPrimary,
    }));
    return {
      id: agent.id,
      key: agent.key,
      display_name: agent.displayName,
      description: agent.description,
      avatar_url: agent.avatarUrl,
      mailbox_account_id: visiblePrimaryMailboxId,
      mailbox_address: visiblePrimaryMailboxId
        ? (addrById.get(visiblePrimaryMailboxId) ?? null)
        : null,
      mailboxes,
      autonomy_level: agent.autonomyLevel,
      recipient_policy: (agent.recipientPolicy as Record<string, unknown> | null) ?? null,
      tier: agent.tier,
      manager_agent_key: agent.managerAgentKey,
      paused: agent.paused,
      active: agent.active,
      pending_count: pendingCount,
      created_at: agent.createdAt?.toISOString() ?? null,
      updated_at: agent.updatedAt?.toISOString() ?? null,
    };
  }

  /** Append a governance row to the shared agent-mail action/audit log. */
  private async recordAgentAction(
    tx: WorkspaceTxClient,
    workspaceId: string,
    kind: AgentActionKind,
    agentKey: string | null,
    actorUcUid: string | null,
    detail: string | null,
  ): Promise<void> {
    await tx.agentActionEvent.create({
      data: { workspaceId, kind, agentKey, actorUcUid, detail },
    });
  }

  /** A clear 400 (beats a silent dangling soft-ref) when a mailbox isn't ours. */
  private async assertMailboxInWorkspace(
    tx: WorkspaceTxClient,
    workspaceId: string,
    mailboxAccountId: string,
    scope?: MailboxProjectionScope,
  ): Promise<void> {
    const mb = await tx.mailboxAccount.findFirst({
      where: { id: mailboxAccountId, workspaceId },
      select: { id: true },
    });
    // EO-VIS-1: an agent may be bound only to a mailbox the caller may use
    // (never a coworker's HUMAN mailbox through a delegate agent).
    if (!mb || (scope?.governed && !scope.ids.includes(mb.id))) {
      throw new BadRequestException(
        'mailbox_account_id does not reference a mailbox in this workspace.',
      );
    }
  }
}
