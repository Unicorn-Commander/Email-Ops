import { externalImapSendEnabled, isHumanMailSession } from '../external-imap/smtp-connection';
/**
 * Tool implementations for the Email-Ops MCP server.
 *
 * Each tool runs as the *calling user*: the controller pulls the user out of the
 * JWT and passes it in. The user carries the verified workspace claim + the
 * verified entitlement SKUs (surfaced by JwtStrategy), so the tools resolve the
 * tenant via the membership gate and re-derive the compose entitlement
 * server-side.
 *
 * THE CONTRACT (matching Customer-Ops' EmailOpsPort — its email-ops.client.ts):
 *   - list_threads_with_contact(workspace_id, contact_id)
 *       -> { threads: ThreadView[] }     (viewer-level; no dual SKU)
 *   - list_thread_messages(workspace_id, thread_id)
 *       -> { messages: MessageView[] }   (viewer-level; previews only)
 *   - compose_email(workspace_id, contact_id, to_address, to_addresses?, cc?,
 *       bcc?, reply_all?, subject, body, mode, in_reply_to_thread_id?,
 *       external_source, external_ref, from_address?, attachments?)
 *       -> MessageComposeView (plus resolved to/cc/bcc + from_address).
 *       mode='send' queues delivery; mode='draft' stages the agent-inbox
 *       approval surface. IDEMPOTENT on (workspace_id, external_source,
 *       external_ref). Requires email-ops; customer-ops too ONLY when
 *       external_source marks it a cross-app (Customer-Ops) compose.
 *
 * Plus the foundation tools (health, list_my_workspaces) and the agent-inbox
 * approval tools (list_agent_inbox, approve_agent_inbox_item,
 * reject_agent_inbox_item). All data access runs through EmailService inside the
 * RLS transaction.
 */

import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AgentInboxKind,
  AgentInboxState,
  MailboxOwnerKind,
  MessageDisposition,
  SenderPolicyKind,
  SenderPolicyScope,
  SuppressedRecipientReason,
  UiCommandKind,
  User,
  WorkspaceRole,
} from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';
import { listMyWorkspaces, MyWorkspace } from '../common/workspace/list-my-workspaces';
import {
  InboundProcessingState,
  WorkspaceProcessingState,
  inboundProcessingNote,
  inboundWorkspaceProcessingNote,
  tenancyEnabled,
} from '../common/workspace/feature-flags';
import { ucUidOf, WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { EmailService } from '../email/email.service';
import { AttachmentView, MailFolder } from '../email/email.types';
import {
  composeCallerFromUser,
  readTrustedComposeSources,
  reservedComposeRefusal,
} from '../email/reserved-compose-source';
import { checkComposeEntitlement } from '../email/entitlement';
import { AgentsService } from '../agents/agents.service';
import { EmailHealthService, isHealthOperator } from '../email-health/email-health.service';
import { ProvisioningPolicyService } from '../provisioning/provisioning-policy.service';
import { MailboxAccountsService } from '../mailbox-accounts/mailbox-accounts.service';
import { DispositionService } from '../mail-triage/disposition.service';
import { SenderPolicyService } from '../mail-triage/sender-policy.service';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';
import {
  checkCleanerEntitlement,
  checkMailboxHostingEntitlement,
} from '../connected-accounts/entitlement';
import {
  resolveComposeEntitlements,
  resolveEffectiveEntitlements,
} from '../connected-accounts/entitlement-resolver';
import {
  CleanupExecutionResult,
  CleanupPlanResult,
  ConnectedProvider,
} from '../connected-accounts/connected-accounts.types';
import { UiCommandService } from '../ui-commands/ui-commands.service';
import { MailEngineAdminPort } from '../mail-engine-admin/mail-engine-admin.port';
import { MailDomainService } from '../mail-engine-admin/mail-domain.service';
import { DEFAULT_MAILBOX_QUOTA_BYTES } from '../mail-engine-admin/mail-engine-admin.constants';
import { SchedulingService } from '../scheduling/scheduling.service';
import { AgentViewService } from '../agent-view/agent-view.service';
import { MailRulesService } from '../mail-rules/mail-rules.service';
import { MailRuleView } from '../mail-rules/mail-rules.types';
import { TrustedCorrespondentsService } from '../trusted-correspondents/trusted-correspondents.service';
import { TrustedCorrespondentView } from '../email/email.types';
import { StandingApprovalsService, StandingRequest } from '../approvals/standing-approvals.service';
import {
  assertHumanApproval,
  assertPersonSignedIn,
  isAgentPrincipal,
  PERSON_SIGN_IN_REQUIRED,
} from '../approvals/human-approval';
import { scopeSatisfies } from '../auth/pat-scope';
import { credentialIdentityOf, isReviewerCredential } from '../auth/credential-identity';

import {
  HardBounceSweepResult,
  SuppressionService,
  SuppressionView,
} from '../unsubscribe/suppression.service';
import { enforceExtraScope, PatTaggedIdentity } from './mcp-scopes';
import { currentMailboxPrincipalScope } from '../common/mailbox/mailbox-principal';

/**
 * get_attachment size cap: bytes ride the JSON-RPC response as base64 (~4/3
 * inflation), so anything over this returns an error carrying the real size
 * instead of a truncated payload the caller can't detect.
 */
export const MCP_ATTACHMENT_MAX_BYTES = 15 * 1024 * 1024;

/**
 * bulk_disposition fan-out cap: each thread is a REAL provider move (Graph /
 * Gmail call), so a 200-item batch fired all at once trips provider rate limits
 * (Graph 429s). Small and steady wins the batch.
 */
export const BULK_DISPOSITION_CONCURRENCY = 5;

/**
 * EO-COST-2b: bulk_disposition input cap. The manifest maxItems is advisory
 * (clients can ignore it), so the tool enforces it too — same 1..200 bound
 * bulkApproveAgentInboxItems uses.
 */
export const BULK_DISPOSITION_MAX_THREADS = 200;

/** One answer for "not yours, or not there": no probing across credentials. */
const NOT_OWN_DRAFT = 'agent-inbox draft not found for this credential and reference';

/**
 * Approve / reject / bulk-approve over MCP: a PAT holding agent-inbox:approve
 * keeps its scoped path; any other agent principal (client-credentials token,
 * federation actor, PAT without the scope) is refused. A non-agent credential
 * needs positive human evidence (same as REST); absence of a marker is not enough.
 */
function requireApproverCredential(user: User): void {
  if (!isAgentPrincipal(user)) {
    assertPersonSignedIn(user);
    return;
  }
  const pat = (user as any).__patAuth;
  const isPlainPat =
    !!pat && !(user as any).__isFederationActor && !(user as any).__isFederationAuth;
  if (isPlainPat && scopeSatisfies(pat.scopes ?? [], 'agent-inbox:approve')) return;
  throw new ForbiddenException(PERSON_SIGN_IN_REQUIRED);
}

export class EmailOpsTools {
  constructor(
    private readonly membership: MembershipService,
    private readonly email: EmailService,
    private readonly agents: AgentsService,
    private readonly emailHealthService: EmailHealthService,
    private readonly policy: ProvisioningPolicyService,
    private readonly mailboxes: MailboxAccountsService,
    private readonly disposition: DispositionService,
    private readonly senderPolicy: SenderPolicyService,
    private readonly admin: MailEngineAdminPort,
    private readonly mailDomains: MailDomainService,
    private readonly standing?: StandingApprovalsService,
    private readonly suppressions?: SuppressionService,
  ) {}

  /** Health/info — safe for any authenticated caller. */
  health(): {
    status: string;
    service: string;
    tenancyEnabled: boolean;
    time: string;
  } {
    return {
      status: 'ok',
      service: 'email-ops',
      tenancyEnabled: tenancyEnabled(),
      time: new Date().toISOString(),
    };
  }

  /** The caller's active workspaces (membership-gated; empty when none). */
  async listMyWorkspaces(user: User): Promise<{ workspaces: MyWorkspace[]; count: number }> {
    const workspaces = await listMyWorkspaces(this.membership, user);
    return { workspaces, count: workspaces.length };
  }

  // ── Conversational provisioning (write) ────────────────────────────────
  // These run AS the calling user: the role is re-derived server-side and the
  // workspace provisioning policy is enforced exactly as on the REST path — so an
  // agent acting for the user can provision only up to that user's permission
  // (allow → apply; approval-gated → file a request a human approves; else 403).

  /** Provision a mailbox by talking to an agent (policy-gated; may queue for approval). */
  async provisionMailbox(
    user: User,
    args: {
      workspace_id?: string;
      email_address: string;
      display_name?: string;
      owner_kind?: string;
      owner_key?: string;
      /** When true, the new mailbox becomes the workspace default (same path as REST create). */
      is_default?: boolean;
    },
  ): Promise<{ status: string; mailbox?: unknown; request?: unknown }> {
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    const { workspaceId, role } = await this.membership.resolveWithRole(
      user,
      args.workspace_id ?? (user as WithWorkspaceClaim).__workspaceClaim ?? null,
    );
    this.mailboxes.assertValidAddress(args.email_address);
    const ownerKind = (args.owner_kind ?? 'SHARED') as MailboxOwnerKind;
    const action =
      ownerKind === MailboxOwnerKind.AGENT ? 'agentMailbox.create' : 'humanMailbox.create';
    const isSelfOwnMailbox =
      ownerKind === MailboxOwnerKind.HUMAN && !!ucUid && args.owner_key === ucUid;
    const input = {
      emailAddress: args.email_address,
      displayName: args.display_name ?? null,
      ownerKind,
      ownerKey: args.owner_key ?? null,
      // Absent leaves createMailbox's first-mailbox rule. An explicit boolean
      // rides the same transactional demotion as POST/PATCH /mailboxes.
      ...(args.is_default !== undefined ? { isDefault: args.is_default } : {}),
    };
    // Commercial gate: hosting a mailbox on our own mail server is the metered
    // add-on (`email-ops:mailbox`). Checked BEFORE the provisioning-policy
    // decision so an unentitled caller is refused outright rather than filing an
    // approval request an admin could never legitimately grant. Connecting an
    // existing Gmail/Outlook account goes through a different path and stays
    // bundled — no hosting cost, no gate.
    const currentHostedMailboxes = await this.mailboxes.countHostedMailboxes(workspaceId, ucUid);
    const effective = await resolveEffectiveEntitlements(user as WithWorkspaceClaim, workspaceId, {
      currentHostedMailboxes,
    });
    const hosting = checkMailboxHostingEntitlement(effective.entitlements, workspaceId, undefined, {
      currentHostedMailboxes,
      mailboxLimit: effective.mailboxLimit,
    });
    if (!hosting.allowed) {
      throw new ForbiddenException(hosting.reason);
    }

    // The SAME shared rule the REST POST runs: the kind gate, the approval queue,
    // and the per-workspace maxMailboxesPerWorkspace cap (409). The MCP door keeps
    // its own response shape.
    const outcome = await this.mailboxes.authorizeAndCreateMailbox(
      workspaceId,
      ucUid,
      role,
      action,
      input,
      { isSelfOwnMailbox },
    );
    return outcome.status === 'pending_approval'
      ? { status: 'pending_approval', request: outcome.request }
      : { status: 'created', mailbox: outcome.mailbox };
  }

  /** Provision an agent by talking to an agent (policy-gated; may queue for approval). */
  async provisionAgent(
    user: User,
    args: {
      workspace_id?: string;
      key: string;
      display_name: string;
      description?: string;
      autonomy_level?: string;
      tier?: string;
      manager_agent_key?: string;
      mailbox_account_id?: string;
    },
  ): Promise<{ status: string; agent?: unknown; request?: unknown }> {
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    const { workspaceId, role } = await this.membership.resolveWithRole(
      user,
      args.workspace_id ?? (user as WithWorkspaceClaim).__workspaceClaim ?? null,
    );
    const input = {
      key: args.key,
      displayName: args.display_name,
      description: args.description ?? null,
      mailboxAccountId: args.mailbox_account_id ?? null,
      autonomyLevel: args.autonomy_level as never,
      tier: args.tier as never,
      managerAgentKey: args.manager_agent_key ?? null,
    };
    // The SAME shared rule the REST POST runs: agent.create gate, the higher-trust
    // agentMailbox.edit gate when a mailbox is wired at create (so a MANAGER can't
    // stand up an agent already bound to a send mailbox), the approval queue, and
    // the per-workspace agent cap. The MCP door keeps its own response shape.
    const outcome = await this.agents.authorizeAndCreateAgent(workspaceId, ucUid, role, input);
    return outcome.status === 'pending_approval'
      ? { status: 'pending_approval', request: outcome.request }
      : { status: 'created', agent: outcome.agent };
  }

  // ── Mail triage (write; runs AS the user, member-level) ─────────────────
  // The agent-driven analogue of the human triage UI: an agent on a loop can
  // archive/trash a thread or route junk to Spam, and block/trust senders — only
  // within a workspace the calling user is a member of.

  /** Move a thread to a folder (INBOX/ARCHIVE/TRASH/SPAM) — the REAL move, not just the overlay. */
  async setDisposition(
    user: User,
    args: { workspace_id?: string; thread_id: string; disposition: string },
  ): Promise<{ status: string; disposition?: unknown; reason?: string }> {
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    const workspaceId = await this.resolve(user, args.workspace_id);
    // Through EmailService.applyThreadDisposition — the SAME move-then-overlay
    // path the REST triage routes use (James JMAP for sovereign boxes, the
    // provider port for Gmail/M365) — NOT the overlay-only DispositionService.
    // An overlay row alone is invisible to external mailbox reads, so reporting
    // it as success was a false green (the live-fire M365 TRASH bug).
    const view = await this.email.applyThreadDisposition(
      workspaceId,
      ucUid,
      args.thread_id,
      args.disposition as MessageDisposition,
      { agentKey: null },
    );
    // ok = the provider really moved it, OR the overlay is view-effective (a
    // sovereign-lane thread — including the engine-briefly-dormant degrade case).
    if (!view.moved && !view.viewEffective) {
      return { status: 'failed', reason: 'provider_move_failed', disposition: view };
    }
    return { status: 'ok', disposition: view };
  }

  /**
   * Block or allow (trust) a sender — exact address or whole domain. The
   * workspace's processing state is read BEFORE the write, like the rule
   * tools: if the read fails, the rule is not written either.
   */
  async setSenderPolicy(
    user: User,
    args: { workspace_id?: string; scope?: string; pattern: string; kind: string; reason?: string },
  ): Promise<{
    status: string;
    sender_policy: unknown;
    processing: WorkspaceProcessingState;
    processing_note: string;
  }> {
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    const workspaceId = await this.resolve(user, args.workspace_id);
    const processing = await this.senderPolicy.blockingProcessing(workspaceId, ucUid);
    const rule = await this.senderPolicy.set(workspaceId, ucUid, {
      scope: (args.scope ?? 'ADDRESS') as SenderPolicyScope,
      pattern: args.pattern,
      kind: args.kind as SenderPolicyKind,
      reason: args.reason ?? null,
    });
    return {
      status: 'ok',
      sender_policy: rule,
      processing,
      processing_note: inboundWorkspaceProcessingNote(processing),
    };
  }

  // ── Email-steward tools (observability for a Mail-Ops agent) ───────────

  /** The email-ops health + setup report (engine, mailboxes, queue, agents). */
  async emailHealth(user: User, args: { workspace_id?: string }): Promise<unknown> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    // EO-OPERATOR-HINT-1: a steward renders this report to a human, so the
    // same operator allow-list gates the env-setting wording here as on the
    // REST dashboard; a non-operator's report reads customer-plain everywhere.
    return this.emailHealthService.getReport(workspaceId, ucUidOf(user as WithWorkspaceClaim), {
      operatorView: isHealthOperator(user?.email),
    });
  }

  /** The registered agent fleet (the registry: keys, autonomy, mailboxes). */
  async listAgents(
    user: User,
    args: { workspace_id?: string },
  ): Promise<{ agents: unknown[]; count: number }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const items = await this.agents.listAgents(workspaceId, ucUidOf(user as WithWorkspaceClaim));
    return { agents: items, count: items.length };
  }

  private assertCanPauseAgent(role: WorkspaceRole): void {
    if (role !== WorkspaceRole.OWNER && role !== WorkspaceRole.ADMIN) {
      throw new ForbiddenException('Only a workspace OWNER or ADMIN can pause or resume agents.');
    }
  }

  async pauseAgent(
    user: User,
    args: { workspace_id?: string; agent_id: string },
  ): Promise<{ ok: boolean; agent?: unknown; reason?: string }> {
    const { workspaceId, role } = await this.membership.resolveWithRole(user, args.workspace_id);
    this.assertCanPauseAgent(role);
    const agent = await this.agents.setPaused(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.agent_id,
      true,
    );
    if (!agent) return { ok: false, reason: 'agent not found in this workspace' };
    return { ok: true, agent };
  }

  async resumeAgent(
    user: User,
    args: { workspace_id?: string; agent_id: string },
  ): Promise<{ ok: boolean; agent?: unknown; reason?: string }> {
    const { workspaceId, role } = await this.membership.resolveWithRole(user, args.workspace_id);
    this.assertCanPauseAgent(role);
    const agent = await this.agents.setPaused(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.agent_id,
      false,
    );
    if (!agent) return { ok: false, reason: 'agent not found in this workspace' };
    return { ok: true, agent };
  }

  // ── EmailOpsPort contract tools ────────────────────────────────────────

  async listThreadsWithContact(
    user: User,
    args: { workspace_id?: string; contact_id: string },
  ): Promise<{ threads: unknown[]; engine_unavailable?: true }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const res = await this.email.listThreadsWithContact(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.contact_id,
    );
    // EO-SWALLOWED-EMPTY-FIX-1 (F5): when the live engine read FAILED the list
    // is SoR-only — tell the agent instead of silently answering 200 with a
    // merged list missing every engine-held thread. Success shape unchanged.
    return res.engineUnavailable
      ? { threads: res.threads, engine_unavailable: true }
      : { threads: res.threads };
  }

  async listThreadMessages(
    user: User,
    args: { workspace_id?: string; thread_id: string; mailbox_id?: string },
  ): Promise<{ messages: unknown[] }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const messages = await this.email.listThreadMessages(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.thread_id,
      args.mailbox_id,
    );
    this.assertThreadMailbox(args.mailbox_id, messages);
    return { messages };
  }

  async composeEmail(
    user: User,
    args: {
      workspace_id?: string;
      contact_id?: string;
      to_address?: string;
      to_addresses?: string[];
      cc?: string[];
      bcc?: string[];
      reply_all?: boolean;
      subject: string;
      body: string;
      mode?: 'send' | 'draft';
      in_reply_to_thread_id?: string;
      external_source: string;
      external_ref: string;
      from_address?: string;
      send_at?: string;
      kit_id?: string;
      // EO-APPROVAL-NOTE-1: an approver-only note for the human reviewing a
      // mode=draft staging. Never sent to the recipient; refused (400) with
      // mode=send or when omitted mode (which defaults to send).
      approval_note?: string;
      attachments?: {
        documentId?: string;
        document_id?: string;
        blobId?: string;
        blob_id?: string;
        filename?: string;
        name?: string;
        contentType?: string;
        content_type?: string;
        type?: string;
        contentBase64?: string;
        content_base64?: string;
        size?: number;
      }[];
    },
  ): Promise<unknown> {
    const workspaceId = await this.resolve(user, args.workspace_id);

    // NOTE: mode defaults to 'send' when omitted — an omitted mode is a SEND,
    // so the send-scope gate below must key off this same resolved value.
    const mode: 'send' | 'draft' = args.mode === 'draft' ? 'draft' : 'send';

    // Staging a draft costs mail:write (the tool's static scope). Putting mail
    // on the wire costs agent-inbox:approve — the same authority a human spends
    // approving a queued draft. This keeps the agent inbox a real choke point:
    // a draft-only agent can fill the queue but can never drain it.
    if (mode === 'send') {
      enforceExtraScope(
        user as PatTaggedIdentity,
        'agent-inbox:approve',
        "compose_email(mode='send')",
      );
    }

    // Defense-in-depth: re-derive the entitlement gate server-side off the
    // verified token. A federated call can never bypass the boundary. The
    // external_source decides whether the CROSS-APP dual-SKU rule applies — a
    // person sending their own mail needs only email-ops.
    const gate = checkComposeEntitlement(
      await resolveComposeEntitlements(user as WithWorkspaceClaim, workspaceId, this.membership),
      workspaceId,
      undefined,
      args.external_source,
    );
    if (!gate.allowed) {
      throw new ForbiddenException(gate.reason);
    }

    // Reserved first-party sources are not a caller-supplied capability. The
    // human web lane is REST (the server sets email-ops-client). On MCP only the
    // federation actor whose id equals the source may name it. humanWebSession
    // is false here so a human token on MCP cannot borrow the web client's source.
    const caller = composeCallerFromUser(user);
    const reservedRefusal = reservedComposeRefusal(
      args.external_source,
      caller,
      false,
      readTrustedComposeSources(),
    );
    if (reservedRefusal) throw new ForbiddenException(reservedRefusal);

    // Provenance for a reserved source is the verified federation actor, never
    // args alone. A non-reserved source stays the caller's agent key so the
    // autonomy matrix still runs. Do not stamp a federation actor onto a
    // different source — that would make the actor the trusted agent key.
    const verifiedSource =
      caller.kind === 'federation' && caller.actor === args.external_source
        ? caller.actor
        : args.external_source;

    return this.email.composeEmail(workspaceId, ucUidOf(user as WithWorkspaceClaim), {
      contactId: args.contact_id ?? null,
      toAddress: args.to_address ?? args.to_addresses?.[0] ?? '',
      toAddresses: args.to_addresses,
      cc: args.cc,
      bcc: args.bcc,
      replyAll: args.reply_all === true,
      subject: args.subject,
      body: args.body,
      mode,
      inReplyToThreadId: args.in_reply_to_thread_id ?? null,
      // From the VERIFIED credential, never from args: the one identity that
      // may later withdraw the draft (withdraw_agent_inbox_draft).
      stagedByCredential: credentialIdentityOf(user),

      externalSource: verifiedSource,
      externalRef: args.external_ref,
      draftedBy: verifiedSource,
      composeCaller: caller,
      // Explicit send identity. The service resolves it through the routing rule
      // (Graph for M365, James for the sovereign domains) and applies the SAME
      // send-as authorization as the web client: a HUMAN mailbox may only be used
      // by its owner, SHARED by any member, an AGENT mailbox never. An address the
      // workspace does not serve is REFUSED, not silently swapped for the default.
      fromAddress: args.from_address ?? null,
      sendAt: args.send_at ? new Date(args.send_at) : null,
      kitId: args.kit_id ?? null,
      // EO-APPROVAL-NOTE-1: the approver-only note; the service validates it
      // (mode=draft only, <= 1000 chars) and stores it on the inbox item.
      approvalNote: args.approval_note ?? null,
      attachments: args.attachments,
    });
  }

  // ── Mail read plane (agent list/search/read + read-state/bulk triage) ──
  // The agents' READ surface over their OWN mailboxes — thin wrappers over the
  // EXACT EmailService/DispositionService methods the human mail BFF
  // (mail.controller.ts) uses, so there is ONE implementation, ONE RLS path, and
  // the SAME degrade-clean contract (reads → [] when the engine is dormant, never
  // a 500). Reads are member-level (resolve-and-authorize the workspace); set_read
  // + bulk_disposition are member-level writes. Mailbox visibility is resolved
  // once by EmailService's membership scope; the legacy HUMAN-owner fence still
  // protects direct service callers that have no membership row.

  /** List a mailbox's threads for a folder — or the UNIFIED inbox when no mailbox_id. */
  async listThreads(
    user: User,
    args: {
      workspace_id?: string;
      mailbox_id?: string;
      mailbox_address?: string;
      folder?: string;
      q?: string;
      limit?: number;
      offset?: number;
    },
  ): Promise<{ threads: unknown[]; count: number; folder: MailFolder }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    const folder = (args.folder ?? 'inbox') as MailFolder;
    const q = args.q?.trim() ? args.q : null;
    const mailboxId = args.mailbox_id
      ? args.mailbox_id
      : args.mailbox_address
        ? await this.email.resolveMailboxIdForCaller(
            workspaceId,
            ucUid,
            undefined,
            args.mailbox_address,
          )
        : undefined;
    const threads = mailboxId
      ? await this.email.listMailboxInbox(
          workspaceId,
          ucUid,
          mailboxId,
          args.limit,
          folder,
          q,
          args.offset,
        )
      : await this.email.listAggregateInbox(workspaceId, ucUid, folder, args.limit, q, args.offset);
    return { threads, count: threads.length, folder };
  }

  private assertThreadMailbox(mailboxId: string | undefined, messages: unknown[]) {
    if (!mailboxId && messages.length === 0) {
      throw new BadRequestException(
        'Thread not found in the default mailbox. Pass mailbox_id from search_mail or list_threads; external Gmail/Microsoft threads require their source mailbox.',
      );
    }
  }

  /** Full thread messages WITH bodies (name a mailbox → live engine detail / external provider). */
  async getThread(
    user: User,
    args: { workspace_id?: string; thread_id: string; mailbox_id?: string },
  ): Promise<{ messages: unknown[]; count: number }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const messages = await this.email.listThreadMessages(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.thread_id,
      args.mailbox_id,
    );
    this.assertThreadMailbox(args.mailbox_id, messages);
    return { messages, count: messages.length };
  }

  /**
   * ATTACHMENT BYTES: fetch one attachment's content (base64) by the blob_id
   * get_thread returned — the missing half of the read surface (metadata came
   * with the thread; nothing served the bytes). Same lane as the mail BFF's
   * GET .../blobs/:blobId: EmailService.downloadAttachment resolves the mailbox
   * (owner fence intact) and routes sovereign blob-store vs external composite
   * `${messageId}::${attachmentId}` ids. Read-only / member-level. Capped at
   * MCP_ATTACHMENT_MAX_BYTES — an oversized blob returns an error WITH the size
   * (never truncated bytes).
   */
  async getAttachment(
    user: User,
    args: { workspace_id?: string; mailbox_id: string; blob_id: string; thread_id?: string },
  ): Promise<
    | { name: string; mime_type: string | null; size: number; content_base64: string }
    | { error: string; size: number; max_bytes: number }
  > {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    const blob = await this.email.downloadAttachment(
      workspaceId,
      ucUid,
      args.mailbox_id,
      args.blob_id,
      MCP_ATTACHMENT_MAX_BYTES,
    );
    if (!blob) {
      throw new NotFoundException(
        'Attachment not found: check mailbox_id + blob_id (use the blob_id from get_thread), or the mail engine cannot serve it.',
      );
    }
    // EO-UP-1: the engine refused on size metadata before buffering the bytes.
    if (blob.tooBig) {
      const size = blob.size ?? 0;
      return {
        error: `attachment is ${size} bytes, over the ${MCP_ATTACHMENT_MAX_BYTES}-byte tool cap — download it via the mail UI instead`,
        size,
        max_bytes: MCP_ATTACHMENT_MAX_BYTES,
      };
    }
    if (blob.data.length > MCP_ATTACHMENT_MAX_BYTES) {
      return {
        error: `attachment is ${blob.data.length} bytes, over the ${MCP_ATTACHMENT_MAX_BYTES}-byte tool cap — download it via the mail UI instead`,
        size: blob.data.length,
        max_bytes: MCP_ATTACHMENT_MAX_BYTES,
      };
    }
    let name = blob.filename?.trim() || null;
    let mime = blob.contentType?.trim() || null;
    const genericMime = mime?.toLowerCase() === 'application/octet-stream';
    if ((!name || !mime || genericMime) && args.thread_id) {
      // Backfill name/mime from thread metadata (Gmail's attachments.get and the
      // James blob store return bytes only; James may also report the requested
      // octet-stream content type for a numbered MIME part. Best-effort: a failed lookup never
      // fails the fetch — the bytes are already in hand. ⚠️Gmail attachment ids
      // are NOT stable across fetches, so a fresh thread read can return a
      // DIFFERENT composite blob_id for the same attachment — match exact id
      // first, then fall back within the same message: sole attachment, else a
      // unique byte-size match.
      try {
        const messages = (await this.email.listThreadMessages(
          workspaceId,
          ucUid,
          args.thread_id,
          args.mailbox_id,
        )) as { id?: string; attachments?: AttachmentView[] }[];
        const sep = args.blob_id.indexOf('::');
        const messageId = sep > 0 ? args.blob_id.slice(0, sep) : null;
        let att =
          messages.flatMap((m) => m.attachments ?? []).find((a) => a.blob_id === args.blob_id) ??
          null;
        if (!att && messageId) {
          const inMessage = messages.find((m) => m.id === messageId)?.attachments ?? [];
          if (inMessage.length === 1) att = inMessage[0];
          else {
            const bySize = inMessage.filter((a) => a.size === blob.data.length);
            if (bySize.length === 1) att = bySize[0];
          }
        }
        if (att) {
          name = name ?? (att.name?.trim() || null);
          mime = !mime || genericMime ? att.type?.trim() || mime : mime;
        }
      } catch {
        // metadata backfill is optional — keep the bytes
      }
    }
    return {
      name: name ?? 'attachment',
      mime_type: mime,
      size: blob.data.length,
      content_base64: blob.data.toString('base64'),
    };
  }

  /** Full-text search over a mailbox (or the unified inbox), reusing the engine's `q` path. */
  async searchMail(
    user: User,
    args: {
      workspace_id?: string;
      mailbox_id?: string;
      mailbox_address?: string;
      q: string;
      folder?: string;
      limit?: number;
      offset?: number;
    },
  ): Promise<{
    threads: unknown[];
    count: number;
    q: string;
    search_supported: boolean;
    has_more: boolean;
    next_page_token: string | null;
  }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    const folder = (args.folder ?? 'inbox') as MailFolder;
    const mailboxId = args.mailbox_id
      ? args.mailbox_id
      : args.mailbox_address
        ? await this.email.resolveMailboxIdForCaller(
            workspaceId,
            ucUid,
            undefined,
            args.mailbox_address,
          )
        : undefined;
    if (mailboxId) {
      const page = await this.email.listMailboxInboxPage(
        workspaceId,
        ucUid,
        mailboxId,
        args.limit,
        folder,
        args.q,
        args.offset,
      );
      // HONEST capability signal: when a connected provider can't express this
      // query, search_supported is false and threads:[] means "couldn't filter",
      // NOT "no matches" — the agent must not read an empty result as authoritative.
      return {
        threads: page.threads,
        count: page.threads.length,
        q: args.q,
        search_supported: page.searchSupported,
        has_more: page.hasMore,
        next_page_token: page.nextPageToken,
      };
    }
    const agg = await this.email.listAggregateInboxPage(
      workspaceId,
      ucUid,
      folder,
      args.limit,
      args.q,
      args.offset,
    );
    return {
      threads: agg.threads,
      count: agg.threads.length,
      q: args.q,
      // Aggregate: false if ANY searched mailbox couldn't honour the filter.
      search_supported: agg.searchSupported,
      has_more: agg.hasMore,
      next_page_token: null,
    };
  }

  /** Mark a thread read/unread — per-mailbox when mailbox_id is given, else across the workspace. */
  async setRead(
    user: User,
    args: { workspace_id?: string; thread_id: string; read: boolean; mailbox_id?: string },
  ): Promise<{ thread_id: string; read: boolean; updated: boolean }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    if (args.mailbox_id) {
      return this.email.setThreadReadState(
        workspaceId,
        ucUid,
        args.mailbox_id,
        args.thread_id,
        args.read,
      );
    }
    const updated = await this.email.setThreadReadAcrossMailboxes(
      workspaceId,
      ucUid,
      args.thread_id,
      args.read,
    );
    return { thread_id: args.thread_id, read: args.read, updated };
  }

  /** Bulk-triage a SET of threads into a folder — REAL provider moves, honest failed[]. */
  async bulkDisposition(
    user: User,
    args: { workspace_id?: string; thread_ids: string[]; disposition: string },
  ): Promise<{ succeeded: string[]; failed: string[] }> {
    if (
      !Array.isArray(args.thread_ids) ||
      args.thread_ids.length < 1 ||
      args.thread_ids.length > BULK_DISPOSITION_MAX_THREADS
    ) {
      throw new BadRequestException('thread_ids must contain between 1 and 200 items.');
    }
    const workspaceId = await this.resolve(user, args.workspace_id);
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    const target = args.disposition as MessageDisposition;
    const succeeded: string[] = [];
    const failed: string[] = [];
    // Each thread goes through EmailService.applyThreadDisposition — the real
    // move-then-overlay path (James for sovereign, Gmail/M365 provider verbs for
    // external). Per-thread isolation (allSettled semantics: one rejection never
    // fails the batch), fanned out at most BULK_DISPOSITION_CONCURRENCY at a time
    // so a 200-item batch doesn't trip Graph/Gmail rate limits (429s).
    const results = new Array<{ moved: boolean; viewEffective: boolean } | null>(
      args.thread_ids.length,
    ).fill(null);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < args.thread_ids.length) {
        const i = next++;
        try {
          results[i] = await this.email.applyThreadDisposition(
            workspaceId,
            ucUid,
            args.thread_ids[i],
            target,
            { agentKey: null },
          );
        } catch {
          results[i] = null; // isolated failure — the other threads keep going
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(BULK_DISPOSITION_CONCURRENCY, args.thread_ids.length) },
        worker,
      ),
    );
    results.forEach((r, i) => {
      const id = args.thread_ids[i];
      // succeeded = the move really happened OR the overlay is view-effective
      // (sovereign lane); anything else is an honest failure, never a fake green.
      if (r && (r.moved || r.viewEffective)) succeeded.push(id);
      else failed.push(id);
    });
    return { succeeded, failed };
  }

  // ── custom folders / labels (per-mailbox, James JMAP) ──────────────────
  // Thin wrappers over the SAME EmailService folder methods the human mail BFF
  // uses — one RLS path, degrade-clean. A folder is a per-mailbox object, so
  // every tool takes a mailbox_id.

  /** List a mailbox's folders (system role + custom) — the agent's folder rail. */
  async listFolders(
    user: User,
    args: { workspace_id?: string; mailbox_id: string },
  ): Promise<{ folders: unknown[]; count: number; status?: string }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const res = await this.email.listMailboxFolders(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.mailbox_id,
    );
    return { folders: res.folders, count: res.folders.length, status: res.status };
  }

  /** Create a custom folder (optionally nested under parent_id). */
  async createFolder(
    user: User,
    args: { workspace_id?: string; mailbox_id: string; name: string; parent_id?: string },
  ): Promise<{ id: string | null; created: boolean }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const created = await this.email.createMailboxFolder(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.mailbox_id,
      args.name,
      args.parent_id?.trim() || null,
    );
    if (!created) {
      throw new ServiceUnavailableException(
        'The mail engine cannot create folders for this mailbox right now.',
      );
    }
    return { id: created.id, created: true };
  }

  /** Rename a custom folder. */
  async renameFolder(
    user: User,
    args: { workspace_id?: string; mailbox_id: string; folder_id: string; name: string },
  ): Promise<{ updated: boolean }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    return this.email.renameMailboxFolder(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.mailbox_id,
      args.folder_id,
      args.name,
    );
  }

  /** Delete a CUSTOM folder — a system/role folder is refused (deleted:false). */
  async deleteFolder(
    user: User,
    args: { workspace_id?: string; mailbox_id: string; folder_id: string },
  ): Promise<{ deleted: boolean }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    return this.email.deleteMailboxFolder(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.mailbox_id,
      args.folder_id,
    );
  }

  /** Move a thread INTO a custom folder (by folder_id). Member-level write. */
  async moveToFolder(
    user: User,
    args: { workspace_id?: string; mailbox_id: string; thread_id: string; folder_id: string },
  ): Promise<{ moved: boolean }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    return this.email.moveThreadToCustomFolder(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.mailbox_id,
      args.thread_id,
      args.folder_id,
    );
  }

  // ── agent-inbox approval tools ─────────────────────────────────────────

  async listAgentInbox(
    user: User,
    args: {
      workspace_id?: string;
      state?: 'pending' | 'approved' | 'rejected' | 'withdrawn';
      message_ids?: string[];
      external_source?: string;
    },
  ): Promise<{ items: unknown[]; count: number }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const state = this.inboxState(args.state);
    const items = await this.email.listAgentInbox(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      state,
      { messageIds: args.message_ids, externalSource: args.external_source },
    );
    const count =
      args.message_ids === undefined &&
      args.external_source === undefined &&
      (!args.state || args.state === 'pending')
        ? await (typeof (this.email as any).countAgentInboxPending === 'function'
            ? this.email.countAgentInboxPending(workspaceId, ucUidOf(user as WithWorkspaceClaim))
            : Promise.resolve(items.length))
        : items.length;
    return { items, count };
  }

  async approveAgentInboxItem(
    user: User,
    args: {
      workspace_id?: string;
      item_id: string;
      note?: string;
      body?: string;
      factual_correction?: boolean;
      trust_recipients?: boolean;
    },
  ): Promise<unknown> {
    const workspaceId = await this.membership.assertCanReviewInbox(user, args.workspace_id);
    requireApproverCredential(user);
    const agentPrincipal =
      isAgentPrincipal(user) || (externalImapSendEnabled(workspaceId) && !isHumanMailSession(user));
    if (args.body !== undefined && agentPrincipal) {
      return { ok: false, reason: 'only a human approver can edit the body' };
    }
    const { role } = await this.membership.resolveWithRole(user, args.workspace_id);
    // Gate BY KIND (mirrors the REST approve): peek first so a missing/foreign
    // id reads as not-found before any entitlement verdict. Approving an EMAIL
    // draft is the human-in-the-loop SEND → the dual-SKU compose gate; approving
    // a CLEANUP item merely runs a cleaner batch → the cleaner SKU only.
    const kind = await this.email.peekAgentInboxKind(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.item_id,
    );
    if (kind === null) return { ok: false, reason: 'agent-inbox item not found in this workspace' };
    const effective = await resolveEffectiveEntitlements(user as WithWorkspaceClaim, workspaceId);
    const gate =
      kind === AgentInboxKind.CLEANUP
        ? checkCleanerEntitlement(effective.entitlements, workspaceId)
        : kind === AgentInboxKind.NOTICE
          ? { allowed: true as const, reason: '' }
          : checkComposeEntitlement(
              await resolveComposeEntitlements(
                user as WithWorkspaceClaim,
                workspaceId,
                this.membership,
              ),
              workspaceId,
            );
    if (!gate.allowed) {
      throw new ForbiddenException(gate.reason);
    }
    const res = await this.email.approveAgentInboxItem(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.item_id,
      {
        note: args.note ?? null,
        trustRecipients: args.trust_recipients,
        agentPrincipal,
        reviewerRole: role,
        ...(args.factual_correction === undefined
          ? {}
          : { factualCorrection: args.factual_correction }),
        ...(args.body === undefined ? {} : { approvedBody: args.body }),
      },
    );
    if (!res) return { ok: false, reason: 'agent-inbox item not found in this workspace' };
    return { ok: true, ...res };
  }

  async bulkApproveAgentInboxItems(
    user: User,
    args: {
      workspace_id?: string;
      item_ids: string[];
      note?: string;
      factual_correction?: boolean;
      trust_recipients?: boolean;
    },
  ): Promise<unknown> {
    if (!Array.isArray(args.item_ids) || args.item_ids.length < 1 || args.item_ids.length > 200) {
      throw new BadRequestException('item_ids must contain between 1 and 200 items.');
    }
    const workspaceId = await this.membership.assertCanReviewInbox(user, args.workspace_id);
    requireApproverCredential(user);
    const agentPrincipal =
      isAgentPrincipal(user) || (externalImapSendEnabled(workspaceId) && !isHumanMailSession(user));
    const { role } = await this.membership.resolveWithRole(user, args.workspace_id);
    const uid = ucUidOf(user as WithWorkspaceClaim);
    const kinds = await Promise.all(
      args.item_ids.map((itemId) => this.email.peekAgentInboxKind(workspaceId, uid, itemId)),
    );
    const effective = await resolveEffectiveEntitlements(user as WithWorkspaceClaim, workspaceId);
    for (const kind of kinds) {
      if (kind === null) continue;
      const gate =
        kind === AgentInboxKind.CLEANUP
          ? checkCleanerEntitlement(effective.entitlements, workspaceId)
          : kind === AgentInboxKind.NOTICE
            ? { allowed: true as const, reason: '' }
            : checkComposeEntitlement(
                await resolveComposeEntitlements(
                  user as WithWorkspaceClaim,
                  workspaceId,
                  this.membership,
                ),
                workspaceId,
              );
      if (!gate.allowed) throw new ForbiddenException(gate.reason);
    }
    return this.email.bulkApproveAgentInboxItems(
      workspaceId,
      uid,
      args.item_ids,
      args.note ?? null,
      args.trust_recipients,
      agentPrincipal,
      role,
      ...(args.factual_correction === undefined ? [] : [args.factual_correction]),
    );
  }

  async rejectAgentInboxItem(
    user: User,
    args: { workspace_id?: string; item_id: string; note?: string },
  ): Promise<unknown> {
    const workspaceId = await this.membership.assertCanReviewInbox(user, args.workspace_id);
    requireApproverCredential(user);
    const res = await this.email.rejectAgentInboxItem(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.item_id,
      args.note ?? null,
    );
    if (!res) return { ok: false, reason: 'agent-inbox item not found in this workspace' };
    return { ok: true, ...res };
  }

  /**
   * An application takes back the draft it staged, addressed by its own compose
   * tuple. Member authority only (the same gate compose_email passes); the
   * reviewer's assertCanReviewInbox is deliberately NOT consulted. Bound to the
   * AUTHENTICATED CREDENTIAL, not the user: the service fences the row to the
   * credential identity that staged it (`pat:<token id>` / `client:<client
   * id>`), so a second token of the same person reads not-found rather than a
   * refusal. A reviewer credential (a person's session, or a PAT holding
   * agent-inbox:approve) is refused outright: it rejects instead, so the
   * decision stays a reviewer's.
   */
  async withdrawAgentInboxDraft(
    user: User,
    args: { workspace_id?: string; external_source: string; external_ref: string; note?: string },
  ): Promise<unknown> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    if (isReviewerCredential(user)) {
      return {
        ok: false,
        reason:
          'a reviewer credential cannot withdraw a draft: reject it instead (reject_agent_inbox_item); ' +
          'withdraw is for the application token that staged it',
      };
    }
    const credential = credentialIdentityOf(user);
    if (!credential) return { ok: false, reason: NOT_OWN_DRAFT };
    const res = await this.email.withdrawAgentInboxDraft(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      credential,
      args.external_source,
      args.external_ref,
      args.note ?? null,
    );
    if (!res) return { ok: false, reason: NOT_OWN_DRAFT };
    return { ok: true, ...res };
  }

  /** Read one staged draft's state by the caller's own compose tuple (no compose); same credential fence. */
  async getAgentInboxDraft(
    user: User,
    args: { workspace_id?: string; external_source: string; external_ref: string },
  ): Promise<unknown> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const credential = credentialIdentityOf(user);
    if (!credential) return { ok: false, reason: NOT_OWN_DRAFT };
    const draft = await this.email.getAgentInboxDraft(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      credential,
      args.external_source,
      args.external_ref,
    );
    if (!draft) return { ok: false, reason: NOT_OWN_DRAFT };
    return { ok: true, draft };
  }

  async requestStandingApproval(user: User, args: StandingRequest & { workspace_id?: string }) {
    // Agents stage PENDING_HUMAN. The row grants nothing until a human approves it.
    const workspace = isAgentPrincipal(user)
      ? await this.membership.resolveAndAuthorize(user, args.workspace_id ?? null)
      : await this.membership.assertCanReviewInbox(user, args.workspace_id);
    return this.standing!.request(workspace, user, args);
  }

  async listStandingApprovals(user: User, args: { workspace_id?: string }) {
    assertHumanApproval(user);
    const workspace = await this.membership.assertCanReviewInbox(user, args.workspace_id);
    return { items: await this.standing!.list(workspace, user) };
  }

  async approveStandingApproval(
    user: User,
    args: { workspace_id?: string; id: string; definition_sha256: string },
  ) {
    assertHumanApproval(user);
    const workspace = await this.membership.assertCanReviewInbox(user, args.workspace_id);
    return this.standing!.approve(workspace, user, args.id, args.definition_sha256);
  }

  async revokeStandingApproval(user: User, args: { workspace_id?: string; id: string }) {
    assertHumanApproval(user);
    const workspace = await this.membership.assertCanReviewInbox(user, args.workspace_id);
    return this.standing!.revoke(workspace, user, args.id);
  }

  async proposeSendKit(
    user: User,
    args: {
      workspace_id?: string;
      kit_id: string;
      title: string;
      body_template: string;
      placeholder_rules?: Record<string, string>;
      optional_lines?: number[];
      subjects: string[];
      recipients: string[];
      from_address: string;
      cap_per_day: number;
      expires_at: string;
      note?: string;
    },
  ): Promise<unknown> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const gate = checkComposeEntitlement(
      await resolveComposeEntitlements(user as WithWorkspaceClaim, workspaceId, this.membership),
      workspaceId,
    );
    if (!gate.allowed) throw new ForbiddenException(gate.reason);
    return this.email.proposeSendKit(workspaceId, ucUidOf(user as WithWorkspaceClaim), {
      kitId: args.kit_id,
      title: args.title,
      bodyTemplate: args.body_template,
      placeholderRules: args.placeholder_rules,
      optionalLines: args.optional_lines,
      subjects: args.subjects,
      recipients: args.recipients,
      fromAddress: args.from_address,
      capPerDay: args.cap_per_day,
      expiresAt: new Date(args.expires_at),
      note: args.note,
    });
  }

  async listSendKits(
    user: User,
    args: {
      workspace_id?: string;
      state?: 'PROPOSED' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'RETURNED' | 'SUPERSEDED';
    },
  ): Promise<{ items: unknown[]; count: number }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const items = await this.email.listSendKits(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.state as import('@prisma/client').AgentSendKitState | undefined,
    );
    return { items, count: items.length };
  }

  async getSendKit(user: User, args: { workspace_id?: string; kit_id: string }): Promise<unknown> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const kit = await this.email.getSendKit(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.kit_id,
    );
    if (!kit) return { ok: false, reason: 'send kit not found in this workspace' };
    return kit;
  }

  async approveSendKit(
    user: User,
    args: {
      workspace_id?: string;
      kit_id: string;
      template_sha256: string;
      body_template?: string;
      placeholder_rules?: Record<string, string>;
      optional_lines?: number[];
      subjects?: string[];
      recipients?: string[];
      from_address?: string;
      cap_per_day?: number;
      expires_at?: string;
    },
  ): Promise<unknown> {
    assertHumanApproval(user);
    const workspaceId = await this.membership.assertCanReviewInbox(user, args.workspace_id);
    return this.email.approveSendKit(workspaceId, ucUidOf(user as WithWorkspaceClaim), {
      kitId: args.kit_id,
      bodyTemplate: args.body_template,
      placeholderRules: args.placeholder_rules,
      optionalLines: args.optional_lines,
      subjects: args.subjects,
      recipients: args.recipients,
      fromAddress: args.from_address,
      capPerDay: args.cap_per_day,
      templateSha256: args.template_sha256,
      expiresAt: args.expires_at ? new Date(args.expires_at) : undefined,
    });
  }

  async rejectSendKit(
    user: User,
    args: { workspace_id?: string; kit_id: string; note?: string },
  ): Promise<unknown> {
    assertHumanApproval(user);
    const workspaceId = await this.membership.assertCanReviewInbox(user, args.workspace_id);
    return this.email.rejectSendKit(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.kit_id,
      args.note ?? null,
    );
  }

  async returnSendKitToAgent(
    user: User,
    args: { workspace_id?: string; kit_id: string; note: string },
  ): Promise<unknown> {
    assertHumanApproval(user);
    const workspaceId = await this.membership.assertCanReviewInbox(user, args.workspace_id);
    return this.email.returnSendKitToAgent(workspaceId, ucUidOf(user as WithWorkspaceClaim), {
      kitId: args.kit_id,
      note: args.note,
    });
  }

  // ── Mail-engine admin tools (control-plane; domains / quotas / teardown) ─
  // Read tools are member-level (resolve-and-authorize the workspace).
  // Write tools are OWNER-only — the role is re-derived server-side via
  // resolveWithRole; when tenancy is OFF the single-tenant operator always
  // carries OWNER. Engine access remains degrade-clean when no admin endpoint
  // is wired; tenant-boundary violations fail closed before any engine call.

  /** List engine domains bound to this workspace (member-level read). */
  async listMailDomains(
    user: User,
    args: { workspace_id?: string },
  ): Promise<{ domains: unknown[] } | { status: string }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const bindings = await this.mailDomains.listDomains(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
    );
    if (!this.admin.isConfigured()) return { status: 'engine_not_configured' };
    const owned = new Map(
      bindings.map((binding) => [this.mailDomains.canonicalDomain(binding.domain), binding]),
    );
    const domains = (await this.admin.listDomains())
      .filter((item) => {
        try {
          return owned.has(this.mailDomains.canonicalDomain(item.domain));
        } catch {
          return false;
        }
      })
      .map((item) => {
        const binding = owned.get(this.mailDomains.canonicalDomain(item.domain));
        return {
          ...item,
          // The binding id is what get_mail_domain_verification (and the
          // verification REST routes) take as domain_id; without it an agent
          // can list a domain but never look up or start its verification.
          id: binding?.id ?? null,
          verified: binding?.verified ?? false,
          verifiedAt: binding?.verifiedAt?.toISOString() ?? null,
          lastVerificationCheckAt: binding?.lastVerificationCheckAt?.toISOString() ?? null,
        };
      });
    return { domains };
  }

  /** Read one domain's verification state and TXT instructions. */
  async getMailDomainVerification(
    user: User,
    args: { workspace_id?: string; domain_id: string },
  ): Promise<unknown> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    return this.mailDomains.getDomainVerification(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.domain_id,
    );
  }

  /** List engine-hosted accounts under this workspace's bound domains. */
  async listMailAccounts(
    user: User,
    args: { workspace_id?: string },
  ): Promise<{ accounts: unknown[] } | { status: string }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const bindings = await this.mailDomains.listDomains(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
    );
    if (!this.admin.isConfigured()) return { status: 'engine_not_configured' };
    const owned = new Set(bindings.map((binding) => binding.domain.toLowerCase()));
    // A mailbox-scoped PAT (#59) only ever sees the mailboxes on its allowlist.
    const patScope = currentMailboxPrincipalScope();
    const scopedIds = patScope?.mailboxIds.length ? new Set(patScope.mailboxIds) : null;
    const engineAccounts = (await this.admin.listAccounts()).filter((item) => {
      try {
        return owned.has(this.mailDomains.domainOf(item.address).toLowerCase());
      } catch {
        return false;
      }
    });
    const mailboxes = await this.mailboxes.listMailboxes(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
    );
    const byAddress = new Map(
      mailboxes
        .filter((mailbox) => scopedIds === null || scopedIds.has(mailbox.id))
        .map((mailbox) => [mailbox.email_address.toLowerCase(), mailbox]),
    );
    const seen = new Set<string>();
    const accounts = engineAccounts.flatMap((item) => {
      const address = item.address.trim();
      const key = address.toLowerCase();
      const mailbox = byAddress.get(key);
      if (!mailbox || seen.has(key)) return [];
      seen.add(key);
      return [
        {
          id: mailbox.id,
          address: mailbox.email_address,
          display_name: mailbox.display_name,
          provider: mailbox.provider,
          role: mailbox.owner_kind.toLowerCase(),
          is_default: mailbox.is_default,
        },
      ];
    });
    return { accounts };
  }

  /** Ensure a domain is served by the mail engine (OWNER-only; idempotent). */
  async ensureMailDomain(
    user: User,
    args: { workspace_id?: string; domain: string },
  ): Promise<{ status: string; result?: unknown }> {
    const { workspaceId, role } = await this.membership.resolveWithRole(
      user,
      args.workspace_id ?? (user as WithWorkspaceClaim).__workspaceClaim ?? null,
    );
    if (role !== WorkspaceRole.OWNER)
      throw new ForbiddenException('ensureMailDomain: requires workspace OWNER role');
    const binding = await this.mailDomains.bindDomain(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.domain,
    );
    // AUD-EO-6: the shared engine learns a domain only after this workspace
    // proved it with the DNS TXT challenge; until then James must not treat
    // the domain as local for any tenant.
    if (binding.verified !== true) {
      return {
        status: 'verification_required',
        result: this.mailDomains.verificationView(binding),
      };
    }
    if (!this.admin.isConfigured()) return { status: 'engine_not_configured' };
    const result = await this.admin.ensureDomain(binding.domain);
    return { status: result.provisioned ? 'ok' : 'failed', result };
  }

  /** Remove a domain from the mail engine (OWNER-only; idempotent). */
  async removeMailDomain(
    user: User,
    args: { workspace_id?: string; domain: string },
  ): Promise<{ status: string; result?: unknown }> {
    const { workspaceId, role } = await this.membership.resolveWithRole(
      user,
      args.workspace_id ?? (user as WithWorkspaceClaim).__workspaceClaim ?? null,
    );
    if (role !== WorkspaceRole.OWNER)
      throw new ForbiddenException('removeMailDomain: requires workspace OWNER role');
    const binding = await this.mailDomains.assertWorkspaceOwnsDomain(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.domain,
    );
    await this.mailDomains.assertDomainUnused(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      binding.id,
    );
    if (!this.admin.isConfigured()) return { status: 'engine_not_configured' };
    const result = await this.admin.removeDomain(binding.domain);
    if (result.provisioned) {
      await this.mailDomains.deleteDomainClaim(
        workspaceId,
        ucUidOf(user as WithWorkspaceClaim),
        binding.id,
      );
    }
    return { status: result.provisioned ? 'ok' : 'failed', result };
  }

  /** Set a per-account storage quota in bytes (OWNER-only; pass null to clear). */
  async setMailboxQuota(
    user: User,
    args: { workspace_id?: string; address: string; quota_bytes?: number | null },
  ): Promise<{ status: string; result?: unknown }> {
    const { workspaceId, role } = await this.membership.resolveWithRole(
      user,
      args.workspace_id ?? (user as WithWorkspaceClaim).__workspaceClaim ?? null,
    );
    if (role !== WorkspaceRole.OWNER)
      throw new ForbiddenException('setMailboxQuota: requires workspace OWNER role');
    await this.mailDomains.assertWorkspaceOwnsDomain(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      this.mailDomains.domainOf(args.address),
    );
    if (!this.admin.isConfigured()) return { status: 'engine_not_configured' };
    const quotaBytes =
      args.quota_bytes === undefined ? DEFAULT_MAILBOX_QUOTA_BYTES : args.quota_bytes;
    const result = await this.admin.setQuota(args.address, quotaBytes);
    return { status: result.provisioned ? 'ok' : 'failed', result };
  }

  /**
   * Remove an engine account (OWNER-only; idempotent).
   * Tears down the mail-server login and storage only. Does NOT touch the
   * SoR MailboxAccount row or stored message records — call this when the
   * engine row must be cleaned up independently (e.g. migration clean-ups,
   * re-provisioning after the SoR has already been deleted).
   */
  async removeMailboxEngine(
    user: User,
    args: { workspace_id?: string; address: string },
  ): Promise<{ status: string; result?: unknown }> {
    const { workspaceId, role } = await this.membership.resolveWithRole(
      user,
      args.workspace_id ?? (user as WithWorkspaceClaim).__workspaceClaim ?? null,
    );
    if (role !== WorkspaceRole.OWNER)
      throw new ForbiddenException('removeMailboxEngine: requires workspace OWNER role');
    await this.mailDomains.assertWorkspaceOwnsDomain(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      this.mailDomains.domainOf(args.address),
    );
    if (!this.admin.isConfigured()) return { status: 'engine_not_configured' };
    const result = await this.admin.removeAccount(args.address);
    return { status: result.provisioned ? 'ok' : 'failed', result };
  }

  async listSuppressedRecipients(
    user: User,
    args: { workspace_id?: string; email?: string; reason?: string },
  ): Promise<{ items: SuppressionView[]; count: number }> {
    if (!this.suppressions) throw new ServiceUnavailableException('suppression_not_configured');
    const workspaceId = await this.resolve(user, args.workspace_id);
    let reason: SuppressedRecipientReason | undefined;
    if (args.reason) {
      if (
        !Object.values(SuppressedRecipientReason).includes(args.reason as SuppressedRecipientReason)
      ) {
        throw new BadRequestException(
          'reason must be UNSUBSCRIBED, BOUNCED, COMPLAINT, or MANUAL.',
        );
      }
      reason = args.reason as SuppressedRecipientReason;
    }
    const items = await this.suppressions.list(workspaceId, ucUidOf(user as WithWorkspaceClaim), {
      email: args.email,
      reason,
    });
    return { items, count: items.length };
  }

  async suppressRecipient(
    user: User,
    args: { workspace_id?: string; email: string; note?: string },
  ): Promise<SuppressionView> {
    if (!this.suppressions) throw new ServiceUnavailableException('suppression_not_configured');
    const workspaceId = await this.membership.assertCanReviewInbox(user, args.workspace_id);
    return this.suppressions.suppressManually(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.email,
      args.note ?? null,
    );
  }

  async sweepHardBounces(
    user: User,
    args: {
      workspace_id?: string;
      mailbox_id?: string;
      since_days?: number;
      dry_run?: boolean;
    },
  ): Promise<HardBounceSweepResult> {
    if (!this.suppressions) throw new ServiceUnavailableException('suppression_not_configured');
    const workspaceId = await this.membership.assertCanReviewInbox(user, args.workspace_id);
    return this.suppressions.sweepHardBounces(workspaceId, {
      mailboxId: args.mailbox_id,
      sinceDays: args.since_days,
      dryRun: args.dry_run,
    });
  }

  // ── helpers ────────────────────────────────────────────────────────────

  /** Resolve + authorize the workspace for this user (membership-gated when
   *  tenancy is on; the requested id is the wire claim from the tool args). */
  private async resolve(user: User, requested?: string): Promise<string> {
    return this.membership.resolveAndAuthorize(user, requested ?? null);
  }

  private inboxState(s?: string): AgentInboxState | undefined {
    switch ((s ?? '').toLowerCase()) {
      case 'approved':
        return AgentInboxState.APPROVED;
      case 'rejected':
        return AgentInboxState.REJECTED;
      case 'withdrawn':
        return AgentInboxState.WITHDRAWN;
      case 'pending':
        return AgentInboxState.PENDING;
      default:
        return undefined; // service defaults to PENDING
    }
  }
}

export class ConnectedAccountsTools {
  constructor(
    private readonly membership: MembershipService,
    private readonly connectedAccounts: ConnectedAccountsService,
  ) {}

  async listConnectedAccounts(
    user: User,
    args: { workspace_id?: string },
  ): Promise<{ accounts: unknown[] }> {
    await this.resolve(user, args.workspace_id);
    return this.connectedAccounts.listConnectedAccounts(user);
  }

  async getInboxStats(
    user: User,
    args: { workspace_id?: string; provider: 'gmail' | 'microsoft' },
  ): Promise<unknown> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const gate = await this.cleanerGate(user, workspaceId);
    if (!gate.allowed) {
      throw new ForbiddenException(gate.reason);
    }
    return this.connectedAccounts.getInboxStats(user, args.provider);
  }

  async analyzeInbox(
    user: User,
    args: { workspace_id?: string; provider: 'gmail' | 'microsoft' },
  ): Promise<unknown> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const gate = await this.cleanerGate(user, workspaceId);
    if (!gate.allowed) {
      throw new ForbiddenException(gate.reason);
    }
    return this.connectedAccounts.analyzeInbox(user, args.provider);
  }

  async planCleanup(
    user: User,
    args: {
      workspace_id?: string;
      provider: ConnectedProvider;
      criteria?: Record<string, unknown>;
    },
  ): Promise<CleanupPlanResult> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const gate = await this.cleanerGate(user, workspaceId);
    if (!gate.allowed) {
      throw new ForbiddenException(gate.reason);
    }
    // EO-VIEWER-WRITE-FIX-1 send-back r2 (P2): plan in the resolved workspace
    // (honours an explicit workspace_id), not the caller's default.
    return this.connectedAccounts.planCleanup(
      user,
      args.provider,
      args.criteria ?? {},
      workspaceId,
    );
  }

  async cleanTrash(
    user: User,
    args: {
      workspace_id?: string;
      provider: ConnectedProvider;
      criteria?: Record<string, unknown>;
    },
  ): Promise<CleanupExecutionResult> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const gate = await this.cleanerGate(user, workspaceId);
    if (!gate.allowed) {
      throw new ForbiddenException(gate.reason);
    }
    return this.connectedAccounts.stageCleanupRequest(
      user,
      args.provider,
      'trash',
      'TRASH',
      args.criteria ?? {},
      workspaceId,
    );
  }

  async cleanDelete(
    user: User,
    args: {
      workspace_id?: string;
      provider: ConnectedProvider;
      criteria?: Record<string, unknown>;
    },
  ): Promise<CleanupExecutionResult> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const gate = await this.cleanerGate(user, workspaceId);
    if (!gate.allowed) {
      throw new ForbiddenException(gate.reason);
    }
    return this.connectedAccounts.stageCleanupRequest(
      user,
      args.provider,
      'delete',
      args.provider === 'gmail' ? 'TRASH' : 'DELETE',
      args.criteria ?? {},
      workspaceId,
    );
  }

  async organizeMessages(
    user: User,
    args: {
      workspace_id?: string;
      provider: ConnectedProvider;
      criteria?: Record<string, unknown>;
    },
  ): Promise<CleanupExecutionResult> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const gate = await this.cleanerGate(user, workspaceId);
    if (!gate.allowed) {
      throw new ForbiddenException(gate.reason);
    }
    return this.connectedAccounts.stageCleanupRequest(
      user,
      args.provider,
      'archive',
      'ORGANIZE',
      args.criteria ?? {},
      workspaceId,
    );
  }

  async unsubscribeSender(
    user: User,
    args: {
      workspace_id?: string;
      provider: ConnectedProvider;
      sender_group: string[];
    },
  ): Promise<CleanupExecutionResult> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const gate = await this.cleanerGate(user, workspaceId);
    if (!gate.allowed) {
      throw new ForbiddenException(gate.reason);
    }
    return this.connectedAccounts.stageCleanupRequest(
      user,
      args.provider,
      'unsubscribe',
      'UNSUBSCRIBE',
      { senderGroup: args.sender_group },
      workspaceId,
    );
  }

  async undoBatch(
    user: User,
    args: { workspace_id?: string; provider: ConnectedProvider; batch_id: string },
  ): Promise<CleanupExecutionResult> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const gate = await this.cleanerGate(user, workspaceId);
    if (!gate.allowed) {
      throw new ForbiddenException(gate.reason);
    }
    // EO-VIEWER-WRITE-FIX-1 send-back r3 (P2): undo in the resolved workspace
    // (honours an explicit workspace_id), not the caller's default.
    return this.connectedAccounts.undoBatch(user, args.provider, args.batch_id, workspaceId);
  }

  private async cleanerGate(user: User, workspaceId: string) {
    const effective = await resolveEffectiveEntitlements(user as WithWorkspaceClaim, workspaceId);
    return checkCleanerEntitlement(effective.entitlements, workspaceId);
  }

  private async resolve(user: User, requested?: string): Promise<string> {
    return this.membership.resolveAndAuthorize(user, requested ?? null);
  }
}

/**
 * UiControlTools — the "agent controls the UI" tools (the AG-UI / frontend-tools
 * surface). Each runs AS the calling user (member-level; the membership gate is
 * the only fence — a UI command has NO external side effect, so it BYPASSES the
 * compose autonomy / agent-inbox approval path) and ENQUEUES a command addressed
 * to that user's (workspaceId, ucUid). The user's open cockpit drains + applies
 * it. `ui_compose` only PREFILLS the composer — it never sends (the human stays
 * in the loop for anything irreversible).
 */
export class UiControlTools {
  constructor(
    private readonly membership: MembershipService,
    private readonly uiCommands: UiCommandService,
  ) {}

  /** Navigate the cockpit to an app route (e.g. /mail, /agents, /agent-inbox). */
  async navigate(user: User, args: { workspace_id?: string; path: string }): Promise<unknown> {
    return this.enqueue(user, args.workspace_id, UiCommandKind.NAVIGATE, { path: args.path });
  }

  /** Open a specific mail thread (navigates to /mail + selects the thread). */
  async openThread(
    user: User,
    args: { workspace_id?: string; mailbox_id?: string; thread_id: string },
  ): Promise<unknown> {
    return this.enqueue(user, args.workspace_id, UiCommandKind.OPEN_THREAD, {
      mailbox_id: args.mailbox_id ?? null,
      thread_id: args.thread_id,
    });
  }

  /** Pre-fill the composer (does NOT send — the human reviews + sends). */
  async compose(
    user: User,
    args: {
      workspace_id?: string;
      to?: string;
      subject?: string;
      body?: string;
      thread_id?: string;
    },
  ): Promise<unknown> {
    return this.enqueue(user, args.workspace_id, UiCommandKind.COMPOSE, {
      to: args.to ?? null,
      subject: args.subject ?? null,
      body: args.body ?? null,
      thread_id: args.thread_id ?? null,
    });
  }

  /** Switch the active Space (a Space id, or 'all' for no filter). */
  async switchSpace(
    user: User,
    args: { workspace_id?: string; space_id: string },
  ): Promise<unknown> {
    return this.enqueue(user, args.workspace_id, UiCommandKind.SWITCH_SPACE, {
      space_id: args.space_id,
    });
  }

  /** Show a toast in the cockpit (an agent → human status message). */
  async notify(
    user: User,
    args: {
      workspace_id?: string;
      title: string;
      body?: string;
      tone?: 'info' | 'success' | 'warning';
    },
  ): Promise<unknown> {
    return this.enqueue(user, args.workspace_id, UiCommandKind.NOTIFY, {
      title: args.title,
      body: args.body ?? null,
      tone: args.tone ?? 'info',
    });
  }

  /** Resolve the workspace (membership-gated) + the acting ucUid, then enqueue. */
  private async enqueue(
    user: User,
    requested: string | undefined,
    kind: UiCommandKind,
    payload: Record<string, unknown>,
  ): Promise<{ enqueued: true; command_id: string; kind: string }> {
    const workspaceId = await this.membership.resolveAndAuthorize(user, requested ?? null);
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    const { id } = await this.uiCommands.enqueue(workspaceId, ucUid, kind, payload);
    return { enqueued: true, command_id: id, kind: kind.toLowerCase() };
  }
}

/**
 * SchedulingTools — the snooze / send-later surface, giving an agent the SAME
 * powers the human has over the REST routes in scheduling.controller.ts. Each
 * tool runs AS the calling user: the membership gate resolves + authorizes the
 * workspace, then the SAME SchedulingService the REST controller uses does the
 * work (one implementation, one RLS path). Degrade-clean: snoozed:false /
 * scheduled:false / [] when the sovereign mailbox is dormant or external — never
 * a 500. The per-mailbox sovereign-owner fence lives inside SchedulingService.
 */
export class SchedulingTools {
  constructor(
    private readonly membership: MembershipService,
    private readonly scheduling: SchedulingService,
  ) {}

  /** Snooze a thread out of Inbox until a chosen time (the scheduler wakes it). */
  async snoozeThread(
    user: User,
    args: { workspace_id?: string; mailbox_id: string; thread_id: string; until: string },
  ): Promise<{ snoozed: boolean; item: unknown }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    return this.scheduling.snoozeThread(user, {
      workspaceId,
      mailboxId: args.mailbox_id,
      threadId: args.thread_id,
      until: new Date(args.until),
    });
  }

  /** Cancel an active snooze and restore the thread to Inbox. */
  async unsnoozeThread(
    user: User,
    args: { workspace_id?: string; mailbox_id: string; thread_id: string },
  ): Promise<{ unsnoozed: boolean }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    return this.scheduling.unsnoozeThread(user, {
      workspaceId,
      mailboxId: args.mailbox_id,
      threadId: args.thread_id,
    });
  }

  /** List the active snoozed threads for one sovereign mailbox. */
  async listSnoozed(
    user: User,
    args: { workspace_id?: string; mailbox_id: string },
  ): Promise<{ snoozed: unknown[]; count: number }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const snoozed = await this.scheduling.listSnoozed(user, workspaceId, args.mailbox_id);
    return { snoozed, count: snoozed.length };
  }

  /** Schedule an outbound email to send later from one sovereign mailbox. */
  async scheduleSend(
    user: User,
    args: {
      workspace_id?: string;
      mailbox_id: string;
      to_address: string;
      subject?: string;
      body?: string;
      body_html?: string;
      to_addresses?: string[];
      cc?: string[];
      bcc?: string[];
      in_reply_to_thread_id?: string;
      send_at: string;
    },
  ): Promise<{ scheduled: boolean; item: unknown }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    return this.scheduling.scheduleSend(user, {
      workspaceId,
      mailboxId: args.mailbox_id,
      payload: {
        toAddress: args.to_address,
        subject: args.subject ?? '',
        body: args.body ?? '',
        bodyHtml: args.body_html ?? null,
        toAddresses: args.to_addresses,
        cc: args.cc,
        bcc: args.bcc,
        inReplyToThreadId: args.in_reply_to_thread_id ?? null,
      },
      sendAt: new Date(args.send_at),
    });
  }

  /** Cancel a pending scheduled send by id. */
  async cancelScheduledSend(
    user: User,
    args: { workspace_id?: string; id: string },
  ): Promise<{ cancelled: boolean }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    return this.scheduling.cancelScheduledSend(user, workspaceId, args.id);
  }

  /** List the pending scheduled sends for one sovereign mailbox. */
  async listScheduledSends(
    user: User,
    args: { workspace_id?: string; mailbox_id: string },
  ): Promise<{ scheduled_sends: unknown[]; count: number }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const scheduled_sends = await this.scheduling.listScheduledSends(
      user,
      workspaceId,
      args.mailbox_id,
    );
    return { scheduled_sends, count: scheduled_sends.length };
  }

  private async resolve(user: User, requested?: string): Promise<string> {
    return this.membership.resolveAndAuthorize(user, requested ?? null);
  }
}

/**
 * AgentViewTools — the per-agent mailbox surface, giving an agent the SAME
 * roster + drill-in the human has over the REST routes in
 * agent-view.controller.ts. Runs AS the calling user: the membership gate
 * authorizes the workspace, then the SAME AgentViewService the REST controller
 * uses composes the view (one RLS path). Read-only.
 */
export class AgentViewTools {
  constructor(
    private readonly membership: MembershipService,
    private readonly agentView: AgentViewService,
  ) {}

  /** The lightweight per-agent mailbox roster (address, unread, pending). */
  async listAgentMailboxes(user: User, args: { workspace_id?: string }): Promise<unknown> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    return this.agentView.listAgentMailboxes(user, workspaceId);
  }

  /** One agent's mailbox world: mailbox, recent threads, approval queue, stats. */
  async getAgentMailbox(
    user: User,
    args: { workspace_id?: string; agent_id: string; thread_limit?: number },
  ): Promise<unknown> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const view = await this.agentView.getAgentMailbox(user, {
      workspaceId,
      agentId: args.agent_id,
      threadLimit: args.thread_limit,
    });
    return view ?? { status: 'not_found', reason: 'agent not found in this workspace' };
  }

  private async resolve(user: User, requested?: string): Promise<string> {
    return this.membership.resolveAndAuthorize(user, requested ?? null);
  }
}

/**
 * MailRulesTools — the inbound mail-rules surface, giving an agent the SAME
 * rule CRUD the human has over the REST routes in mail-rules.controller.ts.
 * Each tool runs AS the calling user: the membership gate resolves + authorizes
 * the workspace, then the SAME MailRulesService the REST controller uses does
 * the work (one implementation, one RLS path). The per-mailbox tenant fence +
 * sovereign-owner check (assertMailbox) and ALL match/actions validation live
 * INSIDE the service — a bad payload surfaces as its own BadRequestException,
 * exactly as on REST — so no extra entitlement gate is added here (mirrors
 * SchedulingTools).
 */
export class MailRulesTools {
  constructor(
    private readonly membership: MembershipService,
    private readonly mailRules: MailRulesService,
  ) {}

  /** List one mailbox's inbound rules, priority ascending, + its processing state. */
  async listMailRules(
    user: User,
    args: { workspace_id?: string; mailbox_id: string },
  ): Promise<{
    rules: MailRuleView[];
    count: number;
    processing: InboundProcessingState;
    processing_note: string;
  }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const { rules, processing } = await this.mailRules.list(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.mailbox_id,
    );
    return {
      rules,
      count: rules.length,
      processing,
      processing_note: inboundProcessingNote(processing),
    };
  }

  /**
   * Create a rule (the service validates name/match/actions + the per-mailbox
   * cap). The mailbox's processing state is read BEFORE the write: if that
   * read fails, the rule is not written either (a tool that threw after the
   * write would leave a rule behind whose state it could not verify).
   */
  async createMailRule(
    user: User,
    args: {
      workspace_id?: string;
      mailbox_id: string;
      name: string;
      match: Record<string, unknown>;
      actions: unknown[];
      enabled?: boolean;
      priority?: number;
    },
  ): Promise<MailRuleView & { processing: InboundProcessingState; processing_note: string }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const { processing, processing_note } = await this.processingFor(
      user,
      workspaceId,
      args.mailbox_id,
    );
    const rule = await this.mailRules.create(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.mailbox_id,
      {
        name: args.name,
        enabled: args.enabled,
        priority: args.priority,
        match: args.match,
        actions: args.actions,
      },
    );
    // The rule's fields ride at the top level (plus processing + note), so the
    // answer is the rule itself, not a wrapper around it.
    return { ...rule, processing, processing_note };
  }

  /** Update any subset of a rule's fields; provided fields re-validate as on create. */
  async updateMailRule(
    user: User,
    args: {
      workspace_id?: string;
      mailbox_id: string;
      rule_id: string;
      name?: string;
      match?: Record<string, unknown>;
      actions?: unknown[];
      enabled?: boolean;
      priority?: number;
    },
  ): Promise<
    | (MailRuleView & { processing: InboundProcessingState; processing_note: string })
    | { status: string; reason: string; processing: InboundProcessingState; processing_note: string }
  > {
    // State read BEFORE the write, like create: a failed read updates nothing.
    const workspaceId = await this.resolve(user, args.workspace_id);
    const { processing, processing_note } = await this.processingFor(
      user,
      workspaceId,
      args.mailbox_id,
    );
    const view = await this.mailRules.update(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.mailbox_id,
      args.rule_id,
      {
        name: args.name,
        enabled: args.enabled,
        priority: args.priority,
        match: args.match,
        actions: args.actions,
      },
    );
    // Like create: the rule's fields ride at the top level, not in a wrapper.
    return view
      ? { ...view, processing, processing_note }
      : { status: 'not_found', reason: 'rule not found in this mailbox', processing, processing_note };
  }

  /** Delete a rule from one mailbox. */
  async deleteMailRule(
    user: User,
    args: { workspace_id?: string; mailbox_id: string; rule_id: string },
  ): Promise<{
    ok: boolean;
    reason?: string;
    processing: InboundProcessingState;
    processing_note: string;
  }> {
    // State read BEFORE the write, like create: a failed read deletes nothing.
    const workspaceId = await this.resolve(user, args.workspace_id);
    const { processing, processing_note } = await this.processingFor(
      user,
      workspaceId,
      args.mailbox_id,
    );
    const removed = await this.mailRules.remove(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.mailbox_id,
      args.rule_id,
    );
    if (!removed)
      return { ok: false, reason: 'rule not found in this mailbox', processing, processing_note };
    return { ok: true, processing, processing_note };
  }

  private async resolve(user: User, requested?: string): Promise<string> {
    return this.membership.resolveAndAuthorize(user, requested ?? null);
  }

  /** The mailbox's automatic-processing state + its human sentence (the note). */
  private async processingFor(
    user: User,
    workspaceId: string,
    mailboxId: string,
  ): Promise<{ processing: InboundProcessingState; processing_note: string }> {
    const processing = await this.mailRules.processingFor(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      mailboxId,
    );
    return { processing, processing_note: inboundProcessingNote(processing) };
  }
}

/**
 * TrustedCorrespondentTools (Wave 7) — the MCP twin of the trusted-
 * correspondents REST routes: list the outbound trust allowlist, trust an
 * address manually, untrust one. Each tool runs AS the calling user through the
 * membership gate into the SAME TrustedCorrespondentsService the REST
 * controller uses (one implementation, one RLS path; the service is the
 * validator — a bad address surfaces as its own BadRequestException).
 */
export class TrustedCorrespondentTools {
  constructor(
    private readonly membership: MembershipService,
    private readonly trusted: TrustedCorrespondentsService,
  ) {}

  /** The workspace's trusted correspondents (the L2 external auto-send allowlist). */
  async listTrustedCorrespondents(
    user: User,
    args: { workspace_id?: string },
  ): Promise<{ items: TrustedCorrespondentView[]; count: number }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const items = await this.trusted.list(workspaceId, ucUidOf(user as WithWorkspaceClaim));
    return { items, count: items.length };
  }

  /** Manually trust an address (source MANUAL; idempotent). */
  async trustCorrespondent(
    user: User,
    args: { workspace_id?: string; address: string; note?: string; scope?: 'address' | 'domain' },
  ): Promise<TrustedCorrespondentView> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    return this.trusted.add(workspaceId, ucUidOf(user as WithWorkspaceClaim), {
      address: args.address,
      note: args.note ?? null,
      scope: args.scope ?? null,
    });
  }

  /** Untrust an address (delete its row). */
  async untrustCorrespondent(
    user: User,
    args: { workspace_id?: string; address: string },
  ): Promise<{ ok: boolean; reason?: string }> {
    const workspaceId = await this.resolve(user, args.workspace_id);
    const removed = await this.trusted.removeByAddress(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      args.address,
    );
    if (!removed)
      return { ok: false, reason: 'address is not a trusted correspondent in this workspace' };
    return { ok: true };
  }

  private async resolve(user: User, requested?: string): Promise<string> {
    return this.membership.resolveAndAuthorize(user, requested ?? null);
  }
}
