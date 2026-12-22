/**
 * EmailService — the Email-Ops system-of-record + the EmailOpsPort contract +
 * the agent-inbox approval flow.
 *
 * This is the ONE implementation both the MCP contract tools and (future) REST
 * surface delegate to, so an agent and a human hit one set of rules + one RLS
 * path. Every method runs inside `withWorkspace(workspaceId, ucUid, …)` — the
 * GUC chokepoint — so Postgres RLS scopes every row to the workspace the moment
 * the runtime flips to the NOBYPASSRLS email_ops_app role. The mailbox engine is
 * the injected StalwartPort (degrade-clean): reads federate Stalwart; sends route
 * Stalwart/Postmark; nothing throws when the engine is unconfigured.
 *
 * The three contract behaviors (matching Customer-Ops' EmailOpsPort):
 *   1. listThreadsWithContact — the live mailbox threads with a contact
 *      (federated from Stalwart) UNION the workspace's own outbound thread rows
 *      (the SoR), deduped by thread id. Read-only / viewer-level.
 *   2. listThreadMessages — the messages in a thread (Stalwart previews UNION
 *      the SoR outbound rows). Read-only / viewer-level.
 *   3. composeEmail — IDEMPOTENT on (workspaceId, externalSource, externalRef):
 *        - mode=send  → record the SoR row, hand to the mail engine, set status
 *          from the engine result (queued/sent/failed).
 *        - mode=draft → record the SoR row in status PENDING_APPROVAL and stage
 *          an AgentInboxItem (PENDING). The send happens later on approve().
 *      A repeat with the same tuple returns the EXISTING message, queues NO
 *      second send.
 *
 * The agent-inbox approval flow:
 *   - listAgentInbox(state?) — the queue (pending by default).
 *   - approveAgentInboxItem — PENDING → APPROVED, hand the staged draft to the
 *     send lane, advance the message to queued/sent/failed.
 *   - withdrawAgentInboxDraft: PENDING -> WITHDRAWN by the CREDENTIAL that staged
 *     the draft (addressed by its own compose tuple), never a person's decision;
 *     getAgentInboxDraft reads that one draft's state without a compose call.

 *   - rejectAgentInboxItem  — PENDING → REJECTED; the message is marked REJECTED
 *     and never leaves.
 */

import { assertWorkspaceSendCap, countRecipients } from './workspace-send-cap';
import { randomUUID } from 'crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  AgentActionKind,
  AgentSendKit,
  AgentSendKitState,
  AgentInboxApprovalTier,
  AgentInboxItem,
  AgentInboxKind,
  AgentInboxState,
  EmailDirection,
  EmailMessage,
  EmailMessageStatus,
  EmailMode,
  MailboxAccount,
  MessageDisposition,
  Prisma,
  TrustedCorrespondentSource,
  TrustedCorrespondentScope,
  WorkspaceRole,
} from '@prisma/client';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';
import { MAX_TARGET_ROWS } from '../connected-accounts/cleanup-targets';
import { isAgentOrigin } from '../common/agent-origin';
import { autonomousSendEnabled as autonomousSendEnabledEnv } from '../common/workspace/feature-flags';
import {
  WORKSPACE_INACTIVE_SEND_REASON,
  workspaceInactiveProblem,
} from '../common/workspace/membership.service';
import {
  readTrustedComposeSources,
  reservedComposeRefusal,
  reservedSourceGranted,
} from './reserved-compose-source';
import { externalImapSendEnabled } from '../external-imap/smtp-connection';
import {
  approvalFeedback,
  approvalAuditDetail,
  type ApprovalFeedback,
} from '../agent-inbox/approval-feedback';
import { classifyApprovalTier } from '../agent-inbox/approval-routing';
import { businessDayWindow } from '../common/business-time';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import {
  StalwartDraftRequest,
  StalwartMailFolder,
  StalwartMessageDetail,
  StalwartThread,
} from '../stalwart/stalwart.types';
import {
  MailProviderDraftRequest,
  MailProviderPort,
  MailProviderSendResult,
} from '../mail-provider/mail-provider.port';
import {
  MailReadStatus,
  mergeMailReadStatus,
  parseMailReadStatus,
  unwrapThreadMessages,
} from '../mail-provider/mail-read-status';
import { routeFromAddress, routingTable } from '../mail-provider/mail-routing';
import {
  AGENT_REPLY_RUNTIME_SOURCE,
  AgentInboxDetailView,
  AgentInboxDraftView,
  AgentInboxListView,
  AgentInboxView,
  AgentInboxWithdrawResult,
  AutoSentItemView,
  ComposeInput,
  ComposeAttachmentInput,
  EngagementCaptureInput,
  EngagementCaptureResult,
  MailboxCountsView,
  MailFolder,
  MessageComposeView,
  MessageFullView,
  MessageView,
  ThreadView,
} from './email.types';
import {
  agentSendKitRefusalReason,
  agentSendKitTemplateSha256,
  buildAgentSendKitDefinition,
  plainTextBodySha256,
  recipientHash,
  type AgentSendKitDefinition,
  type AgentSendKitDefinitionInput,
  type AgentSendKitMessage,
  type AgentSendKitRecord,
} from './agent-send-kit';
import { shouldAdvanceStatus } from './message-status';
import { DispositionView } from '../mail-triage/mail-triage.types';
import {
  AgentComposeContext,
  decideAgentComposeMode,
  isExternalRecipient,
  MailboxClass,
  normalizeAddress,
  parseRecipientPolicy,
  PolicyReason,
  splitRecipients,
} from './autonomy';
import { mapWithConcurrency, withTimeout } from '../common/async/concurrency';
import { mayActThroughMailbox } from '../common/mailbox/mailbox-fence';
import {
  MailboxOutOfScopeException,
  agentInboxVisibleWhere,
  resolveMailboxScope,
} from '../common/mailbox/mailbox-scope';
import { ApprovalLinksService, kitTarget } from '../approvals/approval-links.service';
import { StandingApprovalsService } from '../approvals/standing-approvals.service';
import { ApprovalPendingNotice, StableNotifierService } from '../notify/stable-notifier.service';
import {
  RECIPIENT_SUPPRESSED,
  RECIPIENT_SUPPRESSED_MESSAGE,
  SuppressionService,
} from '../unsubscribe/suppression.service';
import {
  deriveReplyAll,
  mergeReplyAll,
  parseExplicitRecipients,
  toResolved,
  type ResolvedComposeRecipients,
} from './compose-recipients';
import {
  composeAttachmentPolicy,
  NormalizedComposeAttachment,
  validateComposeAttachments,
} from './compose-attachments';
import {
  executeNativeUnsubscribeTargets,
  NativeUnsubscribeBatchResult,
  NativeUnsubscribeTarget,
  resolveNativeUnsubscribeTargets,
} from './native-unsubscribe';
import { NativeUnsubscribeHttpPort } from './native-unsubscribe-http';
import {
  CalendarService,
  getCalendarDraftPayload,
  CalendarDraftRequestPayload,
} from '../calendar/calendar.service';
import { CalendarCoreIncomingRequest } from '../calendar/core.client';
import { CalendarDraftPayload } from '../calendar/calendar.types';
import {
  DEFAULT_KIT_APPROVAL_SECONDS_BETWEEN,
  planAgentInboxSchedule,
  type AgentInboxScheduleCandidate,
} from './agent-inbox-scheduler';

/**
 * Fan-out bounds for the multi-mailbox webmail endpoints (unified inbox +
 * counts). With ~10 mailboxes — several slow external providers — an unbounded
 * fan-out both hammers the engines and blocks on the slowest one.
 *   • CONCURRENCY caps how many mailbox reads run at once.
 *   • TIMEOUT caps how long any ONE mailbox may take before it's treated as a
 *     failed slot (omitted from the aggregate / error:true in counts) so a
 *     wedged provider can never stall the whole response.
 */
const MAILBOX_FANOUT_CONCURRENCY = 5;
const MAILBOX_FANOUT_TIMEOUT_MS = 8000;

const AGENT_SEND_KIT_REASON_MESSAGES: Record<string, string> = {
  kit_missing: 'The message has no matching human-approved send kit.',
  kit_not_approved: 'The send kit is still awaiting human approval.',
  kit_rejected: 'The send kit was rejected by a human and cannot authorize sends.',
  kit_expired: 'The human-approved send kit has expired.',
  kit_returned: 'The send kit was returned to the drafting agent for changes.',
  kit_superseded: 'The send kit was replaced by a newer proposal.',
  from_mismatch: 'The staged sender does not match the approved send kit.',
  extra_recipients: 'A send kit permits exactly one To recipient and no Cc or Bcc recipients.',
  attachments_not_allowed: 'Attachments are not allowed by a send kit.',
  recipient_not_in_kit: 'The recipient is not in the human-approved send kit.',
  subject_not_in_kit: 'The subject is not in the human-approved send kit.',
  body_mismatch: 'The plain-text body does not match the human-approved send-kit template.',
  cap_reached: 'The send kit daily cap has been reached.',
};

/**
 * The external send request shape shared by the compose + approve send lanes
 * (engine-agnostic; callEngine dispatches Stalwart vs the external provider).
 */
interface SendReq {
  /** Internal route authorization, never copied from compose input. */
  sendAuthorization?: 'human' | 'approval';
  fromAddress: string;
  fromName: string | null;
  toAddress: string;
  /** The full recipient list (webmail wave: multi-recipient fan-out); toAddress is its first entry. */
  toAddresses?: string[];
  subject: string;
  body: string;
  bodyHtml?: string | null;
  inReplyToThreadId: string | null;
  transactional: boolean;
  // webmail wave: compose extension (all optional, back-compat).
  cc?: string[];
  bcc?: string[];
  attachments?: { blobId?: string; name: string; type: string; contentBase64?: string }[];
  /** The resolved Message-ID header of the message being replied to. */
  inReplyTo?: string | null;
  references?: string[];
  /** Wave 7: custom outbound headers (the agent auto-reply loop marker). */
  headers?: { name: string; value: string }[];
}

/** The workspace default when readable, else the first readable one, else null. */
function pickDefaultMailbox(readable: MailboxAccount[]): MailboxAccount | null {
  return readable.find((m) => m.isDefault) ?? readable[0] ?? null;
}

/** AUD-EO-9: the actionable refusal when there is no mailbox to send from. */
export const NO_MAILBOX_TO_SEND_FROM =
  'No mailbox to send from: connect a mailbox to this workspace first, then send again.';

/**
 * Wave 7: the header stamped on every runtime auto-reply send. The runtime
 * suppresses drafting a reply to any inbound that carries it (loop protection).
 */
export const AGENT_AUTOREPLY_HEADER = 'X-UC-Agent-Autoreply';

/**
 * EO-APPROVAL-NOTE-1: the max length of compose_email's `approval_note`
 * (an approver-only note staged with a draft, never sent). Enforced here and
 * mirrored by the MCP schema (maxLength) and the REST DTO (@MaxLength).
 */
export const APPROVAL_NOTE_MAX_CHARS = 1000;

/** The send-kit guard treats only explicitly verified domains as internal. */
export async function verifiedInternalDomains(
  tx: Pick<WorkspaceTxClient, 'mailDomain'>,
  workspaceId: string,
): Promise<Set<string>> {
  const rows = await tx.mailDomain.findMany({
    where: { workspaceId, verified: true },
    select: { domain: true },
  });
  return new Set(rows.map((row) => row.domain.toLowerCase()));
}

interface DraftReq {
  toAddress: string;
  toAddresses?: string[];
  subject: string;
  body: string;
  bodyHtml?: string | null;
  cc?: string[];
  bcc?: string[];
  attachments?: { blobId: string; name: string; type: string }[];
  /** Internal id of the message being replied to — resolved to In-Reply-To /
   *  References headers so a saved reply-draft threads under the conversation. */
  inReplyToMessageId?: string | null;
}

/** The result callEngine() returns (normalized across Stalwart + provider). */
interface EngineSendResult {
  accepted: boolean;
  providerMessageId: string | null;
  threadId: string | null;
  lane: string | null;
  reason: string | null;
  unknownOutcome?: boolean;
}

/**
 * EO-SEND-CREDS-NOTSENT-1: true when the error is the credential-check outage
 * 503 from EngineMailProvider.credentialsForUser (#220) - database blip or
 * broker outage while resolving the mailbox owner's token. Recognised by its
 * fixed code, never its message text: that throw happens BEFORE anything is
 * handed to a provider or engine, so on a send door it is a DEFINITE
 * "not sent, retryable", not an "unknown outcome".
 */
function isMailboxCredentialsUnavailable(error: unknown): boolean {
  if (!(error instanceof ServiceUnavailableException)) return false;
  const body = error.getResponse();
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { code?: unknown }).code === 'mailbox_credentials_unavailable'
  );
}

/**
 * What composeEmail's phase 1 (validate + record, in a short tx) hands to phase 2
 * (the external send, outside any tx). `done` short-circuits (idempotent hit or a
 * staged draft — nothing to send); `send` carries the QUEUED row + the plan.
 */
/**
 * A staged draft that should ALSO be mirrored into the external provider's own
 * Drafts folder, so the human reviews it in their real client (Outlook/Gmail).
 * Carried out of the tx because the mirror is an external call. The mirror is a
 * REVIEW COPY only — the agent-inbox item stays the approval choke point.
 */
type ComposeDraftMirror = {
  inboxItemId: string;
  mailbox: MailboxAccount;
  req: MailProviderDraftRequest;
  attachments: {
    blobId?: string;
    filename: string;
    mimeType: string;
    contentBase64?: string;
  }[];
};

type ComposePrep =
  | { done: MessageComposeView; notify?: ApprovalPendingNotice; mirror?: ComposeDraftMirror }
  | {
      send: {
        messageId: string;
        mailbox: MailboxAccount | null;
        agentKey: string | null;
        subject: string | null;
        kitId: string | null;
        req: SendReq;
      };
    };

/**
 * What approveAgentInboxItem's phase 1 hands forward: `null` → 404; `result` → a
 * terminal answer (non-pending no-op, or a cleanup item executed in-tx); `send` →
 * the approved email draft to hand to the engine in phase 2.
 */
type ApprovePrep =
  | { kind: 'null' }
  | { kind: 'result'; value: { inbox: AgentInboxView; message: MessageComposeView | null } }
  | { kind: 'suppressed'; inbox: AgentInboxView }
  | { kind: 'body-mismatch' }
  | {
      kind: 'native-cleanup';
      itemId: string;
      disposition: MessageDisposition;
      threadIds: string[];
      draftedBy: string | null;
    }
  | {
      kind: 'native-unsubscribe';
      itemId: string;
      targets: NativeUnsubscribeTarget[];
      payload: Record<string, unknown>;
      draftedBy: string | null;
    }
  | {
      kind: 'calendar';
      itemId: string;
      payload: CalendarDraftPayload;
      draftedBy: string | null;
    }
  | {
      kind: 'send';
      itemId: string;
      messageId: string;
      draftedBy: string | null;
      subject: string | null;
      mailbox: MailboxAccount | null;
      kitId: string | null;
      req: SendReq;
      scheduledApproval?: boolean;
      scheduledSend: boolean;
      feedback: ApprovalFeedback;
      payload: Record<string, unknown>;
      bodySha256: string | null;
    };

export interface AgentSendKitProposalInput extends AgentSendKitDefinitionInput {
  kitId: string;
  title: string;
  expiresAt: Date;
  note?: string | null;
}

export interface AgentSendKitApprovalInput {
  kitId: string;
  templateSha256: string;
  /** L1b full-definition compatibility fields. */
  bodyTemplate?: string;
  placeholderRules?: Record<string, string>;
  optionalLines?: number[];
  subjects?: string[];
  recipients?: string[];
  fromAddress?: string;
  capPerDay?: number;
  expiresAt?: Date;
}

export interface AgentSendKitExtensionInput {
  kitId: string;
  expiresAt: Date;
  templateSha256: string;
}

export interface AgentSendKitReproposalInput {
  kitId: string;
  expiresAt: Date;
  newKitId?: string;
}

export interface AgentSendKitReturnInput {
  kitId: string;
  note: string;
}

export type AgentSendKitListState = AgentSendKitState;

export interface AgentSendKitListView {
  id: string;
  kit_id: string;
  title: string;
  state: AgentSendKitState;
  from: string;
  from_address: string;
  cap_per_day: number;
  approval_seconds_between: number;
  expires_at: string;
  subjects: string[];
  recipient_count: number;
  template_sha256: string;
  proposed_by: string | null;
  proposed_at: string | null;
  approved_by: string | null;
  approved_at: string | null;
  rejected_by: string | null;
  rejected_at: string | null;
  note: string | null;
  return_note: string | null;
  returned_by: string | null;
  returned_at: string | null;
  superseded_by_kit_id: string | null;
  sent_today: number;
  unsent_count: number;
  body_template?: string;
  placeholder_rules?: Record<string, string>;
  optional_lines?: number[];
  recipients?: string[];
  recipient_hashes?: string[];
  replaced?: boolean;
  approval_url?: string;
  remaining_recipients?: string[];
  return_notice_id?: string;
}

export type BulkApproveAgentInboxItemStatus =
  | 'scheduled'
  | 'approved'
  | 'already_approved'
  | 'already_rejected'
  | 'refused';

export interface BulkApproveAgentInboxItemResult {
  item_id: string;
  status: BulkApproveAgentInboxItemStatus;
  reason?: string;
  send_at?: string | null;
}

export interface BulkApproveAgentInboxSchedule {
  first_send: string | null;
  last_send: string | null;
  count: number;
  count_per_sender: Record<string, number>;
}

export interface BulkApproveAgentInboxResult {
  items: BulkApproveAgentInboxItemResult[];
  schedule: BulkApproveAgentInboxSchedule;
  approved_count: number;
  refused_count: number;
}

/** Trailing inputs for approveAgentInboxItem. Names match the old parameters. */
export interface ApproveAgentInboxItemOptions {
  note?: string | null;
  trustRecipients?: boolean;
  agentPrincipal?: boolean;
  reviewerRole?: WorkspaceRole;
  factualCorrection?: boolean;
  approvedBody?: string;
  sendAt?: Date;
  confirmUnknownOutcome?: boolean;
  calendarIncoming?: CalendarCoreIncomingRequest;
}

function sameInstant(a: Date, b: Date): boolean {
  return (
    Number.isFinite(a.getTime()) && Number.isFinite(b.getTime()) && a.getTime() === b.getTime()
  );
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  /**
   * Provenance sources trusted to send WITHOUT a registered agent: the human web
   * client and known first-party federation partners. Any other unregistered
   * source that requests 'send' is fail-safed to a staged draft (see autonomy.ts).
   * Override/extend via EMAIL_OPS_TRUSTED_COMPOSE_SOURCES (comma-separated).
   * A declared caller may use a name in this set only when reservedSourceGranted
   * says so; an omitted caller keeps the historical in-process grant.
   */
  private readonly trustedComposeSources = readTrustedComposeSources();

  constructor(
    private readonly prisma: PrismaService,
    private readonly stalwart: StalwartPort,
    private readonly connectedAccounts: ConnectedAccountsService,
    private readonly mailProvider: MailProviderPort,
    // Wave 9: the Stable approval-notification seam. Optional (last) so the
    // positional-construction unit specs stay valid; guarded on every use.
    // Dormant unless the notify webhook env is wired.
    private readonly notifier?: StableNotifierService,
    // Native RFC 8058 HTTP is a separate injectable seam so approval tests never
    // need to make a real network request. Kept last for positional test fakes.
    @Optional() private readonly nativeUnsubscribeHttp?: NativeUnsubscribeHttpPort,
    // Calendar approval is additive and optional for positional unit-test
    // constructors. When absent, a calendar draft remains pending rather than
    // being marked approved without applying the remote change.
    @Optional() private readonly calendar?: CalendarService,
    @Optional() private readonly approvalLinks?: ApprovalLinksService,
    @Optional() private readonly standingApprovals?: StandingApprovalsService,
    @Optional() private readonly suppressions?: SuppressionService,
  ) {}

  /**
   * Fire-and-forget an approval-pending ping to Stable (Wave 9). Called ONLY after
   * the staging tx has COMMITTED — a notify failure must never roll back mail
   * state, and a rolled-back stage must never have notified. The notifier itself
   * is degrade-clean/never-throws; this .catch is belt-and-braces.
   */
  private fireApprovalNotice(notice: ApprovalPendingNotice): void {
    if (!this.notifier) return;
    void this.notifier
      .notifyApprovalPending(notice)
      .catch((err) =>
        this.logger.warn(`approval notify failed for item ${notice.id}: ${(err as Error).message}`),
      );
  }

  // ── status mapping ─────────────────────────────────────────────────────

  private statusWire(status: EmailMessageStatus): string {
    return status.toLowerCase();
  }

  private modeWire(mode: EmailMode): string {
    return mode.toLowerCase();
  }

  /**
   * May this caller act THROUGH this mailbox (read its live folders / send from
   * it)? A HUMAN mailbox is a person's PRIVATE account — only its owner (ucUid)
   * may. SHARED / AGENT mailboxes are workspace resources (already workspace-
   * fenced), so any member may. This is the per-USER fence the workspaceId
   * predicate alone does not give: without it a co-member could pass another
   * member's external (gmail/microsoft) mailboxId and the server would fetch
   * THAT owner's KC-broker token — reading or sending as them. (Mirrors the
   * send-as check in composeEmail; that one is stricter — explicit "send AS" also
   * forbids AGENT boxes — so the two predicates intentionally differ.)
   */
  private async mayActThroughMailbox(
    mailbox: { ownerKind: string; ownerKey: string | null },
    ucUid: string | null,
  ): Promise<boolean> {
    return mayActThroughMailbox(this.prisma, mailbox, ucUid);
  }

  /**
   * Resolve one mailbox through the member scope before touching its provider.
   * A governed human request gets a deliberately indistinguishable 404 for a
   * mailbox outside its scope. A mailbox-scoped PAT gets the stable 403 used by
   * machine callers. Every caller, governed or not, then passes main's
   * private-HUMAN fence: scope narrows access and never widens it, so an ALL
   * member or a workspace OWNER still cannot read another member's HUMAN mailbox.
   */
  private async mailboxForCallerInTx(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
  ): Promise<MailboxAccount | null> {
    const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
    const mailbox = await tx.mailboxAccount.findFirst({ where: { id: mailboxId, workspaceId } });
    if (!mailbox) return null;
    if (scope.governed && !scope.ids.includes(mailbox.id)) {
      if (scope.patScoped) throw new MailboxOutOfScopeException();
      throw new NotFoundException('Mailbox not found.');
    }
    if (!(await this.mayActThroughMailbox(mailbox, ucUid))) return null;
    return mailbox;
  }

  /** Resolve an address through the same workspace + per-user mailbox fence. */
  private async mailboxForCallerByAddressInTx(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ucUid: string | null,
    mailboxAddress: string,
  ): Promise<MailboxAccount | null> {
    const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
    const mailbox = await tx.mailboxAccount.findFirst({
      where: {
        workspaceId,
        emailAddress: { equals: mailboxAddress, mode: 'insensitive' },
      },
    });
    if (!mailbox) return null;
    if (scope.governed && !scope.ids.includes(mailbox.id))
      throw new NotFoundException('mailbox_not_found');
    if (!(await this.mayActThroughMailbox(mailbox, ucUid))) return null;
    return mailbox;
  }

  // ── 1. list_threads_with_contact ───────────────────────────────────────

  /**
   * The mailbox threads with a contact: the live Stalwart threads (when the
   * engine is configured) UNION the workspace's own outbound thread rows (the
   * SoR), deduped by thread id, newest-first. Viewer-level (no dual SKU).
   *
   * EO-SWALLOWED-EMPTY-FIX-1 (F5): when the live engine read FAILS the merged
   * list silently holds only the workspace SoR rows. The MCP tool answer must
   * not hide that, so the read reports `engineUnavailable: true` alongside the
   * partial list; a completed read (incl. unconfigured) never sets it.
   */
  async listThreadsWithContact(
    workspaceId: string,
    ucUid: string | null,
    contactId: string,
  ): Promise<{ threads: ThreadView[]; engineUnavailable: boolean }> {
    // Resolve the scope + mailbox + address FIRST (outside the transaction) so
    // the engine call (listThreads) does not hold a DB connection across its
    // latency (Kit F92, no-timeout sweep). The transaction only does the SoR
    // read.
    const scope = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) =>
      resolveMailboxScope(tx, workspaceId, ucUid),
    );
    // The same per-user fence as the REST threads routes: only mailboxes the
    // caller may act through (never another member's HUMAN mailbox), for the
    // live read AND the SoR rows. Prefer the workspace default when readable.
    const readable = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      this.readableMailboxes(tx, workspaceId, ucUid),
    );
    const mailbox = readable.find((m) => m.isDefault) ?? readable[0] ?? null;
    const readableIds = readable.map((m) => m.id);
    const address = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      this.contactAddress(tx, workspaceId, contactId, readableIds),
    );

    // Live Stalwart threads (degrade-clean: [] when unconfigured), OUTSIDE the
    // transaction so the engine latency does not hold a DB connection. A null
    // result = the engine call FAILED (EO-SWALLOWED-EMPTY-FIX-1 F5) — the
    // merged list below is then SoR-only and the caller flags it.
    let live: StalwartThread[] = [];
    let engineUnavailable = false;
    if (mailbox && address) {
      const liveRes = await this.stalwart.listThreads(mailbox.emailAddress, address);
      if (liveRes === null) engineUnavailable = true;
      else live = liveRes;
    }

    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      // The workspace's own outbound SoR rows for this contact, projected as
      // thin threads (so a brand-new outbound the cockpit just composed shows in
      // the 360 even before the engine surfaces it).
      const own = await tx.emailMessage.findMany({
        // Explicit tenant fence (correct now while RLS is inert under the owner
        // role, and after the role flip): never read another workspace's rows.
        where: {
          workspaceId,
          contactId,
          threadId: { not: null },
          OR: [
            { mailboxAccountId: { in: readableIds } },
            ...(scope.governed ? [] : [{ mailboxAccountId: null }]),
          ],
        },
        orderBy: { createdAt: 'desc' },
      });

      const byThread = new Map<string, ThreadView>();
      for (const t of live) {
        byThread.set(t.id, {
          id: t.id,
          subject: t.subject,
          message_count: t.messageCount,
          unread: t.unread,
          flagged: t.flagged,
          last_message_at: t.lastMessageAt,
          last_snippet: t.lastSnippet,
          participants: t.participants.map((p) => ({ address: p.address, name: p.name })),
        });
      }
      for (const m of own) {
        const tid = m.threadId as string;
        if (byThread.has(tid)) continue; // live thread wins (richer).
        byThread.set(tid, {
          id: tid,
          subject: m.subject ?? null,
          message_count: 1,
          unread: false,
          last_message_at: (m.sentAt ?? m.createdAt)?.toISOString() ?? null,
          last_snippet: m.preview ?? this.snippet(m.body),
          participants: [
            ...(m.fromAddress ? [{ address: m.fromAddress, name: null }] : []),
            ...(m.toAddress ? [{ address: m.toAddress, name: null }] : []),
          ],
        });
      }
      return { threads: [...byThread.values()], engineUnavailable };
    });
  }

  // ── 2. list_thread_messages ────────────────────────────────────────────

  /**
   * The messages in a thread: live Stalwart previews UNION the SoR outbound
   * rows, deduped by message id, oldest-first. Viewer-level.
   */
  async listThreadMessages(
    workspaceId: string,
    ucUid: string | null,
    threadId: string,
    mailboxId?: string,
  ): Promise<MessageView[]> {
    return (await this.listThreadMessagesPage(workspaceId, ucUid, threadId, mailboxId)).messages;
  }

  /**
   * Thread-detail read with the additive empty-vs-unavailable `status`.
   * `listThreadMessages` stays a bare array for older MCP/federation callers.
   */
  async listThreadMessagesPage(
    workspaceId: string,
    ucUid: string | null,
    threadId: string,
    mailboxId?: string,
  ): Promise<{ messages: MessageView[]; status: MailReadStatus }> {
    // Resolve the scope + mailbox FIRST (outside the transaction) so the
    // engine call (listThreadMessages / getThreadDetail) does not hold a DB
    // connection across its latency (Kit F92, no-timeout sweep). The
    // transaction only does the SoR read.
    const scope = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) =>
      resolveMailboxScope(tx, workspaceId, ucUid),
    );
    // F4: the readable set is computed once; the default pick and the SoR
    // filter are both derived from it. With no mailbox resolved the SoR read
    // is limited to readable mailboxes (an empty set reads nothing).
    let mailbox: MailboxAccount | null = null;
    let readableIds: string[] = [];
    if (mailboxId) {
      mailbox = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
        this.mailboxForCallerInTx(tx, workspaceId, ucUid, mailboxId),
      );
    } else {
      const readable = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
        this.readableMailboxes(tx, workspaceId, ucUid),
      );
      mailbox = pickDefaultMailbox(readable);
      if (!mailbox) readableIds = readable.map((m) => m.id);
    }

    // An ungoverned direct caller still gets the old empty response when it
    // names another HUMAN mailbox. A governed caller was rejected above with
    // a 404, before any SoR or provider read.
    if (mailboxId && !mailbox) return { messages: [], status: 'ok' as const };

    // ⚠️ PER-USER FENCE: before ANY branch, for EVERY mailbox kind. This
    // method returns FULL MESSAGE BODIES, so an unfenced sovereign path is
    // the most sensitive read in the service. The check previously sat inside
    // the external-provider branch only, leaving James-hosted mail readable
    // by any co-member of the workspace.
    if (mailbox && !(await this.mayActThroughMailbox(mailbox, ucUid))) {
      return { messages: [], status: 'ok' as const };
    }

    // Engine read OUTSIDE the transaction so the engine latency does not hold
    // a DB connection (Kit F92).
    let live: MessageView[] = [];
    let status: MailReadStatus = 'ok';
    if (mailbox && this.mailProvider.handles(mailbox)) {
      const raw = await this.mailProvider.listThreadMessages(mailbox, threadId);
      const parsed = unwrapThreadMessages<MessageView>(raw);
      live = parsed.messages;
      status = parsed.status;
    } else if (mailbox) {
      // webmail wave: the FULL detail (bodies/cc/threading headers/read
      // state/attachments), a superset of the previous previews-only read.
      const details = await this.stalwart.getThreadDetail(mailbox.emailAddress, threadId);
      live = details.map((m) => this.toDetailedMessageView(m));
    }

    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const own = await tx.emailMessage.findMany({
        where: {
          workspaceId,
          threadId,
          ...(mailbox
            ? { mailboxAccountId: mailbox.id }
            : { mailboxAccountId: { in: readableIds } }),
        },
        orderBy: { createdAt: 'asc' },
      });

      const byId = new Map<string, MessageView>();
      for (const m of live) byId.set(m.id, m);
      for (const m of own) {
        if (byId.has(m.id)) continue;
        byId.set(m.id, {
          id: m.id,
          thread_id: m.threadId ?? threadId,
          from: m.fromAddress ? { address: m.fromAddress, name: null } : null,
          to: m.toAddress ? [{ address: m.toAddress, name: null }] : [],
          subject: m.subject ?? null,
          sent_at: (m.sentAt ?? m.createdAt)?.toISOString() ?? null,
          preview: m.preview ?? this.snippet(m.body),
          direction: m.direction.toLowerCase(),
        });
      }
      const messages = [...byId.values()];
      if (mailbox) {
        await this.rememberContactsFromMessages(
          tx,
          workspaceId,
          mailbox.id,
          mailbox.emailAddress,
          messages,
        );
      }
      // SoR rows can still populate the thread when the provider is down; if we
      // have messages to show, the read is `ok`.
      return { messages, status: messages.length > 0 ? 'ok' : status };
    });
  }

  /**
   * The mailbox's recent threads — the human email client's inbox list.
   * Search+paging (webmail wave): `query` is a JMAP full-text filter, `offset`
   * pages through the folder. Workspace-scoped.
   *
   * Sourcing (webmail wave): for a JMAP-backed (sovereign) mailbox, live
   * engine threads for the requested folder are now fetched directly — JMAP's
   * own Mailbox role IS authoritative folder membership for real mail. The
   * local ThreadDisposition overlay continues to govern ONLY the thin
   * locally-composed SoR rows that have no live JMAP counterpart yet (the
   * SAME "live wins" dedup pattern listThreadsWithContact already uses), so a
   * pre-existing disposition-only thread keeps working exactly as before while
   * live mail now correctly appears. That local supplement is only merged in
   * on the plain, first-page call (no `query`, offset===0) — a search or a
   * page beyond the first is answered purely from the live, paged JMAP result
   * (mixing in an un-paged, unfiltered local supplement there would be wrong).
   */

  /**
   * Page result for a mailbox inbox list with honest paging metadata.
   * External accounts (Gmail/Graph) page by opaque pageToken; sovereign JMAP
   * pages by numeric offset. Prefer this over {@link listMailboxInbox} when the
   * caller needs next_page_token / has_more.
   */
  async listMailboxInboxPage(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    limit = 50,
    folder: MailFolder = 'inbox',
    query?: string | null,
    offset = 0,
    pageToken?: string | null,
  ): Promise<{
    threads: ThreadView[];
    nextPageToken: string | null;
    hasMore: boolean;
    pagingMode: 'offset' | 'page_token';
    searchSupported: boolean;
    reason: string | null;
    status: MailReadStatus;
    /**
     * EO-SILENT-F1b: true when the LIVE read FAILED but the page may still be
     * serving merged mirror rows. The read status remains provider_error for
     * every failed live read, including one with saved rows.
     */
    liveUnavailable: boolean;
  }> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const mailbox = await this.mailboxForCallerInTx(tx, workspaceId, ucUid, mailboxId);
      if (!mailbox) {
        return {
          threads: [],
          nextPageToken: null,
          hasMore: false,
          pagingMode: 'offset',
          searchSupported: true,
          reason: null,
          status: 'ok' as const,
          liveUnavailable: false,
        };
      }
      if (this.mailProvider.handles(mailbox)) {
        const page = await this.mailProvider.listInbox(mailbox, {
          folder,
          limit,
          query,
          pageToken,
          offset,
        });
        return {
          threads: page.threads,
          nextPageToken: page.nextPageToken,
          hasMore: page.hasMore,
          pagingMode: 'page_token' as const,
          searchSupported: page.searchSupported,
          reason: page.reason,
          status: parseMailReadStatus(page.status),
          liveUnavailable: false,
        };
      }

      // Sovereign (JMAP) path: reuse listMailboxInbox rows; offset paging.
      // EO-SILENT-F1: a FAILED live JMAP read is honest, not an empty inbox:
      // status is provider_error even when saved mirror rows are available.
      // The page also carries liveUnavailable so the UI can label those rows
      // as stale while still showing them.
      const { threads, liveError } = await this.listMailboxInboxWithStatus(
        workspaceId,
        ucUid,
        mailboxId,
        limit,
        folder,
        query,
        offset,
        pageToken,
      );
      return {
        threads,
        nextPageToken: null,
        hasMore: threads.length >= limit,
        pagingMode: 'offset' as const,
        searchSupported: true,
        reason: null,
        status: liveError ? 'provider_error' : 'ok',
        liveUnavailable: liveError,
      };
    });
  }

  async listMailboxInbox(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    limit = 50,
    folder: MailFolder = 'inbox',
    query?: string | null,
    offset = 0,
    pageToken?: string | null,
  ): Promise<ThreadView[]> {
    const { threads } = await this.listMailboxInboxWithStatus(
      workspaceId,
      ucUid,
      mailboxId,
      limit,
      folder,
      query,
      offset,
      pageToken,
    );
    return threads;
  }

  /**
   * The listMailboxInbox body plus the EO-SILENT-F1 honesty flag: `liveError`
   * is true when the live JMAP folder read FAILED (engine outage); the caller
   * turns that into status provider_error instead of an empty/ok inbox.
   */
  private async listMailboxInboxWithStatus(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    limit = 50,
    folder: MailFolder = 'inbox',
    query?: string | null,
    offset = 0,
    pageToken?: string | null,
  ): Promise<{ threads: ThreadView[]; liveError: boolean }> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const mailbox = await this.mailboxForCallerInTx(tx, workspaceId, ucUid, mailboxId);
      if (!mailbox) return { threads: [], liveError: false };

      // External account (gmail / microsoft): the provider folders are
      // authoritative — fetch the live folder threads through the provider (the
      // KC-broker token + the cleaner-engine). Degrade-clean: [] when the account
      // isn't connected or the engine is dormant.
      //
      // HONEST search + paging: query is mapped onto the provider's native search
      // (Gmail `q`); paging uses an opaque pageToken. A numeric offset without a
      // pageToken yields an empty page — never a silent re-serve of page 1.
      if (this.mailProvider.handles(mailbox)) {
        const page = await this.mailProvider.listInbox(mailbox, {
          folder,
          limit,
          query,
          pageToken,
          offset,
        });
        return { threads: page.threads, liveError: false };
      }

      const addr = mailbox.emailAddress;

      // webmail wave: the live, folder-scoped (+ searched + paged) JMAP threads.
      const live = await this.liveFolderThreads(addr, folder, limit, offset, query);

      // A search or any page beyond the first is answered purely from the live
      // result — correct paging/filtering needs the engine's own position+text
      // semantics, which the local-only supplement below doesn't have. Still
      // overlay-filter it so a triaged-out thread never shows in the wrong folder.
      if ((query && query.trim()) || offset > 0) {
        return {
          threads: await this.overlayFilterThreads(tx, workspaceId, live.threads, folder),
          liveError: live.error,
        };
      }

      // Folder membership is a MESSAGE property. Load every SoR message the
      // mailbox participates in, then keep a thread when at least one message
      // belongs to the requested folder. In particular, an outbound SENT-only
      // thread is not an Inbox thread merely because its address appears in the
      // thread's participants; a mixed received+sent thread remains in Inbox.
      const scope: Prisma.EmailMessageWhereInput = {
        OR: [{ fromAddress: addr }, { toAddress: addr }],
      };

      const msgs = await tx.emailMessage.findMany({
        where: { workspaceId, threadId: { not: null }, ...scope },
        orderBy: { createdAt: 'desc' },
        take: 300,
      });

      const byThread = new Map<
        string,
        {
          id: string;
          subject: string | null;
          count: number;
          last: Date;
          snippet: string | null;
          participants: Set<string>;
          messages: {
            direction: EmailDirection;
            status: EmailMessageStatus;
            fromAddress: string | null;
            toAddress: string | null;
          }[];
        }
      >();
      for (const m of msgs) {
        const tid = m.threadId as string;
        const when = m.sentAt ?? m.createdAt ?? new Date(0);
        const cur = byThread.get(tid);
        if (!cur) {
          byThread.set(tid, {
            id: tid,
            subject: m.subject ?? null,
            count: 1,
            last: when,
            snippet: m.preview ?? this.snippet(m.body),
            participants: new Set([m.toAddress].filter((a): a is string => !!a)),
            messages: [
              {
                direction: m.direction,
                status: m.status,
                fromAddress: m.fromAddress,
                toAddress: m.toAddress,
              },
            ],
          });
        } else {
          cur.count += 1;
          cur.messages.push({
            direction: m.direction,
            status: m.status,
            fromAddress: m.fromAddress,
            toAddress: m.toAddress,
          });
          if (m.toAddress) cur.participants.add(m.toAddress);
          if (when.getTime() > cur.last.getTime()) {
            cur.last = when;
            cur.snippet = m.preview ?? this.snippet(m.body);
            cur.subject = cur.subject ?? m.subject ?? null;
          }
        }
      }

      const sorted = [...byThread.values()].sort((a, b) => b.last.getTime() - a.last.getTime());

      // Merge the disposition overlay (default INBOX for any thread with no row),
      // then narrow to the requested folder. NOTE: the take:300 scan above bounds
      // how far back triaged threads surface — fine for the thin SoR today; the
      // engine-backed inbound path will index received mail directly.
      const dispoRows = await tx.threadDisposition.findMany({
        where: { workspaceId, threadId: { in: sorted.map((t) => t.id) } },
      });
      const dispoBy = new Map(dispoRows.map((d) => [d.threadId, d.disposition]));
      const effective = (id: string): MessageDisposition =>
        dispoBy.get(id) ?? MessageDisposition.INBOX;

      const visible = sorted.filter((t) => {
        const d = effective(t.id);
        const hasInboxMessage = t.messages.some(
          (message) =>
            message.direction === EmailDirection.RECEIVED &&
            message.toAddress?.toLowerCase() === addr.toLowerCase(),
        );
        const hasSentMessage = t.messages.some(
          (message) =>
            message.direction === EmailDirection.SENT &&
            message.fromAddress?.toLowerCase() === addr.toLowerCase(),
        );
        const hasDraftMessage = t.messages.some(
          (message) =>
            (message.direction === EmailDirection.DRAFT ||
              message.status === EmailMessageStatus.DRAFT) &&
            message.fromAddress?.toLowerCase() === addr.toLowerCase(),
        );
        switch (folder) {
          case 'archive':
            return d === MessageDisposition.ARCHIVE;
          case 'spam':
            return d === MessageDisposition.SPAM;
          case 'trash':
            return d === MessageDisposition.TRASH;
          case 'inbox':
            // Inbox hides anything triaged out (archive / trash / spam) and
            // requires an actual received message in this mailbox.
            return d === MessageDisposition.INBOX && hasInboxMessage;
          case 'sent':
            return hasSentMessage;
          case 'drafts':
            return hasDraftMessage;
          default:
            return true;
        }
      });

      const localThreads: ThreadView[] = visible.slice(0, limit).map((t) => ({
        id: t.id,
        subject: t.subject,
        message_count: t.count,
        unread: false,
        last_message_at: t.last.toISOString(),
        last_snippet: t.snippet,
        participants: [...t.participants].map((address) => ({ address, name: null })),
        disposition: effective(t.id),
      }));

      // Live JMAP threads win on id collision (richer/authoritative); local-only
      // rows fill in anything the engine hasn't (yet) surfaced.
      const byId = new Map<string, ThreadView>();
      for (const t of live.threads) byId.set(t.id, t);
      for (const t of localThreads) if (!byId.has(t.id)) byId.set(t.id, t);
      const merged = [...byId.values()].sort((a, b) => this.threadTime(b) - this.threadTime(a));
      // Overlay-filter the LIVE half too: a thread just archived/trashed must not
      // reappear in the inbox from the live JMAP result before James finishes the
      // move (the "triage undoes itself" bug). The overlay is view-authoritative.
      const filtered = await this.overlayFilterThreads(tx, workspaceId, merged, folder);
      return { threads: filtered.slice(0, limit), liveError: live.error };
    });
  }

  /** ISO `last_message_at` -> epoch ms (0 for null/unparseable), for merge-sorting ThreadViews. */
  private threadTime(t: ThreadView): number {
    return t.last_message_at ? Date.parse(t.last_message_at) || 0 : 0;
  }

  /**
   * Live, folder-scoped (+ searched + paged) JMAP threads for one mailbox,
   * mapped onto the ThreadView wire shape. Degrade-clean: [] when the engine
   * isn't configured (StalwartPort.listFolderThreads never throws). EO-SILENT-F1:
   * `error: true` means the engine CALL failed; the empty list is then an
   * outage, not an empty folder, and the caller must not answer `ok`.
   */
  private async liveFolderThreads(
    address: string,
    folder: MailFolder,
    limit: number,
    offset: number,
    query?: string | null,
    mailboxId?: string | null,
  ): Promise<{ threads: ThreadView[]; error: boolean }> {
    if (!this.stalwart.isConfigured()) return { threads: [], error: false };
    const res = await this.stalwart.listFolderThreads(address, {
      folder,
      limit,
      offset,
      query: query ?? null,
      // A custom-folder id scopes the query straight to that mailbox (folder ignored).
      mailboxId: mailboxId ?? null,
    });
    return {
      threads: (res.threads ?? []).map((t) => ({
        id: t.id,
        subject: t.subject,
        message_count: t.messageCount,
        unread: t.unread,
        flagged: t.flagged,
        last_message_at: t.lastMessageAt,
        last_snippet: t.lastSnippet,
        participants: t.participants.map((p) => ({ address: p.address, name: p.name })),
        has_attachments: t.hasAttachments,
      })),
      error: res.error === true,
    };
  }

  // ── webmail wave: unified inbox / counts / read state / blobs / bulk ────

  /**
   * The workspace mailboxes this caller may READ through (workspace-fenced +
   * the per-user HUMAN-mailbox fence). Shared helper for the aggregate/counts
   * fan-outs. Runs inside the caller's tx.
   */
  private async readableMailboxes(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ucUid: string | null,
  ): Promise<MailboxAccount[]> {
    const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
    const all = await tx.mailboxAccount.findMany({
      where: { workspaceId, active: true },
      orderBy: { createdAt: 'asc' },
    });
    const out: MailboxAccount[] = [];
    for (const mb of all) {
      // Scope only ever narrows: a governed member must have the mailbox in
      // scope, and the per-user HUMAN-mailbox fence applies to every caller
      // (as on main). ALL scope never opens another member's private mailbox.
      if (scope.governed && !scope.ids.includes(mb.id)) continue;
      if (await this.mayActThroughMailbox(mb, ucUid)) out.push(mb);
    }
    return out;
  }

  /**
   * The mailbox a caller falls back to when none is named: the workspace
   * default when the caller may read it, else the first readable one, else
   * null. Never another member's HUMAN mailbox.
   */
  private async defaultReadableMailbox(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ucUid: string | null,
  ): Promise<MailboxAccount | null> {
    return pickDefaultMailbox(await this.readableMailboxes(tx, workspaceId, ucUid));
  }

  /**
   * UNIFIED INBOX (webmail wave): fan out across ALL workspace mailboxes the
   * caller may read, CONCURRENTLY (Promise.allSettled — one failing account
   * never fails the whole response, it is simply omitted), merge-sort by
   * last-activity desc, and apply `limit` AFTER the merge. Every item carries
   * `mailbox_id` + `mailbox_address`. `offset` pages each account (plain row
   * offset per account, exactly like the single-mailbox list) — a full page
   * (length == limit) still means "may have more".
   */
  async listAggregateInbox(
    workspaceId: string,
    ucUid: string | null,
    folder: MailFolder = 'inbox',
    limit = 50,
    query?: string | null,
    offset = 0,
  ): Promise<ThreadView[]> {
    const mailboxes = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      this.readableMailboxes(tx, workspaceId, ucUid),
    );
    // Bounded + timed fan-out: at most MAILBOX_FANOUT_CONCURRENCY reads in flight,
    // each capped at MAILBOX_FANOUT_TIMEOUT_MS so one slow provider can't stall
    // the whole aggregate. A failed/timed-out mailbox is a rejected slot we omit
    // (partial results) — never a 500 (the degrade-clean contract the FE relies on).
    const settled = await mapWithConcurrency(mailboxes, MAILBOX_FANOUT_CONCURRENCY, (mb) =>
      withTimeout(
        this.listMailboxInbox(workspaceId, ucUid, mb.id, limit, folder, query, offset).then(
          (threads) =>
            threads.map((t) => ({ ...t, mailbox_id: mb.id, mailbox_address: mb.emailAddress })),
        ),
        MAILBOX_FANOUT_TIMEOUT_MS,
        `aggregate inbox read for ${mb.emailAddress}`,
      ),
    );
    const merged: ThreadView[] = [];
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        merged.push(...r.value);
      } else {
        this.logger.warn(
          `aggregate inbox: mailbox ${mailboxes[i]?.emailAddress ?? '?'} failed (${(r.reason as Error)?.message ?? r.reason}) — omitted from the merged view`,
        );
      }
    });
    // Dedupe defensively (same thread id seen under one mailbox only), then merge-
    // sort DETERMINISTICALLY: newest first, with stable tiebreaks (mailbox, then
    // thread id) so equal timestamps across mailboxes always order the same way.
    const seen = new Set<string>();
    const deduped = merged.filter((t) => {
      const key = `${t.mailbox_id ?? ''}:${t.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    deduped.sort((a, b) => {
      const dt = this.threadTime(b) - this.threadTime(a);
      if (dt !== 0) return dt;
      const ma = (a.mailbox_address ?? '').localeCompare(b.mailbox_address ?? '');
      if (ma !== 0) return ma;
      return a.id.localeCompare(b.id);
    });
    return deduped.slice(0, limit);
  }

  /**
   * UNIFIED INBOX with an HONEST search-capability signal (agent/MCP wave).
   *
   * Same fan-out + merge as {@link listAggregateInbox}, but each mailbox is read
   * through {@link listMailboxInboxPage} so we can surface whether the query was
   * actually applied. `searchSupported` is the AND over every readable mailbox:
   * it is `false` if ANY searched mailbox could not honour the filter (e.g. a
   * Microsoft account handed an operator query it can't express), so the caller
   * knows the merged result may be under-inclusive rather than treating an empty
   * merge as an authoritative "no matches". Sovereign (James) mailboxes always
   * support the query grammar, so a workspace with only sovereign + Gmail boxes
   * reports `true`. A timed-out / failed mailbox is omitted from the merge AND
   * pessimistically drops `searchSupported` to `false` when a query is present
   * (we can't prove it was searched).
   */
  async listAggregateInboxPage(
    workspaceId: string,
    ucUid: string | null,
    folder: MailFolder = 'inbox',
    limit = 50,
    query?: string | null,
    offset = 0,
  ): Promise<{
    threads: ThreadView[];
    searchSupported: boolean;
    hasMore: boolean;
    status: MailReadStatus;
  }> {
    const mailboxes = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      this.readableMailboxes(tx, workspaceId, ucUid),
    );
    const hasQuery = !!(query && query.trim());
    const settled = await mapWithConcurrency(mailboxes, MAILBOX_FANOUT_CONCURRENCY, (mb) =>
      withTimeout(
        this.listMailboxInboxPage(workspaceId, ucUid, mb.id, limit, folder, query, offset).then(
          (page) => ({
            threads: page.threads.map((t) => ({
              ...t,
              mailbox_id: mb.id,
              mailbox_address: mb.emailAddress,
            })),
            searchSupported: page.searchSupported,
            status: page.status,
          }),
        ),
        MAILBOX_FANOUT_TIMEOUT_MS,
        `aggregate inbox search for ${mb.emailAddress}`,
      ),
    );
    const merged: ThreadView[] = [];
    const readStatuses: MailReadStatus[] = [];
    // Start true; any unsearched/failed mailbox (when a query is present) makes
    // the merged answer potentially incomplete → report false, honestly.
    let searchSupported = true;
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        merged.push(...r.value.threads);
        readStatuses.push(r.value.status);
        if (hasQuery && !r.value.searchSupported) searchSupported = false;
      } else {
        this.logger.warn(
          `aggregate inbox search: mailbox ${mailboxes[i]?.emailAddress ?? '?'} failed (${(r.reason as Error)?.message ?? r.reason}) — omitted; search coverage marked incomplete`,
        );
        readStatuses.push('engine_unreachable');
        if (hasQuery) searchSupported = false;
      }
    });
    const seen = new Set<string>();
    const deduped = merged.filter((t) => {
      const key = `${t.mailbox_id ?? ''}:${t.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    deduped.sort((a, b) => {
      const dt = this.threadTime(b) - this.threadTime(a);
      if (dt !== 0) return dt;
      const ma = (a.mailbox_address ?? '').localeCompare(b.mailbox_address ?? '');
      if (ma !== 0) return ma;
      return a.id.localeCompare(b.id);
    });
    const threads = deduped.slice(0, limit);
    return {
      threads,
      searchSupported,
      hasMore: deduped.length > limit,
      status: mergeMailReadStatus(readStatuses, threads.length),
    };
  }

  /**
   * COUNTS (webmail wave): the Inbox unread/total per workspace mailbox, via
   * the engine's Mailbox surface (JMAP role:inbox), fetched CONCURRENTLY. A
   * failing / unsupported account becomes a zeroed entry with `error: true`
   * rather than being dropped (the client renders the mailbox row either way).
   */
  async getWorkspaceMailCounts(
    workspaceId: string,
    ucUid: string | null,
  ): Promise<MailboxCountsView[]> {
    const mailboxes = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      this.readableMailboxes(tx, workspaceId, ucUid),
    );
    // Same bounded + timed fan-out as the aggregate: a slow account times out
    // into a rejected slot (→ error:true below) instead of stalling the row.
    const settled = await mapWithConcurrency(mailboxes, MAILBOX_FANOUT_CONCURRENCY, (mb) => {
      // External-provider mailboxes read their inbox counts through the engine
      // (Gmail label counts / Graph mailFolders/inbox). null (unconnected /
      // dormant / expired token) still falls through to error:true below.
      if (this.mailProvider.handles(mb)) {
        return withTimeout(
          this.mailProvider.getInboxCounts(mb),
          MAILBOX_FANOUT_TIMEOUT_MS,
          `mail counts for ${mb.emailAddress}`,
        );
      }
      return withTimeout(
        this.stalwart.getMailboxCounts(mb.emailAddress),
        MAILBOX_FANOUT_TIMEOUT_MS,
        `mail counts for ${mb.emailAddress}`,
      );
    });
    return mailboxes.map((mb, i) => {
      const r = settled[i];
      const counts = r.status === 'fulfilled' ? r.value : null;
      if (r.status === 'rejected') {
        this.logger.warn(
          `mail counts: mailbox ${mb.emailAddress} failed (${(r.reason as Error)?.message ?? r.reason}) — zeroed entry`,
        );
      }
      return counts
        ? {
            mailbox_id: mb.id,
            address: mb.emailAddress,
            inbox_unread: counts.inboxUnread,
            inbox_total: counts.inboxTotal,
          }
        : {
            mailbox_id: mb.id,
            address: mb.emailAddress,
            inbox_unread: 0,
            inbox_total: 0,
            error: true,
          };
    });
  }

  /**
   * READ STATE (webmail wave): set/clear `$seen` on every message in a thread
   * via the engine (JMAP Email/set) — or, for an EXTERNAL (Gmail/M365) mailbox,
   * flip the REAL provider read state through the MailProviderPort (triage
   * parity: the actual Gmail box changes, not just this app's view).
   * `updated:false` means the engine/provider could not apply it (unknown
   * thread / not connected / dormant engine) — degrade-clean, not an error.
   * The mailbox is workspace-fenced + per-user fenced like every other
   * mailbox-scoped read/write.
   */
  async setThreadReadState(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    threadId: string,
    read: boolean,
  ): Promise<{ thread_id: string; read: boolean; updated: boolean }> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox) {
      return { thread_id: threadId, read, updated: false };
    }
    if (this.mailProvider.handles(mailbox)) {
      const updated = await this.mailProvider.setThreadRead(mailbox, threadId, read);
      return { thread_id: threadId, read, updated };
    }
    const updated = await this.stalwart.setThreadRead(mailbox.emailAddress, threadId, read);
    return { thread_id: threadId, read, updated };
  }

  async setThreadFlagState(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    threadId: string,
    flags: { flagged?: boolean; seen?: boolean },
  ): Promise<{ thread_id: string; flagged?: boolean; seen?: boolean; updated: boolean }> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox) {
      return { thread_id: threadId, ...flags, updated: false };
    }
    if (this.mailProvider.handles(mailbox)) {
      // External: reconcile the real Gmail/M365 star/flag so it persists.
      // `flagged` is the only flag the provider star maps to; a `seen`-only
      // call goes through setThreadReadState, so honour whichever is present.
      let updated = false;
      if (flags.flagged !== undefined) {
        updated = await this.mailProvider.setThreadFlagged(mailbox, threadId, flags.flagged);
      }
      if (flags.seen !== undefined) {
        const readUpdated = await this.mailProvider.setThreadRead(mailbox, threadId, flags.seen);
        updated = updated || readUpdated;
      }
      return { thread_id: threadId, ...flags, updated };
    }
    const updated = await this.stalwart.setThreadFlags(mailbox.emailAddress, threadId, flags);
    return { thread_id: threadId, ...flags, updated };
  }

  /**
   * ATTACHMENT DOWNLOAD (webmail wave): fetch one blob's bytes from the
   * engine's blob store, scoped to the mailbox's account. Null when the
   * mailbox is out of reach, the engine can't serve blobs, or the blob is
   * unknown — the controller maps null to 404 (never a 500).
   */
  async downloadAttachment(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    blobId: string,
    maxBytes?: number,
  ): Promise<{
    data: Buffer;
    contentType: string | null;
    filename?: string | null;
    tooBig?: boolean;
    size?: number;
  } | null> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox) return null;
    if (this.mailProvider.handles(mailbox)) {
      // External: the reader carries a composite blob_id `${messageId}::${attachmentId}`
      // because Gmail/Graph address bytes per-message, not by a global blob store.
      const sep = blobId.indexOf('::');
      if (sep < 0) return null;
      const messageId = blobId.slice(0, sep);
      const attachmentId = blobId.slice(sep + 2);
      if (!messageId || !attachmentId) return null;
      const res = await this.mailProvider.downloadAttachment(mailbox, messageId, attachmentId);
      // filename is ADDITIVE (Graph carries it; Gmail's attachments.get does not) —
      // callers that need a name when it's null backfill from thread metadata.
      // EO-PATH R4.1: honour the caller's download cap on this lane too. The
      // provider API hands us the whole part (no size metadata to precheck),
      // so the cap is applied to the fetched bytes: over-cap answers the same
      // `tooBig` shape the sovereign lane uses (empty data + size) and the
      // route maps it to 413 / a capped MCP error instead of serving it whole.
      if (res && maxBytes !== undefined && res.data.length > maxBytes) {
        return {
          data: Buffer.alloc(0),
          contentType: null,
          filename: res.filename ?? null,
          tooBig: true,
          size: res.data.length,
        };
      }
      return res ? { data: res.data, contentType: res.contentType, filename: res.filename } : null;
    }
    // Sovereign blob store: pass the cap so an over-size blob is refused on its
    // size metadata before the bytes are buffered (EO-UP-1).
    return this.stalwart.downloadBlob(mailbox.emailAddress, blobId, maxBytes);
  }

  /**
   * ATTACHMENT UPLOAD (webmail wave): push a file into the engine's blob store
   * under the mailbox's account; the returned blob_id is later referenced by a
   * compose. Null when the mailbox is out of reach or the engine can't accept
   * uploads — the controller maps null to 501 (never a 500).
   */
  async uploadAttachment(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    file: Buffer,
    type: string,
    filename: string,
  ): Promise<{ blob_id: string; name: string; type: string; size: number } | null> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox) return null;
    if (this.mailProvider.handles(mailbox)) {
      // External (Gmail/M365): no James blob store, so stage the bytes in the
      // RLS-fenced outbound_attachments table; the row id is the compose blob_id,
      // resolved + streamed to the provider at send time, then deleted.
      const row = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
        tx.outboundAttachment.create({
          data: {
            workspaceId,
            mailboxId: mailbox.id,
            filename,
            mimeType: type,
            size: file.length,
            bytes: file,
          },
          select: { id: true },
        }),
      );
      return { blob_id: row.id, name: filename, type, size: file.length };
    }
    const up = await this.stalwart.uploadBlob(mailbox.emailAddress, file, type, filename);
    if (!up) return null;
    return { blob_id: up.blobId, name: filename, type: up.type, size: up.size };
  }

  /**
   * Read staged external bytes WITHOUT consuming the rows. Used for the
   * provider-side draft mirror and by the send lane (EO-ATTACH-RETRY-1),
   * which consumes only after the provider accepted (or the outcome is
   * unknown and the bytes may have left).
   */
  private async readOutboundAttachments(
    mailbox: MailboxAccount,
    blobIds: string[],
  ): Promise<{ id: string; filename: string; mimeType: string; contentBase64: string }[]> {
    if (!blobIds.length) return [];
    return this.prisma.withWorkspace(mailbox.workspaceId, null, async (tx) => {
      const rows = await tx.outboundAttachment.findMany({
        where: { id: { in: [...new Set(blobIds)] }, mailboxId: mailbox.id },
      });
      const byId = new Map(rows.map((row) => [row.id, row]));
      return blobIds
        .map((id) => byId.get(id))
        .filter((row): row is NonNullable<typeof row> => !!row)
        .map((row) => ({
          id: row.id,
          filename: row.filename,
          mimeType: row.mimeType,
          contentBase64: Buffer.from(row.bytes).toString('base64'),
        }));
    });
  }

  /**
   * EO-ATTACH-RETRY-1: consume (DELETE) staged external outbound-attachment
   * rows AFTER the provider accepted the send, or after an unknown outcome
   * where the bytes may have left (a blind retry must not re-send them).
   * Called with the ids that were resolved and handed to the provider, scoped
   * to the mailbox's workspace via RLS. Degrade-clean: a failed delete is
   * logged, never raised - the mail already left (or may have), and a leftover
   * row can never become an attachment-less send (a missing row still refuses
   * the send at the resolve step).
   */
  private async consumeOutboundAttachments(
    mailbox: MailboxAccount,
    blobIds: string[],
  ): Promise<void> {
    if (!blobIds.length) return;
    try {
      await this.prisma.withWorkspace(mailbox.workspaceId, null, async (tx) => {
        await tx.outboundAttachment.deleteMany({
          where: { id: { in: [...new Set(blobIds)] }, mailboxId: mailbox.id },
        });
      });
    } catch (err) {
      this.logger.warn(
        `could not consume staged outbound attachment rows after send (mailbox ${mailbox.id}): ${(err as Error).message}`,
      );
    }
  }

  /**
   * The read/unread half of BULK (webmail wave): the bulk route is
   * workspace-level (no mailbox in the path) while thread ids live per-account
   * — so try each readable mailbox in turn until one accepts the toggle.
   * Sovereign boxes go through the JMAP engine; EXTERNAL (Gmail/M365) boxes go
   * through the MailProviderPort so the REAL provider read state flips too
   * (a foreign thread id simply comes back false and the loop moves on).
   * Bounded: bulk lists are small and the loop stops at the first success per
   * thread. False = no account knew the thread.
   */
  async setThreadReadAcrossMailboxes(
    workspaceId: string,
    ucUid: string | null,
    threadId: string,
    read: boolean,
  ): Promise<boolean> {
    const mailboxes = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      this.readableMailboxes(tx, workspaceId, ucUid),
    );
    for (const mb of mailboxes) {
      if (this.mailProvider.handles(mb)) {
        if (await this.mailProvider.setThreadRead(mb, threadId, read)) return true;
        continue;
      }
      if (await this.stalwart.setThreadRead(mb.emailAddress, threadId, read)) return true;
    }
    return false;
  }

  /** The James folder a disposition maps to (SPAM lives in the junk folder). */
  private dispositionFolder(disposition: MessageDisposition): MailFolder {
    switch (disposition) {
      case MessageDisposition.ARCHIVE:
        return 'archive';
      case MessageDisposition.TRASH:
        return 'trash';
      case MessageDisposition.SPAM:
        return 'spam';
      default:
        return 'inbox';
    }
  }

  /**
   * Reconcile a thread's folder placement into the ACTUAL mailbox (the overlay's
   * move half). Like the read toggle, the caller path is workspace-level while
   * thread ids are per-account — so try each readable mailbox until one owns the
   * thread. Sovereign boxes move via James (JMAP Email/set); EXTERNAL (Gmail/M365)
   * boxes reconcile ARCHIVE/TRASH/SPAM/INBOX-restore through the MailProviderPort
   * so the triage is REAL in the provider mailbox too. Returns { moved, lane }:
   * moved:true when a real move happened, with lane naming which mailbox KIND
   * accepted it ('sovereign' James vs 'external' Gmail/M365); moved:false +
   * lane:null when no account knew the thread. Best-effort: never throws, so a
   * degraded engine/provider can't block the overlay write that follows.
   */
  async moveThreadToFolderAcrossMailboxes(
    workspaceId: string,
    ucUid: string | null,
    threadId: string,
    disposition: MessageDisposition,
  ): Promise<{ moved: boolean; lane: 'external' | 'sovereign' | null }> {
    const folder = this.dispositionFolder(disposition);
    const mailboxes = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      this.readableMailboxes(tx, workspaceId, ucUid),
    );
    for (const mb of mailboxes) {
      if (this.mailProvider.handles(mb)) {
        try {
          if (
            disposition === MessageDisposition.ARCHIVE &&
            (await this.mailProvider.archiveThread(mb, threadId))
          ) {
            return { moved: true, lane: 'external' };
          }
          if (
            disposition === MessageDisposition.TRASH &&
            (await this.mailProvider.trashThread(mb, threadId))
          ) {
            return { moved: true, lane: 'external' };
          }
          if (
            disposition === MessageDisposition.SPAM &&
            (await this.mailProvider.spamThread(mb, threadId))
          ) {
            return { moved: true, lane: 'external' };
          }
          if (
            disposition === MessageDisposition.INBOX &&
            (await this.mailProvider.restoreThreadToInbox(mb, threadId))
          ) {
            return { moved: true, lane: 'external' };
          }
        } catch {
          // degrade-clean: try the next mailbox
        }
        continue;
      }
      try {
        if (await this.stalwart.moveThreadToFolder(mb.emailAddress, threadId, folder)) {
          return { moved: true, lane: 'sovereign' };
        }
      } catch {
        // degrade-clean: try the next mailbox
      }
    }
    return { moved: false, lane: null };
  }

  /**
   * Is this thread known to the SOVEREIGN lane — i.e. can the overlay row change
   * what any reader actually sees? Sovereign reads merge the overlay over James;
   * external (Gmail/M365) reads NEVER consult it. Checked via the SoR
   * (emailMessage rows carry the JMAP thread id) first, then a live engine probe
   * of the sovereign mailboxes (best-effort; a dormant engine just can't confirm).
   */
  private async threadKnownToSovereignLane(
    workspaceId: string,
    ucUid: string | null,
    threadId: string,
  ): Promise<boolean> {
    const known = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      resolveMailboxScope(tx, workspaceId, ucUid).then((scope) =>
        tx.emailMessage.findFirst({
          where: {
            workspaceId,
            threadId,
            ...(scope.governed ? { mailboxAccountId: { in: scope.ids } } : {}),
          },
          select: { id: true },
        }),
      ),
    );
    if (known) return true;
    const mailboxes = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      this.readableMailboxes(tx, workspaceId, ucUid),
    );
    const sovereign = mailboxes.filter((mb) => !this.mailProvider.handles(mb));
    if (!sovereign.length) return false;
    if (!this.stalwart.isConfigured()) {
      // Sovereign mailboxes exist but the engine can't be asked: degrade-clean —
      // the overlay IS view-authoritative on this lane, so treat it as effective
      // rather than failing every triage while James is dark.
      return true;
    }
    let confirmedAbsent = false;
    for (const mb of sovereign) {
      try {
        if ((await this.stalwart.getThreadDetail(mb.emailAddress, threadId)).length > 0) {
          return true;
        }
        confirmedAbsent = true; // the engine answered: this mailbox doesn't hold it
      } catch {
        // unreachable mailbox — can't confirm either way; try the next
      }
    }
    // Every sovereign probe THREW (engine briefly dormant): keep the documented
    // degrade-clean contract — the overlay still governs sovereign reads once
    // James returns. Only a clean "not found" answer makes the overlay inert.
    return confirmedAbsent ? false : true;
  }

  /**
   * Apply a MANUAL thread disposition (reader / bulk-bar Archive・Trash・Spam・
   * Inbox) so the triage is REAL, not just an overlay tag: reconcile the actual
   * mailbox — James (Email/set move) for sovereign boxes, the provider port
   * (Gmail/M365 archive/trash/spam/inbox-restore) for external ones — AND write
   * the overlay in one step. Without the move, the thread stays in the real inbox and reappears on
   * the next live refetch (the "triage undoes itself" bug).
   *
   * HONEST result: `moved` says whether a real mailbox move happened;
   * `viewEffective` says whether the overlay row changes what readers see — true
   * only for threads the SOVEREIGN lane knows (external reads never consult the
   * overlay). The sovereign degrade-clean contract holds: engine briefly dormant
   * → moved:false but viewEffective:true, and the overlay still lands. When the
   * move failed AND the overlay is view-inert (an external/unknown thread id) the
   * upsert is SKIPPED — that row would be dead weight no reader ever consults,
   * dressed up as a triage. Best-effort move (never throws).
   */
  async applyThreadDisposition(
    workspaceId: string,
    ucUid: string | null,
    threadId: string,
    disposition: MessageDisposition,
    opts?: { agentKey?: string | null },
  ): Promise<DispositionView & { moved: boolean; viewEffective: boolean }> {
    const { moved, lane } = await this.moveThreadToFolderAcrossMailboxes(
      workspaceId,
      ucUid,
      threadId,
      disposition,
    );
    // A sovereign move proves the lane; an external move proves the overlay is
    // NOT what readers consult; no move at all → probe the sovereign lane.
    const viewEffective =
      lane === 'sovereign'
        ? true
        : lane === 'external'
          ? false
          : await this.threadKnownToSovereignLane(workspaceId, ucUid, threadId);
    if (!moved && !viewEffective) {
      // External/unknown thread id and no real move: writing the overlay would
      // fabricate a triage (the live-fire bulk_disposition TRASH bug). Report
      // the failure honestly instead.
      return {
        thread_id: threadId,
        disposition,
        set_by_uc_uid: ucUid,
        set_by_agent_key: opts?.agentKey ?? null,
        updated_at: new Date().toISOString(),
        moved: false,
        viewEffective: false,
      };
    }
    const row = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.threadDisposition.upsert({
        where: { workspaceId_threadId: { workspaceId, threadId } },
        create: {
          workspaceId,
          threadId,
          disposition,
          setByUcUid: ucUid,
          setByAgentKey: opts?.agentKey ?? null,
        },
        update: { disposition, setByUcUid: ucUid, setByAgentKey: opts?.agentKey ?? null },
      }),
    );
    return {
      thread_id: row.threadId,
      disposition: row.disposition,
      set_by_uc_uid: row.setByUcUid,
      set_by_agent_key: row.setByAgentKey,
      updated_at: row.updatedAt.toISOString(),
      moved,
      viewEffective,
    };
  }

  /**
   * Drop threads that have been triaged OUT of the requested folder per the
   * overlay — applied to the live JMAP result too, so a thread the user just
   * archived does not flash back into the inbox while James finishes the move.
   * The overlay is authoritative for the VIEW. Sent/Drafts are direction-derived,
   * never disposition-filtered.
   */
  private async overlayFilterThreads(
    tx: WorkspaceTxClient,
    workspaceId: string,
    threads: ThreadView[],
    folder: MailFolder,
  ): Promise<ThreadView[]> {
    if (folder === 'sent' || folder === 'drafts' || threads.length === 0) return threads;
    const rows = await tx.threadDisposition.findMany({
      where: { workspaceId, threadId: { in: threads.map((t) => t.id) } },
    });
    const by = new Map(rows.map((r) => [r.threadId, r.disposition]));
    const want =
      folder === 'archive'
        ? MessageDisposition.ARCHIVE
        : folder === 'spam'
          ? MessageDisposition.SPAM
          : folder === 'trash'
            ? MessageDisposition.TRASH
            : MessageDisposition.INBOX;
    return threads.filter((t) => (by.get(t.id) ?? MessageDisposition.INBOX) === want);
  }

  /**
   * Parse the JSON attachments persisted on a staged draft back into the send
   * lane's `{ blobId, name, type }[]` shape — so an approved draft re-sends the
   * exact attachments the approver reviewed. Tolerant: garbage → undefined.
   */
  private parseStoredAttachments(
    raw: Prisma.JsonValue | null | undefined,
  ): { blobId?: string; name: string; type: string; contentBase64?: string }[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: { blobId?: string; name: string; type: string; contentBase64?: string }[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const a = item as Record<string, unknown>;
      // The stage path persists the ComposeInput shape verbatim (`blob_id`,
      // wire-style); older rows carried camelCase. Accept EITHER so no staged
      // draft ever re-sends without the attachments the approver reviewed.
      const blobId = String(a.blobId ?? a.blob_id ?? '');
      const contentBase64 =
        typeof a.contentBase64 === 'string'
          ? a.contentBase64
          : typeof a.content_base64 === 'string'
            ? a.content_base64
            : '';
      if (!blobId && !contentBase64) continue;
      out.push({
        ...(blobId ? { blobId } : {}),
        name: String(a.name ?? a.filename ?? 'attachment'),
        type: String(a.type ?? a.content_type ?? 'application/octet-stream'),
        ...(contentBase64 ? { contentBase64 } : {}),
      });
    }
    return out.length ? out : undefined;
  }

  async emptyMailboxFolder(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    folder: 'trash' | 'spam',
  ): Promise<{ folder: 'trash' | 'spam'; purged: number; updated: boolean }> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox || this.mailProvider.handles(mailbox)) {
      return { folder, purged: 0, updated: false };
    }
    const purged = await this.stalwart.emptyFolder(mailbox.emailAddress, folder);
    return { folder, purged: purged ?? 0, updated: purged != null };
  }

  // --- custom folders / labels (James JMAP Mailbox CRUD) ------------------
  // All folder ops are James-only + workspace-scoped: resolve the mailbox for
  // the caller, refuse an external-provider (Gmail/M365) mailbox, then delegate
  // to the engine. Degrade-clean throughout (unresolved/dormant → []/null/false).

  /**
   * Every folder (system role + custom) under one workspace mailbox.
   * EO-SWALLOWED-EMPTY-FIX-1 (F2): a FAILED engine read now surfaces as
   * `status: engine_unreachable` instead of a bare [] that the rail renders
   * as "no folders". Dormant/external/unknown stays a documented ok + [].
   */
  async listMailboxFolders(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
  ): Promise<{ folders: StalwartMailFolder[]; status: MailReadStatus }> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox || this.mailProvider.handles(mailbox)) return { folders: [], status: 'ok' };
    const folders = await this.stalwart.listFolders(mailbox.emailAddress);
    return folders === null
      ? { folders: [], status: 'engine_unreachable' }
      : { folders, status: 'ok' };
  }

  /** Create a custom folder under one workspace mailbox. */
  async createMailboxFolder(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    name: string,
    parentId: string | null,
  ): Promise<{ id: string } | null> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox || this.mailProvider.handles(mailbox)) return null;
    return this.stalwart.createFolder(mailbox.emailAddress, name, parentId);
  }

  /** Rename a custom folder. `updated:false` when the engine could not apply it. */
  async renameMailboxFolder(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    folderId: string,
    name: string,
  ): Promise<{ updated: boolean }> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox || this.mailProvider.handles(mailbox)) return { updated: false };
    return { updated: await this.stalwart.renameFolder(mailbox.emailAddress, folderId, name) };
  }

  /**
   * Delete a custom folder. `deleted:false` when the engine refused it — a
   * system/role folder is inviolable (the engine layer enforces that), or the
   * folder is unknown / the mailbox is external / the engine is dormant.
   */
  async deleteMailboxFolder(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    folderId: string,
  ): Promise<{ deleted: boolean }> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox || this.mailProvider.handles(mailbox)) return { deleted: false };
    return { deleted: await this.stalwart.deleteFolder(mailbox.emailAddress, folderId) };
  }

  /**
   * The live threads INSIDE a custom folder (by JMAP mailbox id). Custom folders
   * carry no disposition overlay + no local SoR rows, so this is a pure live-JMAP
   * read (no merge, no overlay-filter) — [] when dormant/external/unknown.
   *
   * EO-SWALLOWED-EMPTY-FIX-1 (F3): the client's EO-SILENT-F1 `error` flag is
   * propagated as `status` (provider_error) instead of being discarded, exactly
   * like the role-folder sibling route — a failed JMAP read is no longer
   * indistinguishable from an empty folder. Dormant/external stays `ok` + [].
   */
  async listCustomFolderThreads(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    folderId: string,
    limit: number,
    query: string | null,
    offset: number,
  ): Promise<{ threads: ThreadView[]; status: MailReadStatus }> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox || this.mailProvider.handles(mailbox)) return { threads: [], status: 'ok' };
    const live = await this.liveFolderThreads(
      mailbox.emailAddress,
      'inbox',
      limit,
      offset,
      query,
      folderId,
    );
    return { threads: live.threads, status: live.error ? 'provider_error' : 'ok' };
  }

  /**
   * Move a thread INTO a custom folder (arbitrary JMAP mailbox id). The engine
   * validates the target belongs to the account. `moved:false` when refused /
   * unknown / external / dormant.
   */
  async moveThreadToCustomFolder(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    threadId: string,
    targetFolderId: string,
  ): Promise<{ moved: boolean }> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox || this.mailProvider.handles(mailbox)) return { moved: false };
    return {
      moved: await this.stalwart.moveThreadToMailbox(
        mailbox.emailAddress,
        threadId,
        targetFolderId,
      ),
    };
  }

  async saveOrUpdateDraft(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    draftId: string | null,
    payload: DraftReq,
  ): Promise<{ draft_id: string | null; updated: boolean }> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox || this.mailProvider.handles(mailbox)) {
      return { draft_id: draftId, updated: false };
    }
    // A reply draft carries the internal id of the message it answers; resolve it to
    // real In-Reply-To / References headers (the same path the send lane uses) so James
    // threads the draft under the conversation. Degrade-clean: unresolved → no headers,
    // the draft still saves (just un-threaded), never throws.
    let inReplyTo: string | null = null;
    let references: string[] | undefined;
    if (payload.inReplyToMessageId) {
      const resolved = await this.resolveReplyHeaders(
        mailbox,
        payload.inReplyToMessageId,
        workspaceId,
        ucUid,
      );
      if (resolved?.messageIdHeader) {
        inReplyTo = resolved.messageIdHeader;
        references = resolved.references ?? undefined;
      }
    }
    const draft: StalwartDraftRequest = {
      fromAddress: mailbox.emailAddress,
      fromName: mailbox.displayName ?? null,
      toAddress: payload.toAddress,
      toAddresses: payload.toAddresses?.length ? payload.toAddresses : undefined,
      subject: payload.subject,
      body: payload.body,
      bodyHtml: payload.bodyHtml ?? null,
      cc: payload.cc?.length ? payload.cc : undefined,
      bcc: payload.bcc?.length ? payload.bcc : undefined,
      attachments: payload.attachments?.length
        ? payload.attachments.map((a) => ({ blobId: a.blobId, name: a.name, type: a.type }))
        : undefined,
      inReplyTo,
      references,
    };
    const result = draftId
      ? await this.stalwart.updateDraft(mailbox.emailAddress, draftId, draft)
      : await this.stalwart.saveDraft(mailbox.emailAddress, draft);
    return { draft_id: result?.id ?? draftId, updated: !!result?.id };
  }

  async deleteDraft(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    draftId: string,
  ): Promise<{ draft_id: string; updated: boolean }> {
    const mailbox = await this.resolveMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox || this.mailProvider.handles(mailbox)) {
      return { draft_id: draftId, updated: false };
    }
    const updated = await this.stalwart.deleteDraft(mailbox.emailAddress, draftId);
    return { draft_id: draftId, updated };
  }

  /** Resolve a mailbox by id inside the workspace + apply the member scope. */
  async resolveMailboxIdForCaller(
    workspaceId: string,
    ucUid: string | null,
    mailboxId?: string,
    mailboxAddress?: string,
  ): Promise<string | null> {
    const id = mailboxId?.trim();
    const address = mailboxAddress?.trim();
    if (!id && !address) return null;

    const mailbox = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      id
        ? this.mailboxForCallerInTx(tx, workspaceId, ucUid, id)
        : this.mailboxForCallerByAddressInTx(tx, workspaceId, ucUid, address!),
    );
    if (!mailbox) throw new NotFoundException('mailbox_not_found');
    return mailbox.id;
  }

  private async resolveMailboxForCaller(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
  ): Promise<MailboxAccount | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      this.mailboxForCallerInTx(tx, workspaceId, ucUid, mailboxId),
    );
  }

  // ── 3. compose_email (idempotent; send vs draft) ───────────────────────

  /**
   * Compose an outbound email. IDEMPOTENT on (workspaceId, externalSource,
   * externalRef): a repeat returns the EXISTING message and queues NO second
   * send. mode=send hands to the mail engine; mode=draft stages the agent-inbox.
   */
  async composeEmail(
    workspaceId: string,
    ucUid: string | null,
    input: ComposeInput,
    humanSend = false,
  ): Promise<MessageComposeView> {
    // Before any recipient lookup or SoR write: a PAT, MCP agent, or other
    // agent principal that names a reserved source queues nothing. In-process
    // callers omit composeCaller and keep the historical grant.
    for (const source of [input.externalSource, input.draftedBy]) {
      const refusal = reservedComposeRefusal(
        source,
        input.composeCaller,
        humanSend,
        this.trustedComposeSources,
      );
      if (refusal) throw new ForbiddenException(refusal);
    }
    input = {
      ...input,
      attachments: this.normalizeComposeAttachments(input.attachments),
    };
    if (input.sendAt) {
      const now = Date.now();
      const at = input.sendAt.getTime();
      if (!Number.isFinite(at) || at < now + 5 * 60_000 || at > now + 14 * 24 * 60 * 60_000) {
        throw new BadRequestException('send_at must be between 5 minutes and 14 days from now.');
      }
      if (input.mode !== 'draft') {
        throw new BadRequestException('send_at is supported only for mode=draft.');
      }
    }
    // EO-APPROVAL-NOTE-1: approval_note is review-surface metadata — a note for
    // the human approver, staged on the agent-inbox item. It is accepted ONLY
    // with mode=draft; a mode=send request carrying it is refused with a fixed
    // message (never silently dropped), and the note is never copied into the
    // message body, headers, or anything handed to the mail provider.
    // EO-APPROVAL-NOTE-2: a whitespace-only note is blank. Trim it, and like an
    // omitted note it stores as null; a send carrying a blank note is not a
    // note-carrying send and is not refused.
    const approvalNote =
      typeof input.approvalNote === 'string' ? input.approvalNote.trim() : input.approvalNote;
    if (approvalNote !== undefined && approvalNote !== null && approvalNote !== '') {
      if (input.mode !== 'draft') {
        throw new BadRequestException(
          'approval_note is accepted only with mode=draft: it is a note for the human approver and is never sent to the recipient.',
        );
      }
      if (typeof approvalNote !== 'string' || approvalNote.length > APPROVAL_NOTE_MAX_CHARS) {
        throw new BadRequestException(
          `approval_note must be plain text of at most ${APPROVAL_NOTE_MAX_CHARS} characters.`,
        );
      }
    }
    // Resolve To/Cc/Bcc (and reply_all) BEFORE the write tx. reply_all reads
    // the live thread (an external provider call) and must not sit inside the
    // interactive transaction — same §3 lesson as the send itself.
    const resolved = await this.resolveComposeRecipients(workspaceId, ucUid, input);
    input = {
      ...input,
      toAddress: resolved.toAddress,
      toAddresses: resolved.toAddresses,
      cc: resolved.cc,
      bcc: resolved.bcc,
    };

    // PHASE 1 — validate, authorize, decide, and record the SoR row (a SHORT tx).
    // The external send is deferred to phase 2 so a slow provider (Gmail/Graph,
    // >5s) can't hold the Prisma interactive transaction open past its timeout and
    // roll back the SoR row for mail that already DELIVERED (the §3 send bug).
    const prep = await this.prisma.withWorkspace(
      workspaceId,
      ucUid,
      async (tx): Promise<ComposePrep> => {
        // Suppression is the first outbound decision after recipient
        // resolution. It applies equally to immediate sends, drafts, replies,
        // scheduled drafts, and kit sends; no later autonomy/approval branch may
        // turn a suppressed recipient back into an eligible one.
        await this.suppressions?.assertRecipientsNotSuppressed(tx, workspaceId, [
          ...(input.toAddresses?.length ? input.toAddresses : [input.toAddress]),
          ...(input.cc ?? []),
          ...(input.bcc ?? []),
        ]);

        // EO-STATE-1 + EO-STATE r2-6: the workspace row is read FIRST, before
        // the idempotency lookup, so even a RETRY of an already-recorded tuple
        // cannot return a prior view (or reach the transport) from a locked
        // workspace. A suspended / archived / deleting workspace is LOCKED: no
        // compose leaves it, in EITHER mode: mode=send would put mail on the
        // wire, mode=draft would stage a draft a later approval could send. This
        // runs before any SoR row is written and before the phase-2 transport
        // hand-off, and it is independent of the tenancy flag (unlike
        // assertWorkspaceWritable, which no-ops when tenancy is off). A missing
        // status only happens on a legacy test double; the real Workspace.status
        // column is a non-null enum, so a loaded row always carries one.
        const ws = await tx.workspace.findUnique({
          where: { id: workspaceId },
          select: { agentsPaused: true, approvalKeywords: true, status: true },
        });
        if (ws?.status && ws.status !== 'active') {
          this.logger.log(
            `compose_email blocked: workspace ${workspaceId} is ${ws.status} (locked)`,
          );
          throw new ForbiddenException(
            workspaceInactiveProblem(
              workspaceId,
              ws.status,
              'This workspace is locked; mail cannot be composed or sent from it.',
            ),
          );
        }

        // Idempotency: a prior row with the same tuple returns unchanged.
        const existing = await tx.emailMessage.findUnique({
          where: {
            workspaceId_externalSource_externalRef: {
              workspaceId,
              externalSource: input.externalSource,
              externalRef: input.externalRef,
            },
          },
        });
        if (existing) {
          // Idempotency must not become a mailbox-scope bypass: a repeat of a
          // compose request is allowed only if its recorded mailbox is visible
          // to the current member as well.
          if (existing.mailboxAccountId) {
            await this.mailboxForCallerInTx(tx, workspaceId, ucUid, existing.mailboxAccountId);
          }
          this.logger.log(
            `compose_email idempotent hit for (${workspaceId}, ${input.externalSource}, ${input.externalRef}) — returning existing message ${existing.id} (no second send)`,
          );
          return { done: this.composeView(existing) };
        }

        // Resolve the registered agent that drafted this (by its provenance key).
        const agentKey = input.draftedBy ?? input.externalSource;
        const agent = agentKey
          ? await tx.agent.findFirst({
              where: { workspaceId, key: agentKey, active: true },
              select: {
                key: true,
                autonomyLevel: true,
                recipientPolicy: true,
                mailboxAccountId: true,
                paused: true,
              },
            })
          : null;
        // EO-VIS-1: a member composes as (and through) only an agent granted to them.
        if (agent) {
          const agentScope = await resolveMailboxScope(tx, workspaceId, ucUid);
          if (agentScope.governed && !(agentScope.agentKeys ?? []).includes(agent.key)) {
            throw new ForbiddenException('You have not been granted that agent.');
          }
        }

        // Kill switch: when the workspace is paused, agent-originated compose
        // is blocked. Human web-client compose remains available so operators
        // can continue working while the fleet is paused. (The workspace row
        // was already read + lock-checked above, before the idempotency lookup.)
        const agentInitiated = isAgentOrigin(input.externalSource, input.draftedBy) || !!agent;
        if (ws?.agentsPaused && agentInitiated) {
          this.logger.log(`compose_email blocked: agents paused for workspace ${workspaceId}`);
          throw new ForbiddenException('Agents are paused for this workspace.');
        }

        // Per-agent kill switch: this ONE agent is paused (distinct from the
        // workspace-wide pause above, which freezes the agent fleet).
        if (agent?.paused) {
          this.logger.log(
            `compose_email blocked: agent '${agentKey}' is paused (workspace ${workspaceId})`,
          );
          throw new ConflictException(`Agent '${agentKey}' is paused.`);
        }

        // Send identity: a registered agent sends from its OWN primary mailbox
        // (cached on Agent.mailboxAccountId = the isPrimary binding); an unregistered
        // agent falls back to the workspace default (legacy, unchanged). Fixes the
        // latent bug where an agent with a mailbox still sent from the ws default.
        // An explicit from-mailbox (the human client picks which inbox to send as)
        // wins when it's in-workspace; otherwise resolve the agent/default identity.
        // Two ways to name it: the mailbox id (what the web client has) or the
        // ADDRESS (what an agent/caller actually knows — "send as
        // aaron@magicunicorn.tech"). The address form resolves through the
        // explicit routing rule, which ALSO decides the lane (Graph vs James) and
        // REFUSES an unregistered address instead of silently falling back to the
        // workspace default. Same authorization gate applies to both forms.
        const mailboxScope = await resolveMailboxScope(tx, workspaceId, ucUid);
        const requestedMailbox = input.fromMailboxAccountId
          ? await tx.mailboxAccount.findFirst({
              where: { id: input.fromMailboxAccountId, workspaceId },
            })
          : null;
        const explicitFrom = input.fromMailboxAccountId
          ? requestedMailbox
          : await this.resolveFromAddress(tx, workspaceId, input.fromAddress, mailboxScope);
        if (input.fromMailboxAccountId) {
          if (!requestedMailbox || !mailboxScope.ids.includes(requestedMailbox.id)) {
            // Governed members must not learn whether the id was foreign or
            // nonexistent. Legacy direct callers keep the old send-as error for
            // an existing private mailbox, but never fall back to the default.
            if (mailboxScope.patScoped && requestedMailbox) throw new MailboxOutOfScopeException();
            if (mailboxScope.governed) throw new NotFoundException('Mailbox not found.');
            if (requestedMailbox)
              throw new ForbiddenException('You are not allowed to send as that mailbox.');
            throw new NotFoundException('Mailbox not found.');
          }
          if (
            !mailboxScope.governed &&
            !(await this.mayActThroughMailbox(requestedMailbox, ucUid))
          ) {
            throw new ForbiddenException('You are not allowed to send as that mailbox.');
          }
        } else if (
          explicitFrom &&
          mailboxScope.governed &&
          !mailboxScope.ids.includes(explicitFrom.id)
        ) {
          // Address routing is also a mailbox selection and must not bypass the
          // same 404 fence as the mailbox-id form.
          if (mailboxScope.patScoped) throw new MailboxOutOfScopeException();
          throw new NotFoundException('Mailbox not found.');
        }
        // Send-as authorization: a human client may send AS a SHARED mailbox or one
        // they personally own — never spoof another person's (or an agent's) identity.
        // (The agent path doesn't set fromMailboxAccountId; it uses resolveSendMailbox.)
        if (explicitFrom) {
          const kind = explicitFrom.ownerKind as string;
          // SHARED = a workspace resource (any member may send as it); HUMAN = a
          // person's own box (only the owner). Route the HUMAN owner-check through
          // mayActThroughMailbox so it resolves the caller by keycloakId OR User.id
          // and survives the same id-flavor ambiguity as the read path. AGENT (and
          // anything else) falls through -> denied (no impersonating an agent).
          const ownsIt =
            kind === 'SHARED' ||
            (kind === 'HUMAN' &&
              (mailboxScope.governed
                ? mailboxScope.ids.includes(explicitFrom.id)
                : await this.mayActThroughMailbox(explicitFrom, ucUid)));
          if (!ownsIt) {
            throw new ForbiddenException('You are not allowed to send as that mailbox.');
          }
        }
        const mailbox =
          explicitFrom ?? (await this.resolveSendMailbox(tx, workspaceId, agent, ucUid));
        if (mailboxScope.governed && !mailbox) {
          throw new NotFoundException(`Mailbox not found. ${NO_MAILBOX_TO_SEND_FROM}`);
        }
        const fromAddress = mailbox?.emailAddress ?? null;

        // Resolve Email-Ops document references while the workspace RLS context
        // and the selected send mailbox are both known. The normalized payload is
        // what gets staged, reviewed, mirrored, and later replayed on approval.
        input = {
          ...input,
          attachments: await this.resolveComposeAttachmentDocuments(
            tx,
            workspaceId,
            mailbox,
            input.attachments,
          ),
        };
        this.assertAttachmentLaneSupports(mailbox, input.attachments);

        // Enforce the autonomy dial — gate send-vs-draft by the agent's level +
        // recipient policy. Conservative: the decision only ever makes a send MORE
        // gated. For an UNREGISTERED provenance, a 'send' is honored only from a
        // TRUSTED first-party source (the human web client + known federation
        // partners); an unknown/attacker-controlled source is fail-safed to a
        // staged draft so prompt-injection can't drive an autonomous send.
        //
        // Wave 7: a REGISTERED agent requesting 'send' runs the full autonomy
        // MATRIX ("first contact needs a human; ongoing conversation flows") over
        // a context built here — sending-mailbox class, internal domains, trusted
        // correspondents, and the in-thread-reply-to-inbound proof. Every other
        // path (human/trusted sources, requested drafts, unregistered provenance)
        // takes the base gate with ZERO context queries — byte-identical to the
        // pre-wave behavior.
        const trustedUnregisteredSend =
          !agent &&
          (agentKey == null ||
            (this.trustedComposeSources.has(agentKey) &&
              reservedSourceGranted(
                agentKey,
                this.trustedComposeSources,
                input.composeCaller,
                humanSend,
              )));
        const requestedMode: 'send' | 'draft' = input.mode === 'draft' ? 'draft' : 'send';
        const agentContext =
          agent && requestedMode === 'send'
            ? await this.buildAgentComposeContext(tx, workspaceId, ucUid, agent, mailbox, input)
            : null;
        const decision = decideAgentComposeMode({
          requestedMode,
          agent,
          toAddress: input.toAddress,
          trustedUnregisteredSend,
          agentContext,
        });
        // Upstream policy holds (e.g. the runtime's thread-rate-cap) merge with
        // the gate's own reasons on the staged item's policy payload.
        const policyReasons: PolicyReason[] = [
          ...(agentInitiated ? (input.policyReasons ?? []) : []),
          ...decision.reasons,
        ];
        // External IMAP never acquires an autonomous lane from the general autonomy dial.
        const imapNeedsApproval =
          mailbox?.provider === 'external_imap' &&
          externalImapSendEnabled(workspaceId) &&
          !humanSend;
        const mode =
          decision.mode === 'draft' || imapNeedsApproval ? EmailMode.DRAFT : EmailMode.SEND;
        if (decision.coerced) {
          this.logger.log(
            `compose_email autonomy gate: agent '${agentKey}' send→draft (${decision.reason}) — staged for approval (workspace ${workspaceId})`,
          );
        } else if (mode === EmailMode.SEND && agent) {
          this.logger.log(
            `compose_email autonomy: agent '${agentKey}' autonomous send (${decision.reason}, audited) (workspace ${workspaceId})`,
          );
        }

        if (mode === EmailMode.DRAFT) {
          // Stage the draft into the agent-inbox approval surface (no external
          // call, so this whole path stays inside the one short tx).
          const msg = await tx.emailMessage.create({
            data: {
              workspaceId,
              mailboxAccountId: mailbox?.id ?? null,
              contactId: input.contactId,
              threadId: input.inReplyToThreadId ?? null,
              inReplyToThreadId: input.inReplyToThreadId ?? null,
              externalSource: input.externalSource,
              externalRef: input.externalRef,
              mode: EmailMode.DRAFT,
              status: EmailMessageStatus.PENDING_APPROVAL,
              // AUD-EO-9: the Message-ID host is the sending mailbox's domain,
              // never the recipient's. With no mailbox it stays unset; approve
              // mints it from the real From once a mailbox exists.
              outboundMessageId: fromAddress
                ? `<${randomUUID()}@${fromAddress.split('@')[1] ?? 'example.com'}>`
                : null,
              direction: EmailDirection.DRAFT,
              fromAddress,
              toAddress: input.toAddress,
              subject: input.subject,
              body: input.body,
              preview: this.snippet(input.body),
              // Persist the FULL payload so approval sends exactly what was reviewed.
              toAddresses: input.toAddresses?.length ? input.toAddresses : [],
              ccAddresses: input.cc ?? [],
              bccAddresses: input.bcc ?? [],
              bodyHtml: input.bodyHtml ?? null,
              attachments: input.attachments?.length
                ? (input.attachments as unknown as Prisma.InputJsonValue)
                : Prisma.DbNull,
              sendAt: input.sendAt ?? null,
              kitId: input.kitId ?? null,
              actorUcUid: ucUid,
            },
          });
          // Wave 7: persist WHY the send was held (machine+human reasons) on the
          // staged item — payload.policy is the source of truth the approval UI
          // renders; the summary carries a cheap one-code suffix. Created fresh
          // here, so there are no other payload keys to preserve.
          const held = agentInitiated && policyReasons.length > 0;
          const itemSummary =
            this.summary(input.subject, input.toAddress, {
              toAddresses: input.toAddresses,
              cc: input.cc,
              bcc: input.bcc,
            }) + (held ? ` — held: ${policyReasons[0].code}` : '');
          const inboxPayload = {
            ...(held ? { policy: { decision: 'hold', reasons: policyReasons } } : {}),
            ...(input.sendAt ? { sends_at: input.sendAt.toISOString() } : {}),
            ...(input.kitId ? { kit_id: input.kitId } : {}),
          };
          const approval = classifyApprovalTier(input.subject, input.body, ws?.approvalKeywords);
          const inboxItem = await tx.agentInboxItem.create({
            data: {
              workspaceId,
              messageId: msg.id,
              bodySha256: plainTextBodySha256(input.body),
              state: AgentInboxState.PENDING,
              approvalTier: approval.tier,
              approvalReason: approval.matchedReason,
              draftedBy: input.draftedBy ?? input.externalSource,
              // The credential that staged it, the only one allowed to withdraw.
              stagedByCredential: input.stagedByCredential ?? null,
              // EO-APPROVAL-NOTE-1/2: the approver-only note (validated above:
              // mode=draft, plain text, <= APPROVAL_NOTE_MAX_CHARS; blank stores
              // as null). It stays on the inbox item; the approve send path never
              // reads it.
              approvalNote: typeof approvalNote === 'string' && approvalNote ? approvalNote : null,
              summary: itemSummary,
              ...(Object.keys(inboxPayload).length
                ? { payload: inboxPayload as unknown as Prisma.InputJsonValue }
                : {}),
            },
          });
          if (mailbox) {
            await this.rememberContacts(tx, workspaceId, mailbox.id, mailbox.emailAddress, [
              ...this.addressEntries(
                input.toAddresses?.length ? input.toAddresses : [input.toAddress],
              ),
              ...this.addressEntries(input.cc ?? []),
              ...this.addressEntries(input.bcc ?? []),
            ]);
          }
          this.logger.log(
            `compose_email DRAFT staged into agent-inbox: message ${msg.id} (workspace ${workspaceId}) pending human approval`,
          );
          await this.recordAction(tx, workspaceId, {
            kind: AgentActionKind.STAGED_FOR_APPROVAL,
            agentKey: input.draftedBy ?? input.externalSource,
            messageId: msg.id,
            actorUcUid: ucUid,
            detail: decision.coerced
              ? `staged by dial (${decision.reason})`
              : (input.subject ?? null),
          });
          // Wave 9: notify Stable ONLY for an agent-initiated HELD draft (a send
          // the agent wanted that the gate held for a human). A human "save as
          // draft" (no agent provenance / no hold reasons) is NOT held → no ping.
          // Fired AFTER the tx commits (see the phase-1 return handler below).
          const notify: ApprovalPendingNotice | undefined = held
            ? {
                id: inboxItem.id,
                workspaceId,
                kind: AgentInboxKind.EMAIL,
                summary: itemSummary,
                draftedBy: input.draftedBy ?? input.externalSource,
                reasons: policyReasons,
                toAddress: input.toAddress,
                subject: input.subject,
              }
            : undefined;
          // Mirror the staged draft into the EXTERNAL provider's own Drafts
          // folder (Graph POST /me/messages for M365) so the approver reads the
          // exact text in Outlook rather than only in the agent inbox. Deferred
          // out of the tx — it is an external call, and it must never be able to
          // roll back a draft that is already safely staged. Sovereign (James)
          // mailboxes are unaffected: no mirror, behaviour byte-identical.
          const mirror: ComposeDraftMirror | undefined =
            mailbox && this.mailProvider.handles(mailbox)
              ? {
                  inboxItemId: inboxItem.id,
                  mailbox,
                  req: {
                    from: fromAddress ?? '',
                    to: input.toAddress,
                    toAddresses: input.toAddresses?.length ? input.toAddresses : [input.toAddress],
                    subject: input.subject,
                    body: input.body,
                    bodyHtml: input.bodyHtml ?? null,
                    cc: input.cc,
                    bcc: input.bcc,
                    inReplyToThreadId: input.inReplyToThreadId ?? null,
                  },
                  attachments: (input.attachments ?? []).map((a) => ({
                    ...(a.blob_id ? { blobId: a.blob_id } : {}),
                    filename: a.filename ?? a.name ?? 'attachment',
                    mimeType: a.content_type ?? a.type ?? 'application/octet-stream',
                    ...(a.content_base64 ? { contentBase64: a.content_base64 } : {}),
                  })),
                }
              : undefined;
          return { done: this.composeView(msg), notify, mirror };
        }

        // Wave 7: the transparency footer rides ONLY on an AUTONOMOUS agent send
        // with ≥1 external recipient — a draft a human approves keeps just the
        // normal signature. Applied before the row create so the SoR (and the
        // auto-sent audit feed) shows exactly what left.
        let sendBody = input.body;
        let sendBodyHtml = input.bodyHtml ?? null;
        if (agent && input.transparencyFooter && agentContext && !input.kitId) {
          const { external } = splitRecipients(
            agentContext.recipients,
            agentContext.internalDomains,
          );
          if (external.length > 0) {
            sendBody = `${sendBody}${input.transparencyFooter.text}`;
            if (sendBodyHtml) sendBodyHtml = `${sendBodyHtml}${input.transparencyFooter.html}`;
          }
        }

        // AUD-EO-9: a send needs a real sending identity. With no mailbox the
        // old code fell back to the RECIPIENT as From; refuse instead (nothing
        // is recorded: this throws inside the staging tx).
        if (!fromAddress) {
          throw new BadRequestException(NO_MAILBOX_TO_SEND_FROM);
        }

        // EO-ABUSE-1b: per-workspace rolling 24 h recipient cap (429, no row).
        await assertWorkspaceSendCap(
          tx,
          workspaceId,
          countRecipients({
            toAddress: input.toAddress,
            toAddresses: input.toAddresses,
            ccAddresses: input.cc,
            bccAddresses: input.bcc,
          }),
        );

        // mode=send — record the SoR row QUEUED now; the external hand-off is
        // phase 2 (outside this tx). The row is durable the instant we commit.
        const outboundMessageId = `<${randomUUID()}@${fromAddress.split('@')[1] ?? 'example.com'}>`;
        const msg = await tx.emailMessage.create({
          data: {
            workspaceId,
            mailboxAccountId: mailbox?.id ?? null,
            contactId: input.contactId,
            threadId: input.inReplyToThreadId ?? null,
            inReplyToThreadId: input.inReplyToThreadId ?? null,
            externalSource: input.externalSource,
            externalRef: input.externalRef,
            mode: EmailMode.SEND,
            status: EmailMessageStatus.QUEUED,
            outboundMessageId,
            sendAttempts: 1,
            direction: EmailDirection.SENT,
            fromAddress,
            toAddress: input.toAddress,
            subject: input.subject,
            body: sendBody,
            preview: this.snippet(sendBody),
            toAddresses: input.toAddresses?.length ? input.toAddresses : [],
            ccAddresses: input.cc ?? [],
            bccAddresses: input.bcc ?? [],
            bodyHtml: sendBodyHtml,
            attachments: input.attachments?.length
              ? (input.attachments as unknown as Prisma.InputJsonValue)
              : Prisma.DbNull,
            kitId: input.kitId ?? null,
            actorUcUid: ucUid,
          },
        });
        let kitHeaders: { name: string; value: string }[] = [];
        if (input.kitId && this.suppressions) {
          kitHeaders = await this.suppressions.prepareKitHeaders(
            tx,
            workspaceId,
            input.toAddress,
            input.kitId,
            msg.id,
            fromAddress,
          );
        }
        if (mailbox) {
          await this.rememberContacts(tx, workspaceId, mailbox.id, mailbox.emailAddress, [
            ...this.addressEntries(
              input.toAddresses?.length ? input.toAddresses : [input.toAddress],
            ),
            ...this.addressEntries(input.cc ?? []),
            ...this.addressEntries(input.bcc ?? []),
          ]);
        }
        return {
          send: {
            messageId: msg.id,
            mailbox: mailbox ?? null,
            agentKey: agent?.key ?? null,
            subject: input.subject ?? null,
            kitId: input.kitId ?? null,
            req: {
              fromAddress, // never the recipient: refused above when absent (AUD-EO-9)
              fromName: mailbox?.displayName ?? null,
              toAddress: input.toAddress,
              toAddresses: input.toAddresses?.length ? input.toAddresses : undefined,
              subject: input.subject,
              body: sendBody,
              bodyHtml: sendBodyHtml,
              inReplyToThreadId: input.inReplyToThreadId ?? null,
              transactional: mailbox?.postmarkLane ?? true,
              cc: input.cc?.length ? input.cc : undefined,
              bcc: input.bcc?.length ? input.bcc : undefined,
              attachments: input.attachments?.length
                ? input.attachments.map((a) => ({
                    ...(a.blob_id ? { blobId: a.blob_id } : {}),
                    name: a.name ?? a.filename ?? 'attachment',
                    type: a.type ?? a.content_type ?? 'application/octet-stream',
                    ...(a.content_base64 ? { contentBase64: a.content_base64 } : {}),
                  }))
                : undefined,
              references: input.references?.length ? input.references : undefined,
              // Wave 7 loop protection: runtime auto-replies are stamped so a
              // receiving agent runtime never answers them back.
              headers: [
                ...(input.agentAutoreply ? [{ name: AGENT_AUTOREPLY_HEADER, value: '1' }] : []),
                ...kitHeaders,
                { name: 'Message-ID', value: outboundMessageId },
              ],
            },
          },
        };
      },
    );

    // Idempotent hit OR the draft path: nothing left to send. The staging tx has
    // COMMITTED here, so it is safe to fire the (agent-initiated held) approval
    // ping — a notify failure can no longer roll back mail state.
    if ('done' in prep) {
      if (prep.notify) this.fireApprovalNotice(prep.notify);
      if (prep.mirror) await this.mirrorDraftToProvider(workspaceId, ucUid, prep.mirror);
      return prep.done;
    }

    // PHASE 1.5 — resolve the REAL Message-ID/References for a reply, OUTSIDE
    // any tx (an external JMAP call). `input.inReplyToMessageId` is an INTERNAL
    // message id (e.g. the id the thread-detail API handed the client) — NOT an
    // RFC Message-ID — so the composer resolves the real threading headers
    // itself. Best-effort: unresolved just means the send goes out without a
    // perfect In-Reply-To/References chain rather than failing.
    if (input.inReplyToMessageId) {
      const resolved = await this.resolveReplyHeaders(
        prep.send.mailbox,
        input.inReplyToMessageId,
        workspaceId,
        ucUid,
      );
      if (resolved?.messageIdHeader) prep.send.req.inReplyTo = resolved.messageIdHeader;
      if (!prep.send.req.references) {
        const chain = [
          ...(resolved?.references ?? []),
          ...(resolved?.messageIdHeader ? [resolved.messageIdHeader] : []),
        ];
        if (chain.length) prep.send.req.references = chain;
      }
    }

    // EO-STATE r2-1: lock-vs-send-in-flight re-check AT the transport door (KIT
    // ruling). If the workspace was locked after phase 1 committed (Ops-Center
    // suspended it mid-flight), the mail must NOT leave: park the committed
    // QUEUED row FAILED with the stable workspace_inactive reason (the same
    // unsent truth as a refused compose, never SENT) and throw the shared 403
    // problem. The re-check is its own short FOR SHARE read, not a tx held
    // across the provider call.
    const handoffStatus = await this.workspaceStatusForShare(workspaceId);
    if (handoffStatus && handoffStatus !== 'active') {
      await this.prisma
        .withWorkspace(workspaceId, ucUid, (tx) =>
          tx.emailMessage.update({
            where: { id: prep.send.messageId },
            data: {
              status: EmailMessageStatus.FAILED,
              sendFailureReason: WORKSPACE_INACTIVE_SEND_REASON,
            },
          }),
        )
        .catch((err: unknown) =>
          this.logger.warn(
            `compose_email lock re-check could not park message ${prep.send.messageId}: ${(err as Error).message}`,
          ),
        );
      this.assertWorkspaceActiveForHandoff(workspaceId, handoffStatus);
    }

    // PHASE 2 — the external send, OUTSIDE any transaction. callEngine is
    // degrade-clean (a rejected/failed send returns accepted:false, never throws),
    // so a slow or dead provider can't roll back the committed QUEUED row.
    if (prep.send.mailbox?.provider === 'external_imap' && humanSend)
      prep.send.req.sendAuthorization = 'human';
    let result: EngineSendResult;
    try {
      result = await this.callEngine(prep.send.mailbox, prep.send.req);
    } catch (error) {
      // EO-SEND-CREDS-NOTSENT-1: a credential-check outage throws BEFORE the
      // provider/engine hand-off, so the mail provably never left; stamp the
      // definite not-sent verdict (retryable) with the fixed code, not an
      // unknown outcome. Every other throw keeps the unknown-outcome handling.
      if (isMailboxCredentialsUnavailable(error)) {
        result = {
          accepted: false,
          providerMessageId: null,
          threadId: null,
          lane: null,
          reason: 'mailbox_credentials_unavailable',
          unknownOutcome: false,
        };
      } else {
        result = {
          accepted: false,
          providerMessageId: null,
          threadId: null,
          lane: null,
          reason: 'UNKNOWN_OUTCOME',
          unknownOutcome: true,
        };
      }
    }

    if (result.accepted && input.draftId && prep.send.mailbox) {
      try {
        await this.deleteDraft(workspaceId, ucUid, prep.send.mailbox.id, input.draftId);
      } catch (err) {
        this.logger.warn(
          `compose_email draft cleanup failed for draft ${input.draftId} after send of message ${prep.send.messageId}: ${(err as Error).message}`,
        );
      }
    }

    // PHASE 3 — stamp the outcome onto the QUEUED row + audit an autonomous send
    // (a SHORT tx). The row is already durable; this only advances its status.
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const sent = await this.stampSendResult(tx, prep.send.messageId, result);
      if (!result.accepted && prep.send.kitId && this.suppressions) {
        await this.suppressions.discardKitToken(tx, workspaceId, prep.send.messageId);
      }
      if (prep.send.agentKey) {
        // A registered agent reaching the send lane is an L2 autonomous send (the
        // gate coerces L0/L1 sends to drafts) — audit it WITH its real outcome so
        // the feed never reads a failed autonomous send as a delivered one.
        await this.recordAction(tx, workspaceId, {
          kind: AgentActionKind.AUTONOMOUS_SEND,
          agentKey: prep.send.agentKey,
          messageId: prep.send.messageId,
          actorUcUid: ucUid,
          detail: `${prep.send.subject ?? '(no subject)'} (${this.statusWire(sent.status)})`,
        });
      }
      return this.composeView(sent);
    });
  }

  // ── agent-inbox: list / approve / reject ───────────────────────────────

  /**
   * Agent-inbox email drafts inherit the mailbox scope of their staged message.
   * Cleanup/SMS/notice items have no email mailbox: one staged by an agent
   * follows that agent's grant; one raised by a system source stays in the
   * normal workspace queue. A governed OWNED member therefore cannot even probe a
   * foreign draft id; the caller sees the same null/404 as an unknown id.
   */
  private agentInboxScopeWhere(
    scope: Awaited<ReturnType<typeof resolveMailboxScope>>,
  ): Prisma.AgentInboxItemWhereInput {
    // EO-VIS-1: the one shared predicate (mailbox grants + granted agents).
    return agentInboxVisibleWhere(scope);
  }

  /** A staged hash is checked only when one was recorded. Legacy rows stay unchecked. */
  private stagedBodyWasTampered(item: {
    kind: AgentInboxKind;
    bodySha256: string | null;
    message: { body: string | null } | null;
  }): boolean {
    if (item.kind !== AgentInboxKind.EMAIL || !item.message) return false;
    if (typeof item.bodySha256 !== 'string' || item.bodySha256.length === 0) return false;
    return plainTextBodySha256(item.message.body ?? '') !== item.bodySha256;
  }

  /**
   * Commit the refusal inside the caller's transaction, then the caller throws.
   * sendAttempts is exhausted and sendAt is cleared so the worker cannot deliver it.
   */
  private async markBodyHashMismatch(
    tx: WorkspaceTxClient,
    itemId: string,
    rawPayload: unknown,
    messageId: string,
  ): Promise<void> {
    await tx.emailMessage.update({
      where: { id: messageId },
      data: {
        status: EmailMessageStatus.FAILED,
        sendFailureReason: 'body_sha256_mismatch',
        sendAt: null,
        sendAttempts: 3,
      },
    });
    const payload =
      rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
        ? { ...(rawPayload as Record<string, unknown>) }
        : {};
    delete payload.sends_at;
    await tx.agentInboxItem.update({
      where: { id: itemId },
      data: {
        approvalReason: 'body_sha256_mismatch',
        payload: payload as Prisma.InputJsonValue,
      },
    });
  }

  private suppressionInboxData(
    summary: string | null,
    rawPayload: unknown,
  ): {
    approvalReason: string;
    summary: string;
    payload: Prisma.InputJsonValue;
  } {
    const payload =
      rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
        ? { ...(rawPayload as Record<string, unknown>) }
        : {};
    const rawPolicy = payload.policy;
    const existingReasons =
      rawPolicy && typeof rawPolicy === 'object' && !Array.isArray(rawPolicy)
        ? Array.isArray((rawPolicy as Record<string, unknown>).reasons)
          ? ((rawPolicy as Record<string, unknown>).reasons as unknown[]).filter(
              (value): value is { code?: unknown; message?: unknown } =>
                !!value && typeof value === 'object' && !Array.isArray(value),
            )
          : []
        : [];
    for (const key of [
      'sends_at',
      'not_before',
      'notBefore',
      'approval_seconds_between',
      'approvalSecondsBetween',
      'agent_principal',
    ]) {
      delete payload[key];
    }
    return {
      approvalReason: RECIPIENT_SUPPRESSED,
      summary: `${summary ?? 'Email draft'} — refused: ${RECIPIENT_SUPPRESSED}`,
      payload: {
        ...payload,
        policy: {
          decision: 'hold',
          reasons: [
            { code: RECIPIENT_SUPPRESSED, message: RECIPIENT_SUPPRESSED_MESSAGE },
            ...existingReasons
              .filter((value) => value.code !== RECIPIENT_SUPPRESSED)
              .map((value) => ({
                code: typeof value.code === 'string' ? value.code : 'hold',
                message: typeof value.message === 'string' ? value.message : 'The draft is held.',
              })),
          ],
        },
      } as Prisma.InputJsonValue,
    };
  }

  /**
   * Agent send kits retain only the sender address, not a mailbox foreign key.
   * Resolve that address through the same mailbox scope so a kit cannot become
   * an indirect send-as or approval bypass for an OWNED member.
   * `null` means the caller is an ungoverned legacy/agent principal.
   */
  private async visibleSendKitAddresses(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ucUid: string | null,
  ): Promise<string[] | null> {
    const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
    if (!scope.governed) return null;
    const mailboxes = await tx.mailboxAccount.findMany({
      where: { workspaceId, id: { in: scope.ids } },
      select: { emailAddress: true },
    });
    return mailboxes.map((mailbox) => mailbox.emailAddress);
  }

  private sendKitScopeWhere(addresses: string[] | null): Prisma.AgentSendKitWhereInput {
    if (addresses === null) return {};
    if (addresses.length === 0) return { fromAddress: { in: [] } };
    return {
      OR: addresses.map((address) => ({
        fromAddress: { equals: address, mode: 'insensitive' as const },
      })),
    };
  }

  private sendKitAddressVisible(address: string, addresses: string[] | null): boolean {
    return (
      addresses === null ||
      addresses.some((visible) => normalizeAddress(visible) === normalizeAddress(address))
    );
  }

  /** Newest-first queue; message ID lookups span all states unless specified. */
  async listAgentInbox(
    workspaceId: string,
    ucUid: string | null,
    state?: AgentInboxState,
    filters: { messageIds?: string[]; externalSource?: string } = {},
  ): Promise<AgentInboxListView[]> {
    if (filters.messageIds && filters.messageIds.length > 200) {
      throw new BadRequestException('message_ids must contain at most 200 message ids.');
    }
    const result = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const items = await tx.agentInboxItem.findMany({
        // Explicit workspaceId predicate (defense-in-depth: the real fence when
        // RLS is inert under the owner role) + a bound so this hot path — drained
        // on every agent-inbox view and assistant stream — can never turn into an
        // unbounded cross-tenant scan.
        where: {
          workspaceId,
          ...this.agentInboxScopeWhere(scope),
          ...(state
            ? { state }
            : filters.messageIds !== undefined
              ? {}
              : { state: AgentInboxState.PENDING }),
          ...(filters.messageIds !== undefined ? { messageId: { in: filters.messageIds } } : {}),
          ...(filters.externalSource !== undefined
            ? { message: { is: { externalSource: filters.externalSource } } }
            : {}),
        },
        orderBy: { createdAt: 'desc' },
        include: { message: true },
        take: 200,
      });
      const kitIds = [
        ...new Set(
          items
            .map((item) => item.message?.kitId)
            .filter((kitId): kitId is string => typeof kitId === 'string' && kitId.length > 0),
        ),
      ];
      const kits =
        kitIds.length > 0 && typeof tx.agentSendKit?.findMany === 'function'
          ? await tx.agentSendKit.findMany({ where: { workspaceId, kitId: { in: kitIds } } })
          : [];
      const readableKits = await Promise.all(
        kits.map((kit) => this.expireSendKitOnRead(tx, kit, new Date())),
      );
      return { items, kits: readableKits };
    });
    // Lazy TARGET BACKFILL: items staged before target-capture existed carry only
    // bare thread_ids, so their approval cards could only say "N threads". Resolve
    // the real subjects on read (bounded, OUTSIDE the tx — the §3 JMAP lesson) and
    // persist, so old pending batches become reviewable too. Degrade-clean.
    await this.backfillNativeCleanupTargets(workspaceId, ucUid, result.items);
    const kits = new Map(result.kits.map((kit) => [kit.kitId, kit]));
    return result.items.map((it) => ({
      ...this.inboxView(it, it.message, kits.get(it.message?.kitId ?? '')),
      external_source:
        it.kind === AgentInboxKind.EMAIL ? (it.message?.externalSource ?? null) : null,
      external_ref: it.kind === AgentInboxKind.EMAIL ? (it.message?.externalRef ?? null) : null,
    }));
  }

  /** Pending inbox rows plus one pending item for every proposed send kit. */
  async countAgentInboxPending(workspaceId: string, ucUid: string | null): Promise<number> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const sendKitAddresses = await this.visibleSendKitAddresses(tx, workspaceId, ucUid);
      const [drafts, kits] = await Promise.all([
        tx.agentInboxItem.count({
          where: {
            workspaceId,
            ...this.agentInboxScopeWhere(scope),
            state: AgentInboxState.PENDING,
          },
        }),
        tx.agentSendKit.count({
          where: {
            workspaceId,
            state: AgentSendKitState.PROPOSED,
            expiresAt: { gt: new Date() },
            ...this.sendKitScopeWhere(sendKitAddresses),
          },
        }),
      ]);
      return drafts + kits;
    });
  }

  // ── application-owned drafts: read + withdraw by the compose tuple ──────
  //
  // The application that staged a draft (compose_email mode=draft) may need to
  // take it back before a person decides: the signer signed, the request was
  // voided, the reminder is moot. It holds mail:write, never agent-inbox:approve,
  // so it cannot reject; and a rejection would read as a person's decision
  // anyway. These two methods address the draft by the caller's OWN compose
  // tuple and are fenced to the CREDENTIAL that staged it (the item's
  // stagedByCredential, `pat:<token id>` or `client:<client id>`, never the
  // user: one person holds many tokens): any other credential, any other
  // tuple, reads null exactly like an unknown id, so one application cannot
  // probe or withdraw another's drafts, and a reviewer's token cannot withdraw
  // what an application staged. A null credential matches nothing.

  /** One staged draft's state by (external_source, external_ref); null when not this credential's. */
  async getAgentInboxDraft(
    workspaceId: string,
    ucUid: string | null,
    credential: string | null,
    externalSource: string,
    externalRef: string,
  ): Promise<AgentInboxDraftView | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const own = await this.findOwnStagedDraft(
        tx,
        workspaceId,
        ucUid,
        credential,
        externalSource,
        externalRef,
      );

      return own ? this.draftView(own.item, own.message) : null;
    });
  }

  /**
   * Withdraw the caller's own staged draft: PENDING → WITHDRAWN, the message
   * PENDING_APPROVAL → WITHDRAWN, the mirrored provider draft tidied exactly as
   * reject does, audited as WITHDRAWN (not REJECTED). Only a PENDING item whose
   * message is still PENDING_APPROVAL or FAILED changes; anything else (already
   * approved, rejected, withdrawn, or a message that may have left:
   * UNKNOWN_OUTCOME) is returned unchanged with `withdrawn: false`. Not this
   * credential's draft → null.
   */
  async withdrawAgentInboxDraft(
    workspaceId: string,
    ucUid: string | null,
    credential: string | null,
    externalSource: string,
    externalRef: string,
    note?: string | null,
  ): Promise<AgentInboxWithdrawResult | null> {
    const probe = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      this.findOwnStagedDraft(tx, workspaceId, ucUid, credential, externalSource, externalRef),
    );

    if (!probe) return null;
    if (!this.withdrawable(probe.item.state, probe.message.status)) {
      return {
        withdrawn: false,
        mirrorCleanup: 'none',
        ...this.sendUnknownReason(probe.message.status),
        draft: this.draftView(probe.item, probe.message),
      };
    }
    const result = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      // Conditional claim: only a still-PENDING row flips, so a person's
      // approve or reject racing this call wins or loses atomically.
      const claimed = await tx.agentInboxItem.updateMany({
        where: {
          id: probe.item.id,
          workspaceId,
          state: AgentInboxState.PENDING,
          // A send that ended UNKNOWN_OUTCOME resets the item to PENDING; the
          // message status must gate the claim too, atomically.
          message: {
            is: {
              status: { in: [EmailMessageStatus.PENDING_APPROVAL, EmailMessageStatus.FAILED] },
            },
          },
        },
        data: {
          state: AgentInboxState.WITHDRAWN,
          // Not a person's decision: no reviewer attribution, only the note.
          reviewedByUcUid: null,
          reviewedAt: new Date(),
          reviewNote: note ?? `Withdrawn by ${externalSource}`,
        },
      });
      if (claimed.count !== 1) {
        const current = await this.findOwnStagedDraft(
          tx,
          workspaceId,
          ucUid,
          credential,
          externalSource,
          externalRef,
        );

        return current
          ? {
              withdrawn: false,
              mirrorCleanup: 'none' as 'ok' | 'failed' | 'none',
              ...this.sendUnknownReason(current.message.status),
              draft: this.draftView(current.item, current.message),
            }
          : null;
      }
      // The message follows only from the pure staged state; a FAILED attempt
      // keeps its failure record (the item state is what the queue reads).
      await tx.emailMessage.updateMany({
        where: { id: probe.message.id, status: EmailMessageStatus.PENDING_APPROVAL },
        data: { status: EmailMessageStatus.WITHDRAWN },
      });
      this.logger.log(
        `agent-inbox item ${probe.item.id} WITHDRAWN by ${externalSource}: message ${probe.message.id} will not be sent`,
      );
      await this.recordAction(tx, workspaceId, {
        kind: AgentActionKind.WITHDRAWN,
        agentKey: probe.item.draftedBy ?? externalSource,
        messageId: probe.message.id,
        actorUcUid: ucUid,
        detail: probe.message.subject ?? null,
      });
      const fresh = await tx.agentInboxItem.findUniqueOrThrow({
        where: { id: probe.item.id },
        include: { message: true },
      });
      return {
        withdrawn: true,
        mirrorCleanup: 'none' as 'ok' | 'failed' | 'none',
        draft: this.draftView(fresh, fresh.message ?? probe.message),
      };
    });
    // Only the caller that WON the claim tidies the mirrored Drafts copy, so a
    // racing approve (which already sent) never has its mirror touched here.
    // Best-effort and outside the tx; `mirrorCleanup` tells the caller whether
    // a copy may remain in the user's Drafts folder.
    if (result?.withdrawn) {
      result.mirrorCleanup = await this.reconcileMirroredDraft(
        workspaceId,
        ucUid,
        probe.item.id,
        'rejected',
      );
    }
    return result;
  }

  private sendUnknownReason(status: EmailMessageStatus): { reason?: 'send_outcome_unknown' } {
    return status === EmailMessageStatus.UNKNOWN_OUTCOME ? { reason: 'send_outcome_unknown' } : {};
  }

  private withdrawable(state: AgentInboxState, status: EmailMessageStatus): boolean {
    return (
      state === AgentInboxState.PENDING &&
      (status === EmailMessageStatus.PENDING_APPROVAL || status === EmailMessageStatus.FAILED)
    );
  }

  /**
   * The caller's own staged EMAIL draft by the compose tuple, or null. Fences:
   * the workspace (the unique tuple is per workspace), the staging CREDENTIAL
   * (item.stagedByCredential === the caller's credential identity; a null or
   * empty credential on either side never matches, so rows staged before the
   * column, or by a person's session, are never addressable here), and the
   * member's mailbox scope exactly as the queue listing applies it.
   */
  private async findOwnStagedDraft(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ucUid: string | null,
    credential: string | null,
    externalSource: string,
    externalRef: string,
  ): Promise<{ item: AgentInboxItem; message: EmailMessage } | null> {
    if (!credential) return null;
    const message = await tx.emailMessage.findUnique({
      where: {
        workspaceId_externalSource_externalRef: { workspaceId, externalSource, externalRef },
      },
      include: { agentInbox: true },
    });
    if (!message || !message.agentInbox) return null;
    if (message.agentInbox.kind !== AgentInboxKind.EMAIL) return null;
    if (!message.agentInbox.stagedByCredential) return null;
    if (message.agentInbox.stagedByCredential !== credential) return null;

    const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
    if (scope.governed) {
      const visible = message.mailboxAccountId
        ? scope.ids.includes(message.mailboxAccountId)
        : !!message.agentInbox.draftedBy &&
          ((scope.agentKeys ?? []).includes(message.agentInbox.draftedBy) ||
            (scope.memberKeys ?? []).includes(message.agentInbox.draftedBy));
      if (!visible) return null;
    }
    return { item: message.agentInbox, message };
  }

  private draftView(item: AgentInboxItem, message: EmailMessage): AgentInboxDraftView {
    return {
      item_id: item.id,
      message_id: message.id,
      external_source: message.externalSource ?? '',
      external_ref: message.externalRef ?? '',
      state: item.state.toLowerCase(),
      message_status: this.statusWire(message.status),
      send_at: message.sendAt ? message.sendAt.toISOString() : null,
      reviewed_at: item.reviewedAt ? item.reviewedAt.toISOString() : null,
      review_note: item.reviewNote ?? null,
      // EO-APPROVAL-NOTE-1: the approver-only note staged with this draft.
      approval_note: item.approvalNote ?? null,
      created_at: item.createdAt.toISOString(),
      updated_at: item.updatedAt.toISOString(),
    };
  }

  async listSendKits(
    workspaceId: string,
    ucUid: string | null,
    state?: AgentSendKitListState,
  ): Promise<AgentSendKitListView[]> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const now = new Date();
      const sendKitAddresses = await this.visibleSendKitAddresses(tx, workspaceId, ucUid);
      const rows = await tx.agentSendKit.findMany({
        where: {
          workspaceId,
          ...this.sendKitStateWhere(state, now),
          ...this.sendKitScopeWhere(sendKitAddresses),
        },
        orderBy: [{ state: 'asc' }, { proposedAt: 'desc' }, { expiresAt: 'desc' }],
        take: 200,
      });
      return Promise.all(rows.map((row) => this.sendKitView(tx, row, false, now)));
    });
  }

  async getSendKit(
    workspaceId: string,
    ucUid: string | null,
    kitId: string,
  ): Promise<AgentSendKitListView | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const sendKitAddresses = await this.visibleSendKitAddresses(tx, workspaceId, ucUid);
      const row = await tx.agentSendKit.findFirst({ where: { kitId, workspaceId } });
      if (row && !this.sendKitAddressVisible(row.fromAddress, sendKitAddresses)) return null;
      return row ? this.sendKitView(tx, row, true) : null;
    });
  }

  private sendKitStateWhere(
    state: AgentSendKitListState | undefined,
    now: Date,
  ): Prisma.AgentSendKitWhereInput {
    if (!state) return {};
    if (state === AgentSendKitState.EXPIRED) {
      return {
        OR: [
          { state: AgentSendKitState.EXPIRED },
          {
            state: { in: [AgentSendKitState.PROPOSED, AgentSendKitState.APPROVED] },
            expiresAt: { lte: now },
          },
        ],
      };
    }
    if (state === AgentSendKitState.PROPOSED || state === AgentSendKitState.APPROVED) {
      return { state, expiresAt: { gt: now } };
    }
    return { state };
  }

  async proposeSendKit(
    workspaceId: string,
    proposedBy: string,
    input: AgentSendKitProposalInput,
  ): Promise<AgentSendKitListView> {
    if (!proposedBy)
      throw new ForbiddenException('A proposer identity is required for a send kit.');
    const title = input.title.trim();
    if (!title) throw new BadRequestException('title is required.');
    if (title.length > 200) throw new BadRequestException('title must be at most 200 characters.');
    if (!Number.isFinite(input.expiresAt.getTime()) || input.expiresAt <= new Date()) {
      throw new BadRequestException('expires_at must be in the future.');
    }

    const definition = this.buildSendKitDefinition(input);
    const templateSha256 = agentSendKitTemplateSha256(definition);
    const proposedAt = new Date();
    let notifyProposal = false;

    const result = await this.prisma.withWorkspace(workspaceId, proposedBy, async (tx) => {
      await tx.$queryRaw`SELECT "kitId" FROM "agent_send_kits" WHERE "workspaceId" = ${workspaceId} AND "kitId" = ${input.kitId} FOR UPDATE`;
      const sendKitAddresses = await this.visibleSendKitAddresses(tx, workspaceId, proposedBy);
      if (!this.sendKitAddressVisible(definition.fromAddress, sendKitAddresses)) {
        const scope = await resolveMailboxScope(tx, workspaceId, proposedBy);
        if (scope.patScoped) {
          const mailbox = await tx.mailboxAccount.findFirst({
            where: {
              workspaceId,
              emailAddress: { equals: definition.fromAddress, mode: 'insensitive' },
            },
            select: { id: true },
          });
          if (mailbox) throw new MailboxOutOfScopeException();
        }
        throw new NotFoundException('Mailbox not found.');
      }
      const existing = await tx.agentSendKit.findFirst({
        where: { kitId: input.kitId, workspaceId },
      });
      if (existing) {
        const state = existing.state ?? AgentSendKitState.APPROVED;
        const identical =
          existing.templateSha256 === templateSha256 &&
          sameInstant(existing.expiresAt, input.expiresAt) &&
          existing.title === title;
        if (identical) return { ...(await this.sendKitView(tx, existing, true)), replaced: false };
        if (state !== AgentSendKitState.PROPOSED) {
          throw new ConflictException({
            reason: 'kit_immutable',
            message: 'An approved or rejected send kit cannot be changed.',
          });
        }
        notifyProposal = true;
        const replaced = await tx.agentSendKit.update({
          where: { kitId: input.kitId },
          data: this.sendKitProposalData(
            workspaceId,
            proposedBy,
            title,
            input,
            definition,
            templateSha256,
            proposedAt,
          ),
        });
        return { ...(await this.sendKitView(tx, replaced, true)), replaced: true };
      }

      notifyProposal = true;
      const created = await tx.agentSendKit.create({
        data: {
          kitId: input.kitId,
          ...this.sendKitProposalData(
            workspaceId,
            proposedBy,
            title,
            input,
            definition,
            templateSha256,
            proposedAt,
          ),
        },
      });
      return { ...(await this.sendKitView(tx, created, true)), replaced: false };
    });
    if (notifyProposal && result.state === AgentSendKitState.PROPOSED)
      this.fireApprovalNotice({
        id: result.kit_id,
        workspaceId,
        kind: 'SEND KIT',
        summary: result.title,
        draftedBy: proposedBy,
        approvalUrl: result.approval_url,
      });
    return result;
  }

  private buildSendKitDefinition(input: AgentSendKitDefinitionInput): AgentSendKitDefinition {
    try {
      return buildAgentSendKitDefinition(input);
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : 'Invalid send-kit definition.',
      );
    }
  }

  private sendKitProposalData(
    workspaceId: string,
    proposedBy: string,
    title: string,
    input: AgentSendKitProposalInput,
    definition: AgentSendKitDefinition,
    templateSha256: string,
    proposedAt: Date,
  ) {
    return {
      workspaceId,
      state: AgentSendKitState.PROPOSED,
      expiredFromState: null,
      title,
      proposedBy,
      proposedAt,
      approvedBy: null,
      approvedAt: null,
      rejectedBy: null,
      rejectedAt: null,
      note: input.note?.trim().slice(0, 2000) || null,
      returnNote: null,
      returnedBy: null,
      returnedAt: null,
      supersededByKitId: null,
      templateSha256,
      bodyTemplate: definition.bodyTemplate,
      placeholderRules: definition.placeholderRules as Prisma.InputJsonValue,
      optionalLines: definition.optionalLines as unknown as Prisma.InputJsonValue,
      subjects: definition.subjects,
      recipients: definition.recipients,
      recipientHashes: definition.recipientHashes,
      fromAddress: definition.fromAddress,
      capPerDay: definition.capPerDay,
      expiresAt: input.expiresAt,
    };
  }

  private async sendKitView(
    tx: WorkspaceTxClient,
    row: AgentSendKit,
    full: boolean,
    now = new Date(),
  ): Promise<AgentSendKitListView> {
    row = await this.expireSendKitOnRead(tx, row, now);
    const dayWindow = businessDayWindow(now);
    const sentToday = tx.emailMessage?.count
      ? await tx.emailMessage.count({
          where: {
            workspaceId: row.workspaceId,
            kitId: row.kitId,
            sentAt: { gte: dayWindow.start, lt: dayWindow.end },
          },
        })
      : 0;
    const unsent = await this.unsentSendKitRecipients(tx, row);
    const view: AgentSendKitListView = {
      id: row.kitId,
      kit_id: row.kitId,
      title: row.title ?? row.kitId,
      state: row.state ?? AgentSendKitState.APPROVED,
      from: row.fromAddress ?? '',
      from_address: row.fromAddress ?? '',
      cap_per_day: row.capPerDay ?? 0,
      approval_seconds_between: DEFAULT_KIT_APPROVAL_SECONDS_BETWEEN,
      expires_at: row.expiresAt?.toISOString?.() ?? '',
      subjects: row.subjects ?? [],
      recipient_count:
        row.recipients && row.recipients.length > 0
          ? row.recipients.length
          : (row.recipientHashes?.length ?? 0),
      template_sha256: row.templateSha256,
      proposed_by: row.proposedBy,
      proposed_at: row.proposedAt?.toISOString() ?? null,
      approved_by: row.approvedBy,
      approved_at: row.approvedAt?.toISOString() ?? null,
      rejected_by: row.rejectedBy,
      rejected_at: row.rejectedAt?.toISOString() ?? null,
      note: row.note,
      return_note: row.returnNote ?? null,
      returned_by: row.returnedBy ?? null,
      returned_at: row.returnedAt?.toISOString() ?? null,
      superseded_by_kit_id: row.supersededByKitId ?? null,
      sent_today: sentToday,
      unsent_count: unsent.count,
    };
    if (this.approvalLinks && row.state === AgentSendKitState.PROPOSED && row.expiresAt > now) {
      view.approval_url = await this.approvalLinks.issue(tx, kitTarget(row));
    }
    if (full) {
      view.body_template = row.bodyTemplate ?? '';
      view.placeholder_rules = row.placeholderRules as Record<string, string>;
      view.optional_lines = Array.isArray(row.optionalLines)
        ? row.optionalLines.filter((line): line is number => typeof line === 'number')
        : [];
      view.recipients = row.recipients ?? [];
      view.recipient_hashes = row.recipientHashes ?? [];
      view.remaining_recipients = unsent.recipients;
    }
    return view;
  }

  private async expireSendKitOnRead(
    tx: WorkspaceTxClient,
    row: AgentSendKit,
    now: Date,
  ): Promise<AgentSendKit> {
    const state = row.state ?? AgentSendKitState.APPROVED;
    if (
      (state !== AgentSendKitState.PROPOSED && state !== AgentSendKitState.APPROVED) ||
      !Number.isFinite(row.expiresAt?.getTime?.()) ||
      row.expiresAt > now
    ) {
      return row;
    }
    const expiredFromState = row.expiredFromState ?? state;
    if (typeof tx.agentSendKit?.updateMany !== 'function') {
      return { ...row, state: AgentSendKitState.EXPIRED, expiredFromState };
    }
    // EO-STATUS-GUARD-1 (OPT): expire-on-read is a read-time mutation. Claim the
    // flip conditionally — only while the kit is STILL in an expirable state
    // (PROPOSED/APPROVED) and STILL past its expiry. A concurrent approval /
    // rejection / extension may have moved it since our read; a bare update
    // would clobber that transition (and record a stale expiredFromState). A
    // missed claim re-reads the fresh row and returns it — no clobber.
    const claimed = await tx.agentSendKit.updateMany({
      where: {
        kitId: row.kitId,
        workspaceId: row.workspaceId,
        state: { in: [AgentSendKitState.PROPOSED, AgentSendKitState.APPROVED] },
        expiresAt: { lte: now },
      },
      data: { state: AgentSendKitState.EXPIRED, expiredFromState },
    });
    if (claimed.count === 0) {
      const fresh = await tx.agentSendKit.findFirst({
        where: { kitId: row.kitId, workspaceId: row.workspaceId },
      });
      if (fresh) return fresh;
      // The kit row was deleted between our read and the claim: there is no
      // fresh row to report. Never return the pre-expiry row — it would claim
      // a state the kit no longer has (reviewer P3-3). Report the EXPIRED view
      // this read was going to produce: a terminal state, so no caller can act
      // on a kit that no longer exists.
      return { ...row, state: AgentSendKitState.EXPIRED, expiredFromState };
    }
    return { ...row, state: AgentSendKitState.EXPIRED, expiredFromState };
  }

  private sendKitState(
    row: Pick<AgentSendKit, 'state' | 'expiresAt'>,
    now: Date,
  ): AgentSendKitState {
    const state = row.state ?? AgentSendKitState.APPROVED;
    if (
      (state === AgentSendKitState.PROPOSED || state === AgentSendKitState.APPROVED) &&
      Number.isFinite(row.expiresAt?.getTime?.()) &&
      row.expiresAt <= now
    ) {
      return AgentSendKitState.EXPIRED;
    }
    return state;
  }

  private async unsentSendKitRecipients(
    tx: WorkspaceTxClient,
    row: AgentSendKit,
  ): Promise<{ count: number; recipients: string[] }> {
    const sentHashes = new Set<string>();
    if (typeof tx.emailMessage?.findMany === 'function') {
      const sent = await tx.emailMessage.findMany({
        where: { workspaceId: row.workspaceId, kitId: row.kitId, sentAt: { not: null } },
        select: { toAddress: true, toAddresses: true },
      });
      for (const message of sent) {
        const addresses = message.toAddresses?.length
          ? message.toAddresses
          : message.toAddress
            ? [message.toAddress]
            : [];
        for (const address of addresses) {
          if (address) sentHashes.add(recipientHash(address));
        }
      }
    }
    const recipients = (row.recipients ?? []).filter(
      (address) => !sentHashes.has(recipientHash(address)),
    );
    if (recipients.length > 0 || (row.recipients ?? []).length > 0) {
      return { count: recipients.length, recipients };
    }
    const hashes = row.recipientHashes ?? [];
    return {
      count: hashes.filter((hash) => !sentHashes.has(hash)).length,
      recipients: [],
    };
  }

  /**
   * Resolve + persist the `targets` preview for up to 3 PENDING native CLEANUP
   * items whose payload predates target-capture (bare thread_ids only). Persists
   * only when at least one subject resolved — a momentarily-dormant engine just
   * retries on a later list instead of freezing a count-only card forever.
   */
  private async backfillNativeCleanupTargets(
    workspaceId: string,
    ucUid: string | null,
    items: Array<{ id: string; state: AgentInboxState; kind: AgentInboxKind; payload: unknown }>,
  ): Promise<void> {
    const isRec = (v: unknown): v is Record<string, unknown> =>
      !!v && typeof v === 'object' && !Array.isArray(v);
    const candidates = items
      .filter((it) => {
        if (it.state !== AgentInboxState.PENDING || it.kind !== AgentInboxKind.CLEANUP)
          return false;
        if (!isRec(it.payload)) return false;
        const p = it.payload;
        return (
          p.native === true &&
          Array.isArray(p.thread_ids) &&
          p.thread_ids.length > 0 &&
          !isRec(p.targets)
        );
      })
      .slice(0, 3);
    for (const it of candidates) {
      try {
        const payload = it.payload as Record<string, unknown>;
        const ids = (payload.thread_ids as unknown[])
          .map((t) => String(t ?? '').trim())
          .filter(Boolean);
        const verb =
          String(payload.action ?? '').toUpperCase() === 'TRASH' ? 'Move to Trash' : 'Archive';
        const preview = await this.resolveNativeCleanupTargets(
          workspaceId,
          ucUid,
          ids,
          MAX_TARGET_ROWS,
        );
        if (preview.rows.length === 0) continue; // engine dormant/rotated - retry next list
        // EO-ERRMASK-P3-1b: a preview that came out of an erroring scan is
        // known-incomplete - persisting it would FREEZE the card on a partial
        // list presented as complete. Leave the count-only line and retry on
        // a later list (same rule as the dormant engine above).
        if (preview.scanError) continue;
        const next = {
          ...payload,
          targets: {
            verb,
            scope: 'threads' as const,
            provider: 'this inbox',
            total: ids.length,
            rows: preview.rows,
            truncated: ids.length > preview.rows.length,
          },
        };
        await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
          // Fenced by id+workspace+state: never rewrites a foreign or already-
          // reviewed item (approval may have raced this resolve).
          tx.agentInboxItem.updateMany({
            where: { id: it.id, workspaceId, state: AgentInboxState.PENDING },
            data: { payload: next as Prisma.InputJsonValue },
          }),
        );
        it.payload = next; // this response already renders the resolved preview
      } catch (err) {
        this.logger.warn(
          `email: resolve cleanup preview failed item=${it.id}: ${(err as Error).message}`,
        );
        /* degrade-clean: the card keeps its count-only line until a later list */
      }
    }
  }

  /**
   * Stage a NATIVE bulk-triage batch (Archive/Trash specific threads in the
   * sovereign James inbox) as a PENDING CLEANUP agent-inbox item — the chat's
   * "clean up my inbox" lane for the native mailbox (external Gmail/M365 cleanup
   * goes through the Cleaner Engine's stageCleanupRequest instead). Nothing moves
   * until a human approves; approval both moves the mail in James AND tags the
   * overlay. Dedupes + caps the thread id list. Returns the staged item view (its
   * id backs the confirm card), or null when no valid thread ids were given.
   */
  async stageNativeCleanup(
    workspaceId: string,
    ucUid: string | null,
    disposition: MessageDisposition,
    threadIds: string[],
    opts?: { agentKey?: string | null; reason?: string | null },
  ): Promise<AgentInboxView | null> {
    const ids = Array.from(
      new Set(threadIds.map((t) => String(t ?? '').trim()).filter(Boolean)),
    ).slice(0, 50);
    if (ids.length === 0) return null;
    const draftedBy = opts?.agentKey ?? 'email-ops-assistant';
    await this.assertAgentWriteAllowed(workspaceId, ucUid, draftedBy);
    const folder = this.dispositionFolder(disposition);
    const verb = disposition === MessageDisposition.TRASH ? 'Move to Trash' : 'Archive';
    const summary = `${verb} ${ids.length} thread${ids.length === 1 ? '' : 's'} in your inbox`;
    // Resolve a bounded subject preview BEFORE the tx (JMAP reads must never run
    // inside withWorkspace — the §3 send lesson). Best-effort: an unreachable
    // mailbox yields no rows and the card degrades to the count + verb.
    // EO-ERRMASK-P3-1b: when the read itself FAILED the persisted preview
    // carries scanError + a fixed reason so the confirm card shows "Could not
    // read every message; try again" instead of presenting the partial rows
    // as the complete truth.
    const preview = await this.resolveNativeCleanupTargets(
      workspaceId,
      ucUid,
      ids,
      MAX_TARGET_ROWS,
    );
    const targets = {
      verb,
      scope: 'threads' as const,
      provider: 'this inbox',
      total: ids.length,
      rows: preview.rows,
      truncated: ids.length > preview.rows.length,
      ...(preview.scanError ? { scanError: true, scanReason: preview.scanReason } : {}),
    };
    // The agent's stated WHY, shown beside the targets on the approval card —
    // "what + why" is the minimum a human needs to trust a destructive batch.
    const reason =
      String(opts?.reason ?? '')
        .trim()
        .slice(0, 300) || null;
    const item = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      return tx.agentInboxItem.create({
        data: {
          workspaceId,
          messageId: null,
          kind: AgentInboxKind.CLEANUP,
          // `targets` carries the concrete, bounded preview (subjects) the human
          // sees before approving; the raw thread_ids drive the actual move.
          payload: {
            native: true,
            action: disposition,
            folder,
            thread_ids: ids,
            targets,
            ...(reason ? { reason } : {}),
          },
          state: AgentInboxState.PENDING,
          draftedBy,
          summary,
        },
      });
    });
    // Wave 9: agent-staged cleanup is inherently agent-initiated + destructive —
    // notify Stable AFTER the tx commits. The summary ("Archive N threads …") is
    // the human-facing content; degrade-clean (never affects the staged batch).
    this.fireApprovalNotice({
      id: item.id,
      workspaceId,
      kind: AgentInboxKind.CLEANUP,
      summary,
      draftedBy,
    });
    return this.inboxView(item, null);
  }

  /**
   * Stage a NATIVE UNSUBSCRIBE request after reading the advertised RFC 2369 /
   * RFC 8058 target from each requested James thread. Only threads with an
   * explicit HTTPS one-click URL or mailto target enter the approval queue;
   * sender-based guesses and GET-only links are never staged.
   */
  async stageNativeUnsubscribe(
    workspaceId: string,
    ucUid: string | null,
    threadIds: string[],
    opts?: { agentKey?: string | null; reason?: string | null },
  ): Promise<{
    view: AgentInboxView | null;
    stagedThreadIds: string[];
    skipped: Array<{ thread_id: string; reason: string }>;
    targets: {
      verb: string;
      scope: 'threads';
      provider: string;
      total: number;
      rows: Array<{ subject: string | null; sender: string | null }>;
      truncated: boolean;
    } | null;
  }> {
    const ids = Array.from(new Set(threadIds.map((id) => String(id).trim()).filter(Boolean))).slice(
      0,
      50,
    );
    if (ids.length === 0) return { view: null, stagedThreadIds: [], skipped: [], targets: null };
    const draftedBy = opts?.agentKey ?? 'email-ops-assistant';
    await this.assertAgentWriteAllowed(workspaceId, ucUid, draftedBy);
    const rationale =
      String(opts?.reason ?? '')
        .trim()
        .slice(0, 300) ||
      'Use the List-Unsubscribe target advertised by the message; no sender or URL was guessed.';
    const mailboxes = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      this.readableMailboxes(tx, workspaceId, ucUid),
    );
    const nativeMailboxes = mailboxes.filter((mailbox) => !this.mailProvider.handles(mailbox));
    const resolution = await resolveNativeUnsubscribeTargets(
      nativeMailboxes,
      ids,
      (mailbox, threadId) => this.stalwart.getThreadDetail(mailbox, threadId),
      rationale,
    );
    if (resolution.targets.length === 0) {
      return { view: null, stagedThreadIds: [], skipped: resolution.skipped, targets: null };
    }

    const preview = {
      verb: 'Unsubscribe',
      scope: 'threads' as const,
      provider: 'this inbox',
      total: resolution.targets.length,
      rows: resolution.targets.slice(0, MAX_TARGET_ROWS).map((target) => ({
        subject: target.subject,
        sender: target.sender,
      })),
      truncated: resolution.targets.length > MAX_TARGET_ROWS,
    };
    const summary = `Unsubscribe ${resolution.targets.length} thread${resolution.targets.length === 1 ? '' : 's'} in your inbox`;
    const item = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) =>
      tx.agentInboxItem.create({
        data: {
          workspaceId,
          messageId: null,
          kind: AgentInboxKind.CLEANUP,
          payload: {
            native: true,
            action: 'UNSUBSCRIBE',
            folder: 'inbox',
            thread_ids: resolution.targets.map((target) => target.thread_id),
            unsubscribe_targets: resolution.targets,
            targets: preview,
            reason: rationale,
          } as any,
          state: AgentInboxState.PENDING,
          draftedBy,
          summary,
        },
      }),
    );
    this.fireApprovalNotice({
      id: item.id,
      workspaceId,
      kind: AgentInboxKind.CLEANUP,
      summary,
      draftedBy,
    });
    return {
      view: this.inboxView(item, null),
      stagedThreadIds: resolution.targets.map((target) => target.thread_id),
      skipped: resolution.skipped,
      targets: preview,
    };
  }

  /** Shared pause fence for agent-originated writes outside compose_email. */
  async assertAgentWriteAllowed(
    workspaceId: string,
    ucUid: string | null,
    agentKey: string,
  ): Promise<void> {
    const state = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const [workspace, agent] = await Promise.all([
        tx.workspace.findUnique({ where: { id: workspaceId }, select: { agentsPaused: true } }),
        tx.agent.findFirst({
          where: { workspaceId, key: agentKey, active: true },
          select: { paused: true },
        }),
      ]);
      return {
        agentsPaused: workspace?.agentsPaused ?? false,
        agentPaused: agent?.paused ?? false,
      };
    });
    if (state.agentsPaused) throw new ForbiddenException('Agents are paused for this workspace.');
    if (state.agentPaused) throw new ConflictException(`Agent '${agentKey}' is paused.`);
  }

  /**
   * Best-effort bounded subject/sender preview for a NATIVE cleanup batch: read the
   * inbox folder of each readable James mailbox once and map the (bounded) requested
   * thread ids to their subject + first participant. Never throws.
   *
   * EO-ERRMASK-P3-1b: an unreachable mailbox or a failed mailbox-list read used to
   * degrade the confirm card to a silent [] / a truncated list presented as the
   * whole answer. The result now carries `scanError` + a fixed short `scanReason`
   * ('mailbox_list_unavailable' | 'message_read_failed' - never the exception
   * text) so the card can say "Could not read every message; try again" instead of
   * presenting a partial list as complete. A clean scan (even one that resolves no
   * rows) keeps scanError false - the honest empty is unchanged.
   */
  private async resolveNativeCleanupTargets(
    workspaceId: string,
    ucUid: string | null,
    threadIds: string[],
    limit: number,
  ): Promise<{
    rows: Array<{ subject: string | null; sender: string | null }>;
    scanError: boolean;
    scanReason: string | null;
  }> {
    const wanted = threadIds.slice(0, Math.max(0, limit));
    if (wanted.length === 0) return { rows: [], scanError: false, scanReason: null };
    try {
      const mailboxes = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
        this.readableMailboxes(tx, workspaceId, ucUid),
      );
      const found = new Map<string, { subject: string | null; sender: string | null }>();
      let scanError = false;
      let scanReason: string | null = null;
      for (const mb of mailboxes) {
        if (this.mailProvider.handles(mb)) continue; // native James mailboxes only
        if (found.size >= wanted.length) break;
        let res: Awaited<ReturnType<StalwartPort['listFolderThreads']>> | null = null;
        try {
          res = await this.stalwart.listFolderThreads(mb.emailAddress, {
            folder: 'inbox',
            limit: 200,
            offset: 0,
          });
        } catch {
          // EO-ERRMASK-P3-1b: skipping the mailbox is fine, staying SILENT is
          // not - the preview is now known-truncated (fixed reason only).
          scanError = true;
          scanReason = scanReason ?? 'message_read_failed';
          continue;
        }
        for (const t of res?.threads ?? []) {
          if (!found.has(t.id) && wanted.includes(t.id)) {
            const p = t.participants?.[0] ?? null;
            found.set(t.id, {
              subject: t.subject ?? null,
              sender: p ? (p.name ?? p.address ?? null) : null,
            });
          }
        }
      }
      // Preserve the requested order; drop ids we couldn't resolve.
      return {
        rows: wanted
          .map((id) => found.get(id))
          .filter((row): row is { subject: string | null; sender: string | null } => Boolean(row)),
        scanError,
        scanReason,
      };
    } catch {
      // The mailbox list itself could not be read: no rows AND the card must
      // say the read failed instead of showing an empty complete preview.
      return { rows: [], scanError: true, scanReason: 'mailbox_list_unavailable' };
    }
  }

  /** Execute parsed native unsubscribe targets through the approved lanes. */
  private async runNativeUnsubscribe(
    targets: NativeUnsubscribeTarget[],
  ): Promise<NativeUnsubscribeBatchResult> {
    return executeNativeUnsubscribeTargets(
      targets,
      this.nativeUnsubscribeHttp,
      (mailbox, request, transactional) => this.stalwart.send(mailbox, request, transactional),
    );
  }

  /**
   * Execute an approved NATIVE cleanup batch OUTSIDE any tx (the JMAP moves are
   * external calls — the §3 send-tx lesson): for each thread, move it in James to
   * the target folder (best-effort) AND tag the disposition overlay so the reader
   * reflects the move even when a mailbox is momentarily unreachable. Returns how
   * many threads were moved in James (the overlay is always tagged).
   */
  private async runNativeCleanup(
    workspaceId: string,
    ucUid: string | null,
    disposition: MessageDisposition,
    threadIds: string[],
  ): Promise<number> {
    let moved = 0;
    for (const threadId of threadIds) {
      const res = await this.moveThreadToFolderAcrossMailboxes(
        workspaceId,
        ucUid,
        threadId,
        disposition,
      );
      if (res.moved) {
        moved += 1;
      }
    }
    await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      for (const threadId of threadIds) {
        await tx.threadDisposition.upsert({
          where: { workspaceId_threadId: { workspaceId, threadId } },
          create: {
            workspaceId,
            threadId,
            disposition,
            setByUcUid: ucUid,
            setByAgentKey: 'email-ops-assistant',
          },
          update: { disposition, setByUcUid: ucUid, setByAgentKey: 'email-ops-assistant' },
        });
      }
    });
    return moved;
  }

  /**
   * Peek an inbox item's kind WITHOUT touching it — the approve front doors use
   * this to route the entitlement gate per kind (EMAIL sends → dual-SKU compose;
   * CLEANUP runs a cleaner batch → cleaner SKU) before delegating the approval.
   * Tenant fence: scope by workspaceId so a foreign item id resolves to null
   * (→ 404) and can NEVER be probed across tenants. RLS is inert under the
   * owner role today, so this explicit predicate is the real guard.
   */
  async peekAgentInboxKind(
    workspaceId: string,
    ucUid: string | null,
    itemId: string,
  ): Promise<AgentInboxKind | null> {
    const item = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      return tx.agentInboxItem.findFirst({
        where: { id: itemId, workspaceId, ...this.agentInboxScopeWhere(scope) },
        select: { kind: true },
      });
    });
    return item?.kind ?? null;
  }

  /**
   * Approve up to 200 inbox items while reserving their delivery timestamps.
   * Email rows use the existing draft `sendAt`/`payload.sends_at` worker path;
   * cleanup and notice rows delegate to the canonical single-item approval.
   *
   * The reservation transaction also records one APPROVED audit event per newly
   * scheduled email. A retry sees the APPROVED state and returns an idempotent
   * `already_approved` result without creating a second event or schedule.
   */
  async bulkApproveAgentInboxItems(
    workspaceId: string,
    ucUid: string | null,
    itemIds: string[],
    note?: string | null,
    trustRecipients?: boolean,
    agentPrincipal = false,
    reviewerRole?: WorkspaceRole,
    factualCorrection?: boolean,
  ): Promise<BulkApproveAgentInboxResult> {
    const ids = [...new Set(itemIds.map((itemId) => itemId.trim()).filter(Boolean))];
    if (ids.length === 0 || ids.length > 200) {
      throw new BadRequestException('Bulk approval requires between 1 and 200 item ids.');
    }

    const now = new Date();
    const resultById = new Map<string, BulkApproveAgentInboxItemResult>();
    const immediateIds: string[] = [];
    const candidates: AgentInboxScheduleCandidate[] = [];

    await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const rows = await tx.agentInboxItem.findMany({
        where: { id: { in: ids }, workspaceId, ...this.agentInboxScopeWhere(scope) },
        include: { message: true },
      });
      const rowsById = new Map(rows.map((row) => [row.id, row]));
      const candidateRows = new Map<
        string,
        { row: (typeof rows)[number]; message: NonNullable<(typeof rows)[number]['message']> }
      >();
      const payloadOf = (raw: unknown): Record<string, unknown> =>
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? { ...(raw as Record<string, unknown>) }
          : {};
      const kitIdOf = (row: (typeof rows)[number]): string | null => {
        const payload = payloadOf(row.payload);
        const payloadKitId = payload.kit_id;
        if (typeof row.message?.kitId === 'string' && row.message.kitId.trim()) {
          return row.message.kitId.trim();
        }
        return typeof payloadKitId === 'string' && payloadKitId.trim() ? payloadKitId.trim() : null;
      };
      const kitIds = [
        ...new Set(rows.map(kitIdOf).filter((kitId): kitId is string => Boolean(kitId))),
      ];
      const kits = kitIds.length
        ? await tx.agentSendKit.findMany({ where: { workspaceId, kitId: { in: kitIds } } })
        : [];
      const kitsById = new Map(kits.map((kit) => [kit.kitId, kit]));
      const dayWindow = businessDayWindow(now);
      const sentTodayByKit = new Map<string, number>();
      for (const kitId of kitIds) {
        const count = await tx.emailMessage.count({
          where: {
            workspaceId,
            kitId,
            OR: [
              { sentAt: { gte: dayWindow.start, lt: dayWindow.end } },
              { sendAt: { gte: dayWindow.start, lt: dayWindow.end } },
            ],
          },
        });
        sentTodayByKit.set(kitId, count);
      }

      for (const id of ids) {
        const row = rowsById.get(id);
        if (!row) {
          resultById.set(id, { item_id: id, status: 'refused', reason: 'not_found' });
          continue;
        }
        if (row.state === AgentInboxState.APPROVED) {
          resultById.set(id, {
            item_id: id,
            status: 'already_approved',
            send_at: row.message?.sendAt?.toISOString?.() ?? null,
          });
          continue;
        }
        if (row.state === AgentInboxState.REJECTED) {
          resultById.set(id, { item_id: id, status: 'already_rejected', send_at: null });
          continue;
        }
        if (row.state === AgentInboxState.WITHDRAWN) {
          // The drafting application took it back; a person cannot send it.
          resultById.set(id, { item_id: id, status: 'refused', reason: 'withdrawn' });
          continue;
        }
        if (
          row.approvalTier === AgentInboxApprovalTier.OWNER_ADMIN &&
          reviewerRole !== undefined &&
          reviewerRole !== WorkspaceRole.OWNER &&
          reviewerRole !== WorkspaceRole.ADMIN
        ) {
          resultById.set(id, { item_id: id, status: 'refused', reason: 'owner_admin_required' });
          continue;
        }
        if (row.kind !== AgentInboxKind.EMAIL) {
          immediateIds.push(id);
          continue;
        }
        if (!row.message) {
          resultById.set(id, { item_id: id, status: 'refused', reason: 'message_missing' });
          continue;
        }

        if (this.suppressions) {
          const suppressed = await this.suppressions.findSuppressedInTx(tx, workspaceId, [
            ...(row.message.toAddresses?.length
              ? row.message.toAddresses
              : [row.message.toAddress ?? '']),
            ...(row.message.ccAddresses ?? []),
            ...(row.message.bccAddresses ?? []),
          ]);
          if (suppressed) {
            // EO-STATUS-GUARD-1 (S4): the suppression hold is a write on a
            // draft our read saw PENDING. A concurrent approve may have claimed
            // it in the meantime; a bare update would stamp the hold (summary /
            // payload / approvalReason) over an already-decided draft. Claim the
            // hold only while the item is STILL PENDING, and clear sendAt only
            // while the message is still pre-send (pending/failed, scheduled).
            const held = await tx.agentInboxItem.updateMany({
              where: { id, workspaceId, state: AgentInboxState.PENDING },
              data: this.suppressionInboxData(row.summary, row.payload),
            });
            if (held.count === 0) {
              // The claim lost: report the item's ACTUAL current state instead
              // of the stale "refused" our earlier read implied.
              const current = await tx.agentInboxItem.findFirst({
                where: { id, workspaceId, ...this.agentInboxScopeWhere(scope) },
                include: { message: true },
              });
              if (!current) {
                resultById.set(id, { item_id: id, status: 'refused', reason: 'not_found' });
              } else if (current.state === AgentInboxState.APPROVED) {
                resultById.set(id, {
                  item_id: id,
                  status: 'already_approved',
                  send_at: current.message?.sendAt?.toISOString?.() ?? null,
                });
              } else if (current.state === AgentInboxState.REJECTED) {
                resultById.set(id, { item_id: id, status: 'already_rejected', send_at: null });
              } else if (current.state === AgentInboxState.WITHDRAWN) {
                resultById.set(id, { item_id: id, status: 'refused', reason: 'withdrawn' });
              } else {
                resultById.set(id, {
                  item_id: id,
                  status: 'refused',
                  reason: RECIPIENT_SUPPRESSED,
                });
              }
              continue;
            }
            if (row.message.sendAt) {
              await tx.emailMessage.updateMany({
                where: {
                  id: row.message.id,
                  workspaceId,
                  status: { in: [EmailMessageStatus.PENDING_APPROVAL, EmailMessageStatus.FAILED] },
                  sendAt: { not: null },
                },
                data: { sendAt: null },
              });
            }
            resultById.set(id, {
              item_id: id,
              status: 'refused',
              reason: RECIPIENT_SUPPRESSED,
            });
            continue;
          }
        }

        if (this.stagedBodyWasTampered(row)) {
          await this.markBodyHashMismatch(tx, id, row.payload, row.message.id);
          resultById.set(id, {
            item_id: id,
            status: 'refused',
            reason: 'body_sha256_mismatch',
          });
          continue;
        }

        // A mailbox-less item resolves only by its own staged From, else it is
        // refused (never the workspace default, which may be a HUMAN mailbox).
        const mailbox = row.message.mailboxAccountId
          ? await tx.mailboxAccount.findFirst({
              where: { id: row.message.mailboxAccountId, workspaceId },
            })
          : await this.mailboxByStagedFrom(tx, workspaceId, row.message.fromAddress);
        // EO-VIS-1: the send mailbox must be one this caller may use (a staged
        // From can name a SHARED mailbox the approver was never granted).
        if (mailbox && scope.governed && !scope.ids.includes(mailbox.id)) {
          resultById.set(id, { item_id: id, status: 'refused', reason: 'mailbox_not_granted' });
          continue;
        }
        if (mailbox && !(await mayActThroughMailbox(tx, mailbox, ucUid))) {
          resultById.set(id, { item_id: id, status: 'refused', reason: 'mailbox_owner_required' });
          continue;
        }
        // AUD-EO-9: refuse a mailbox-less item BEFORE it is claimed APPROVED;
        // the recipient is never the sender (nor the pacing label).
        const sendFrom = normalizeAddress(row.message.fromAddress ?? mailbox?.emailAddress ?? '');
        if (!sendFrom) {
          resultById.set(id, { item_id: id, status: 'refused', reason: NO_MAILBOX_TO_SEND_FROM });
          continue;
        }

        const payload = payloadOf(row.payload);
        const kitId = kitIdOf(row);
        const kit = kitId ? (kitsById.get(kitId) ?? null) : null;
        const sentToday = kitId ? (sentTodayByKit.get(kitId) ?? 0) : 0;
        if (agentPrincipal) {
          const recipients = [
            ...(row.message.toAddresses?.length
              ? row.message.toAddresses
              : [row.message.toAddress ?? '']),
            ...(row.message.ccAddresses ?? []),
            ...(row.message.bccAddresses ?? []),
          ]
            .map((address) => normalizeAddress(address))
            .filter(Boolean);
          const domains = await verifiedInternalDomains(tx, workspaceId);
          const trusted = await tx.trustedCorrespondent.findMany({
            where: { workspaceId },
            select: { address: true, scope: true },
          });
          const external = recipients.filter((address) => {
            const domain = address.split('@')[1] ?? '';
            return (
              !domains.has(domain) &&
              !trusted.some((entry) =>
                entry.scope === TrustedCorrespondentScope.ADDRESS
                  ? entry.address === address
                  : entry.address === domain,
              )
            );
          });
          if (
            external.length > 0 &&
            !(await this.standingApprovals?.reserve(tx, workspaceId, row.message)) &&
            !kitId
          ) {
            resultById.set(id, { item_id: id, status: 'refused', reason: 'kit_missing' });
            continue;
          }
        }
        if (kitId) {
          const refusal = agentSendKitRefusalReason({
            message: {
              fromAddress: row.message.fromAddress,
              toAddress: row.message.toAddress,
              toAddresses: row.message.toAddresses ?? [],
              ccAddresses: row.message.ccAddresses ?? [],
              bccAddresses: row.message.bccAddresses ?? [],
              subject: row.message.subject,
              body: row.message.body,
              attachments: row.message.attachments,
            } satisfies AgentSendKitMessage,
            kit: kit as AgentSendKitRecord | null,
            sentToday,
            now,
          });
          if (refusal) {
            resultById.set(id, { item_id: id, status: 'refused', reason: refusal });
            continue;
          }
        }

        const notBeforeRaw = payload.not_before ?? payload.notBefore;
        const notBefore =
          notBeforeRaw !== undefined
            ? new Date(String(notBeforeRaw))
            : (row.message.sendAt ?? null);
        const paceRaw = payload.approval_seconds_between ?? payload.approvalSecondsBetween;
        const approvalSecondsBetween =
          typeof paceRaw === 'number' && Number.isFinite(paceRaw) ? paceRaw : null;
        const sender = sendFrom;
        const candidate: AgentInboxScheduleCandidate = {
          itemId: id,
          sender,
          kitId,
          approvalSecondsBetween,
          notBefore,
          expiresAt: kit?.expiresAt ?? null,
          capPerDay: kit?.capPerDay ?? null,
          sentToday,
        };
        candidates.push(candidate);
        candidateRows.set(id, { row, message: row.message });
      }

      const plan = planAgentInboxSchedule(candidates, now);
      for (const refused of plan.refused) {
        resultById.set(refused.itemId, {
          item_id: refused.itemId,
          status: 'refused',
          reason: refused.reason,
        });
      }
      for (const scheduled of plan.scheduled) {
        const source = candidateRows.get(scheduled.itemId);
        if (!source) continue;
        const feedback = approvalFeedback(
          source.row.bodySha256,
          source.message.body ?? '',
          factualCorrection,
        );
        const payload = payloadOf(source.row.payload);
        payload.sends_at = scheduled.sendAt.toISOString();
        payload.approval_seconds_between = scheduled.approvalSecondsBetween;
        payload.agent_principal = agentPrincipal;
        const claimed = await tx.agentInboxItem.updateMany({
          where: { id: scheduled.itemId, workspaceId, state: AgentInboxState.PENDING },
          data: { state: AgentInboxState.APPROVED },
        });
        if (claimed.count === 0) {
          const current = await tx.agentInboxItem.findFirst({
            where: { id: scheduled.itemId, workspaceId },
            include: { message: true },
          });
          if (!current) {
            resultById.set(scheduled.itemId, {
              item_id: scheduled.itemId,
              status: 'refused',
              reason: 'not_found',
            });
            continue;
          }
          resultById.set(
            scheduled.itemId,
            current.state === AgentInboxState.WITHDRAWN
              ? { item_id: scheduled.itemId, status: 'refused', reason: 'withdrawn' }
              : {
                  item_id: scheduled.itemId,
                  status:
                    current.state === AgentInboxState.REJECTED
                      ? 'already_rejected'
                      : 'already_approved',
                  send_at: current.message?.sendAt?.toISOString?.() ?? null,
                },
          );
          continue;
        }
        await tx.emailMessage.update({
          where: { id: source.message.id },
          data: { sendAt: scheduled.sendAt },
        });
        await tx.agentInboxItem.update({
          where: { id: scheduled.itemId },
          data: {
            state: AgentInboxState.APPROVED,
            reviewedByUcUid: ucUid,
            reviewedAt: now,
            reviewNote: note ?? null,
            ...feedback,
            payload: payload as Prisma.InputJsonValue,
          },
          include: { message: true },
        });
        await this.recordAction(tx, workspaceId, {
          kind: AgentActionKind.APPROVED,
          agentKey: source.row.draftedBy,
          messageId: source.message.id,
          actorUcUid: ucUid,
          detail: approvalAuditDetail(
            source.message.subject,
            source.row.bodySha256,
            feedback,
            note,
            scheduled.sendAt,
          ),
        });
        resultById.set(scheduled.itemId, {
          item_id: scheduled.itemId,
          status: 'scheduled',
          send_at: scheduled.sendAt.toISOString(),
        });
      }
    });

    for (const id of immediateIds) {
      try {
        const result = await this.approveAgentInboxItem(workspaceId, ucUid, id, {
          note: note ?? null,
          trustRecipients,
          agentPrincipal,
          reviewerRole,
          factualCorrection,
        });
        resultById.set(id, {
          item_id: id,
          status: result ? 'approved' : 'refused',
          ...(result ? {} : { reason: 'not_found' }),
          send_at: null,
        });
      } catch (error) {
        const response = (error as { response?: unknown }).response;
        // ERR-EO-4 (KIT-138-H1): a deliberate refusal (structured reason or an
        // HttpException message) passes through; an UNEXPECTED error's raw
        // message (which can echo internal hosts/env names) is logged
        // truncated and replaced with the fixed category.
        let reason: string;
        if (
          response &&
          typeof response === 'object' &&
          !Array.isArray(response) &&
          typeof (response as Record<string, unknown>).reason === 'string'
        ) {
          reason = (response as Record<string, unknown>).reason as string;
        } else if (error instanceof HttpException) {
          reason = error.message;
        } else {
          const raw = error instanceof Error ? error.message : String(error);
          this.logger.warn(`bulk approve item ${id} failed: ${raw.slice(0, 200)}`);
          reason = 'approval_failed';
        }
        resultById.set(id, { item_id: id, status: 'refused', reason });
      }
    }

    const items = ids.map(
      (id) =>
        resultById.get(id) ?? {
          item_id: id,
          status: 'refused' as const,
          reason: 'approval_failed',
        },
    );
    const scheduledItems = items.filter((item) => item.status === 'scheduled');
    const firstSend = scheduledItems.reduce<string | null>(
      (first, item) => (!first || (item.send_at ?? '') < first ? (item.send_at ?? null) : first),
      null,
    );
    const lastSend = scheduledItems.reduce<string | null>(
      (last, item) => (!last || (item.send_at ?? '') > last ? (item.send_at ?? null) : last),
      null,
    );
    const countPerSender: Record<string, number> = {};
    for (const candidate of candidates) {
      const result = resultById.get(candidate.itemId);
      if (result?.status !== 'scheduled') continue;
      const sender = candidate.sender;
      countPerSender[sender] = (countPerSender[sender] ?? 0) + 1;
    }
    return {
      items,
      schedule: {
        first_send: firstSend,
        last_send: lastSend,
        count: scheduledItems.length,
        count_per_sender: countPerSender,
      },
      approved_count: items.filter(
        (item) => item.status === 'scheduled' || item.status === 'approved',
      ).length,
      refused_count: items.filter((item) => item.status === 'refused').length,
    };
  }

  /**
   * Approve a pending agent-inbox draft: PENDING → APPROVED, hand the staged
   * draft to the send lane, advance the message to queued/sent/failed. Returns
   * the updated message view. Idempotent-ish: approving a non-pending item is a
   * no-op that returns the current message view.
   *
   * Wave 7 learning: approving an EMAIL item teaches the trusted-correspondent
   * table. Every external recipient of the approved send is upserted (source
   * APPROVAL, approvalCount++), so the next in-thread reply to them can flow
   * autonomously ("approve once to trust this correspondent"). Pass
   * `trustRecipients: false` to approve without learning; rejection never learns.
   * Optional inputs travel in one options object. `agentPrincipal` defaults to
   * false and `confirmUnknownOutcome` defaults to false when omitted.
   */
  async approveAgentInboxItem(
    workspaceId: string,
    ucUid: string | null,
    itemId: string,
    options: ApproveAgentInboxItemOptions = {},
  ): Promise<{ inbox: AgentInboxView; message: MessageComposeView | null } | null> {
    const {
      note,
      trustRecipients,
      agentPrincipal = false,
      reviewerRole,
      factualCorrection,
      approvedBody,
      sendAt,
      confirmUnknownOutcome = false,
      calendarIncoming,
    } = options;
    if (agentPrincipal === true && approvedBody !== undefined) {
      throw new ForbiddenException('only a human approver can edit the body');
    }
    if (sendAt && (!Number.isFinite(sendAt.getTime()) || sendAt.getTime() <= Date.now())) {
      throw new BadRequestException('send_at must be in the future.');
    }
    // PHASE 1 — validate + authorize (a short tx). A CLEANUP item executes wholly
    // in-tx as before; an EMAIL item resolves its mailbox + returns the send plan,
    // deferring the external send to phase 2 so a slow provider can't time out the
    // tx and roll back the approval for mail that already left (the §3 send bug).
    const prep = await this.prisma.withWorkspace(
      workspaceId,
      ucUid,
      async (tx): Promise<ApprovePrep> => {
        // EO-STATE-1: the approve path is the OTHER door to the transport (a
        // queued draft handed to the engine on approval). A locked workspace
        // refuses here too, before the item is claimed or any row is written,
        // with the same 403 problem shape as compose. Rejecting a draft is a
        // separate method and stays available so an operator can still clean up.
        // The optional chain only covers legacy test doubles whose fake tx has
        // no workspace model; the real Prisma tx always carries one.
        const lock = await tx.workspace?.findUnique({
          where: { id: workspaceId },
          select: { status: true },
        });
        if (lock?.status && lock.status !== 'active') {
          this.logger.log(
            `approve_agent_inbox_item blocked: workspace ${workspaceId} is ${lock.status} (locked)`,
          );
          throw new ForbiddenException(
            workspaceInactiveProblem(
              workspaceId,
              lock.status,
              'This workspace is locked; queued drafts cannot be approved or sent from it.',
            ),
          );
        }
        const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
        // Tenant fence: scope by workspaceId so a foreign item id resolves to null
        // (→ 404) and can NEVER be acted on across tenants. RLS is inert under the
        // owner role today, so this explicit predicate is the real guard.
        const item = await tx.agentInboxItem.findFirst({
          where: { id: itemId, workspaceId, ...this.agentInboxScopeWhere(scope) },
          include: { message: true },
        });
        if (!item) return { kind: 'null' };
        if (
          sendAt &&
          (item.state !== AgentInboxState.PENDING ||
            item.kind !== AgentInboxKind.EMAIL ||
            !item.message)
        ) {
          throw new BadRequestException('Only a pending email can be approved for a future send.');
        }
        if (item.message?.status === EmailMessageStatus.UNKNOWN_OUTCOME && !confirmUnknownOutcome) {
          throw new BadRequestException(
            'This message may have been sent. Check Sent before retrying, then explicitly confirm the retry.',
          );
        }
        const scheduledApproval = Boolean(
          item.state === AgentInboxState.APPROVED &&
          item.kind === AgentInboxKind.EMAIL &&
          (item.message?.status === EmailMessageStatus.PENDING_APPROVAL ||
            (item.message?.status === EmailMessageStatus.FAILED &&
              item.message.sendAttempts < 3)) &&
          item.message?.sendAt &&
          item.message.sendAt.getTime() <= Date.now() &&
          this.readSendAt(item.payload) !== null,
        );
        if (
          item.state !== AgentInboxState.PENDING &&
          !scheduledApproval &&
          !(confirmUnknownOutcome && item.message?.status === EmailMessageStatus.UNKNOWN_OUTCOME)
        ) {
          return {
            kind: 'result',
            value: {
              inbox: this.inboxView(item, item.message),
              message:
                item.kind === AgentInboxKind.EMAIL && item.message
                  ? this.composeView(item.message)
                  : null,
            },
          };
        }

        // The REST and MCP fronts pass the fresh workspace role. Keep the
        // omitted-role behavior for internal callers that predate this gate;
        // public callers never rely on that compatibility path.
        if (
          item.approvalTier === AgentInboxApprovalTier.OWNER_ADMIN &&
          reviewerRole !== undefined &&
          reviewerRole !== WorkspaceRole.OWNER &&
          reviewerRole !== WorkspaceRole.ADMIN
        ) {
          throw new ForbiddenException(
            'This draft requires a workspace OWNER or ADMIN to approve.',
          );
        }

        if (item.kind === AgentInboxKind.NOTICE) {
          const calendarPayload = getCalendarDraftPayload(item.payload);
          if (calendarPayload) {
            // EO-TWICE-F7: the human-session and configuration refusals run INSIDE
            // the tx so they roll the claim back (a refusal keeps the draft
            // PENDING). Then claim before leaving the transaction, exactly like
            // the mail branch below: only the winner of the conditional
            // PENDING → APPROVED flip applies the calendar change, so two
            // concurrent approvals can never both apply it.
            if (agentPrincipal) {
              throw new ForbiddenException(
                'Only a fresh verified human session may approve a calendar notice.',
              );
            }
            if (!this.calendar) {
              throw new ServiceUnavailableException(
                'Calendar approval is not configured; the calendar draft remains pending.',
              );
            }
            const claimed = await tx.agentInboxItem.updateMany({
              where: { id: itemId, workspaceId, state: AgentInboxState.PENDING },
              data: { state: AgentInboxState.APPROVED },
            });
            if (claimed.count === 0) {
              const current = await tx.agentInboxItem.findFirst({
                where: { id: itemId, workspaceId, ...this.agentInboxScopeWhere(scope) },
                include: { message: true },
              });
              return current
                ? {
                    kind: 'result',
                    value: {
                      inbox: this.inboxView(current, current.message),
                      message: current.message ? this.composeView(current.message) : null,
                    },
                  }
                : { kind: 'null' };
            }
            return {
              kind: 'calendar',
              itemId,
              payload: calendarPayload,
              draftedBy: item.draftedBy,
            };
          }
          // EO-STATUS-GUARD-1 (S2): claim PENDING → APPROVED conditionally, the
          // same way the calendar branch above claims. Two concurrent approvals
          // of the same non-calendar NOTICE race here; only the winner records
          // the APPROVED audit (a bare flip would double it).
          const claimed = await tx.agentInboxItem.updateMany({
            where: { id: itemId, workspaceId, state: AgentInboxState.PENDING },
            data: {
              state: AgentInboxState.APPROVED,
              reviewedByUcUid: ucUid,
              reviewedAt: new Date(),
              reviewNote: note ?? null,
            },
          });
          if (claimed.count === 0) {
            const current = await tx.agentInboxItem.findFirst({
              where: { id: itemId, workspaceId, ...this.agentInboxScopeWhere(scope) },
              include: { message: true },
            });
            return current
              ? {
                  kind: 'result',
                  value: {
                    inbox: this.inboxView(current, current.message),
                    message: current.message ? this.composeView(current.message) : null,
                  },
                }
              : { kind: 'null' };
          }
          const updated = await tx.agentInboxItem.findFirst({
            where: { id: itemId, workspaceId },
            include: { message: true },
          });
          if (!updated) return { kind: 'null' };
          await this.recordAction(tx, workspaceId, {
            kind: AgentActionKind.APPROVED,
            agentKey: item.draftedBy,
            messageId: null,
            actorUcUid: ucUid,
            detail: item.summary,
          });
          return { kind: 'result', value: { inbox: this.inboxView(updated, null), message: null } };
        }

        if (this.suppressions && item.kind === AgentInboxKind.EMAIL && item.message) {
          const suppressed = await this.suppressions.findSuppressedInTx(tx, workspaceId, [
            ...(item.message.toAddresses?.length
              ? item.message.toAddresses
              : [item.message.toAddress ?? '']),
            ...(item.message.ccAddresses ?? []),
            ...(item.message.bccAddresses ?? []),
          ]);
          if (suppressed) {
            if (item.message.sendAt) {
              await tx.emailMessage.update({
                where: { id: item.message.id },
                data: { sendAt: null },
              });
            }
            const updated = await tx.agentInboxItem.update({
              where: { id: itemId },
              data: {
                ...this.suppressionInboxData(item.summary, item.payload),
                ...(item.state === AgentInboxState.APPROVED
                  ? {
                      state: AgentInboxState.PENDING,
                      reviewedByUcUid: null,
                      reviewedAt: null,
                      reviewNote: null,
                    }
                  : {}),
              },
              include: { message: true },
            });
            return { kind: 'suppressed', inbox: this.inboxView(updated, item.message) };
          }
        }

        if (item.message && this.stagedBodyWasTampered(item)) {
          await this.markBodyHashMismatch(tx, itemId, item.payload, item.message.id);
          return { kind: 'body-mismatch' };
        }

        if (sendAt) {
          const claimed = await tx.agentInboxItem.updateMany({
            where: { id: itemId, workspaceId, state: AgentInboxState.PENDING },
            data: { state: AgentInboxState.APPROVED },
          });
          if (claimed.count === 0) {
            const current = await tx.agentInboxItem.findFirst({
              where: { id: itemId, workspaceId, ...this.agentInboxScopeWhere(scope) },
              include: { message: true },
            });
            return current
              ? {
                  kind: 'result',
                  value: {
                    inbox: this.inboxView(current, current.message),
                    message: current.message ? this.composeView(current.message) : null,
                  },
                }
              : { kind: 'null' };
          }
          const message = item.message!;
          const sentBody = approvedBody ?? message.body ?? '';
          const feedback = approvalFeedback(
            item.bodySha256,
            sentBody,
            factualCorrection,
            approvedBody === undefined ? null : message.body,
          );
          await tx.emailMessage.update({
            where: { id: message.id },
            data: {
              sendAt,
              ...(approvedBody !== undefined
                ? { body: approvedBody, preview: this.snippet(approvedBody) }
                : {}),
            },
          });
          const payload =
            item.payload && typeof item.payload === 'object' && !Array.isArray(item.payload)
              ? { ...(item.payload as Record<string, unknown>) }
              : {};
          payload.sends_at = sendAt.toISOString();
          const updated = await tx.agentInboxItem.update({
            where: { id: itemId },
            data: {
              reviewedByUcUid: ucUid,
              reviewedAt: new Date(),
              reviewNote: note ?? null,
              ...feedback,
              ...(approvedBody !== undefined
                ? { bodySha256: plainTextBodySha256(approvedBody) }
                : {}),
              payload: payload as Prisma.InputJsonValue,
            },
            include: { message: true },
          });
          await this.recordAction(tx, workspaceId, {
            kind: AgentActionKind.APPROVED,
            agentKey: item.draftedBy,
            messageId: message.id,
            actorUcUid: ucUid,
            detail: approvalAuditDetail(message.subject, item.bodySha256, feedback, note, sendAt),
          });
          return {
            kind: 'result',
            value: {
              inbox: this.inboxView(updated, updated.message),
              message: this.composeView(updated.message!),
            },
          };
        }

        if (item.message?.sendAt && item.message.sendAt.getTime() > Date.now()) {
          return {
            kind: 'result',
            value: {
              inbox: this.inboxView(item, item.message),
              message: item.message ? this.composeView(item.message) : null,
            },
          };
        }

        if (
          agentPrincipal &&
          item.kind === AgentInboxKind.EMAIL &&
          item.message &&
          item.draftedBy
        ) {
          const recipients = [
            ...(item.message.toAddresses?.length
              ? item.message.toAddresses
              : [item.message.toAddress ?? '']),
            ...(item.message.ccAddresses ?? []),
            ...(item.message.bccAddresses ?? []),
          ]
            .map((r) => normalizeAddress(r))
            .filter(Boolean);
          const domains = await verifiedInternalDomains(tx, workspaceId);
          const trusted = await tx.trustedCorrespondent.findMany({
            where: { workspaceId },
            select: { address: true, scope: true },
          });
          const external = recipients.filter((r) => {
            const domain = r.split('@')[1] ?? '';
            return (
              !domains.has(domain) &&
              !trusted.some((t) =>
                t.scope === TrustedCorrespondentScope.ADDRESS
                  ? t.address === r
                  : t.address === domain,
              )
            );
          });
          if (
            external.length &&
            !(await this.standingApprovals?.reserve(tx, workspaceId, item.message))
          ) {
            const now = new Date();
            const kit = item.message.kitId
              ? await tx.agentSendKit.findFirst({
                  where: { kitId: item.message.kitId, workspaceId },
                })
              : null;
            const dayWindow = businessDayWindow(now);
            const sentToday = kit
              ? await tx.emailMessage.count({
                  where: {
                    workspaceId,
                    kitId: item.message.kitId,
                    sentAt: { gte: dayWindow.start, lt: dayWindow.end },
                  },
                })
              : 0;
            const reason = agentSendKitRefusalReason({
              message: {
                fromAddress: item.message.fromAddress,
                toAddress: item.message.toAddress,
                toAddresses: item.message.toAddresses ?? [],
                ccAddresses: item.message.ccAddresses ?? [],
                bccAddresses: item.message.bccAddresses ?? [],
                subject: item.message.subject,
                body: item.message.body,
                attachments: item.message.attachments,
              },
              kit: kit as AgentSendKitRecord | null,
              sentToday,
              now,
            });
            if (reason) {
              throw new ForbiddenException({
                reason,
                message: AGENT_SEND_KIT_REASON_MESSAGES[reason],
              });
            }
          }
        }

        if (item.kind === AgentInboxKind.CLEANUP) {
          const payload = this.cleanupPayload(item.payload);
          const nativeIds = this.nativeCleanupThreadIds(payload);
          if (nativeIds) {
            if (String(payload.action ?? '').toUpperCase() === 'UNSUBSCRIBE') {
              const targets = this.nativeUnsubscribeTargets(payload);
              if (targets.length === 0) return { kind: 'null' };
              // EO-STATUS-GUARD-1C (P3-2): CLAIM PENDING → APPROVED before
              // leaving the tx, the same shape the native bulk-triage branch
              // below claims (reviewer P2-1). The one-click POSTs / mailto
              // sends are external calls that run AFTER the tx; without this
              // claim two concurrent approvals both ran them (double opt-out
              // POSTs, double audit) and the bare final update clobbered the
              // winner's attribution. A racing reject loses (its PENDING →
              // REJECTED claim matches 0 rows and it 409s); a racing approve
              // loses the claim and never reaches the POSTs.
              const claimed = await tx.agentInboxItem.updateMany({
                where: { id: itemId, workspaceId, state: AgentInboxState.PENDING },
                data: { state: AgentInboxState.APPROVED },
              });
              if (claimed.count === 0) {
                const current = await tx.agentInboxItem.findFirst({
                  where: { id: itemId, workspaceId, ...this.agentInboxScopeWhere(scope) },
                  include: { message: true },
                });
                return current
                  ? {
                      kind: 'result',
                      value: {
                        inbox: this.inboxView(current, current.message),
                        message: current.message ? this.composeView(current.message) : null,
                      },
                    }
                  : { kind: 'null' };
              }
              return {
                kind: 'native-unsubscribe',
                itemId,
                targets,
                payload,
                draftedBy: item.draftedBy,
              };
            }
            // Native bulk-triage: CLAIM PENDING → APPROVED before leaving the tx
            // (claim-then-act, as S5) — the destructive JMAP moves are external
            // calls and run AFTER the tx, but only the winner of the claim runs
            // them. A racing reject that lands while the moves are in flight
            // loses: its PENDING → REJECTED claim matches 0 rows and it 409s
            // instead of stamping REJECTED over an approval whose threads are
            // already moved (reviewer P2-1: the old order ran the moves
            // unclaimed, so a REJECT could win on paper after the move with the
            // executed cleanup unaudited). A racing approve loses the claim and
            // never runs a second move.
            const claimed = await tx.agentInboxItem.updateMany({
              where: { id: itemId, workspaceId, state: AgentInboxState.PENDING },
              data: { state: AgentInboxState.APPROVED },
            });
            if (claimed.count === 0) {
              const current = await tx.agentInboxItem.findFirst({
                where: { id: itemId, workspaceId, ...this.agentInboxScopeWhere(scope) },
                include: { message: true },
              });
              return current
                ? {
                    kind: 'result',
                    value: {
                      inbox: this.inboxView(current, current.message),
                      message: current.message ? this.composeView(current.message) : null,
                    },
                  }
                : { kind: 'null' };
            }
            const disposition =
              payload.action === MessageDisposition.TRASH
                ? MessageDisposition.TRASH
                : MessageDisposition.ARCHIVE;
            return {
              kind: 'native-cleanup',
              itemId,
              disposition,
              threadIds: nativeIds,
              draftedBy: item.draftedBy,
            };
          }
          const owner = await this.resolveUserByUcUid(tx, ucUid);
          if (!owner) return { kind: 'null' };
          const batchId = payload.batch_id;
          if (!batchId || typeof batchId !== 'string') return { kind: 'null' };

          const executed = await this.connectedAccounts.approveCleanupBatch(
            workspaceId,
            owner,
            batchId,
          );
          if (!executed) return { kind: 'null' };
          // Truthful UI: only a batch that actually ran flips the item to APPROVED.
          // A failed/disabled/rejected batch must NOT report success — throw with the
          // reason so the approval surface shows the real outcome and the item stays
          // PENDING for a retry or reject (confirm-on-success-only).
          if (!executed.ok || (executed.status !== 'completed' && executed.status !== 'undone')) {
            throw new BadRequestException(
              executed.reason ?? 'The cleanup batch could not be executed: nothing was changed.',
            );
          }

          // EO-STATUS-GUARD-1 (S3): flip only a STILL-PENDING item. The batch
          // has its own claim (EO-TWICE-F2), but a racing approve of the SAME
          // item can still receive the winner's completed batch result; a bare
          // flip would clobber the winner's review attribution. The loser is an
          // idempotent no-op (current view) and records no audit.
          const flipped = await tx.agentInboxItem.updateMany({
            where: { id: itemId, workspaceId, state: AgentInboxState.PENDING },
            data: {
              state: AgentInboxState.APPROVED,
              reviewedByUcUid: ucUid,
              reviewedAt: new Date(),
              reviewNote: note ?? null,
            },
          });
          if (flipped.count === 0) {
            const current = await tx.agentInboxItem.findFirst({
              where: { id: itemId, workspaceId, ...this.agentInboxScopeWhere(scope) },
              include: { message: true },
            });
            return current
              ? {
                  kind: 'result',
                  value: {
                    inbox: this.inboxView(current, current.message),
                    message: current.message ? this.composeView(current.message) : null,
                  },
                }
              : { kind: 'null' };
          }
          const updated = await tx.agentInboxItem.findFirst({
            where: { id: itemId, workspaceId },
            include: { message: true },
          });
          if (!updated) return { kind: 'null' };
          this.logger.log(
            `agent-inbox cleanup item ${itemId} APPROVED by ${ucUid ?? '(unknown)'} — cleanup batch ${batchId} executed`,
          );
          return { kind: 'result', value: { inbox: this.inboxView(updated, null), message: null } };
        }

        if (!item.message) return { kind: 'null' };

        // A mailbox-less draft resolves only by its own staged From, else it is
        // refused below (never the workspace default, which may be a HUMAN mailbox).
        const mailbox = item.message.mailboxAccountId
          ? await tx.mailboxAccount.findFirst({
              where: { id: item.message.mailboxAccountId, workspaceId },
            })
          : await this.mailboxByStagedFrom(tx, workspaceId, item.message.fromAddress);

        // EO-VIS-1: only through a mailbox this caller may use.
        if (mailbox && scope.governed && !scope.ids.includes(mailbox.id)) {
          throw new ForbiddenException('You have not been granted that mailbox.');
        }
        // Per-user fence: an approved send goes out THROUGH the mailbox owner's
        // identity (for an external box, their KC-broker token). Only the owner may
        // approve a send from a HUMAN mailbox — an approver can't push mail out of a
        // co-member's personal Gmail/M365. SHARED/AGENT boxes stay approvable by any
        // reviewer (the workspace-resource model).
        if (mailbox && !(await this.mayActThroughMailbox(mailbox, ucUid))) {
          throw new ForbiddenException(
            'Only the owner of that mailbox can approve a send from it.',
          );
        }

        // AUD-EO-9: never fall back to the recipient as From. A draft staged
        // with no mailbox and no From cannot be sent until one is connected.
        const sendFromAddress = item.message.fromAddress ?? mailbox?.emailAddress ?? null;
        if (!sendFromAddress) {
          throw new BadRequestException(NO_MAILBOX_TO_SEND_FROM);
        }
        let kitHeaders: { name: string; value: string }[] = [];
        if (item.message.kitId && this.suppressions) {
          kitHeaders = await this.suppressions.prepareKitHeaders(
            tx,
            workspaceId,
            item.message.toAddress!,
            item.message.kitId,
            item.message.id,
            sendFromAddress,
          );
        }
        const runtimeHeaders =
          item.message.externalSource === AGENT_REPLY_RUNTIME_SOURCE
            ? [{ name: AGENT_AUTOREPLY_HEADER, value: '1' }]
            : [];
        // A body supplied by a human approval front door is used only for this
        // send. The staged message remains the immutable draft baseline; the
        // approval row stores the exact sent hash and edit decision.
        const sentBody = scheduledApproval
          ? (item.message.body ?? '')
          : (approvedBody ?? item.message.body ?? '');

        // EO-ABUSE-1b: same workspace cap as compose; refused before the claim so
        // the item stays PENDING and nothing is sent.
        await assertWorkspaceSendCap(
          tx,
          workspaceId,
          countRecipients(item.message),
          item.message.id,
        );

        // Claim before leaving the transaction: only the winner may call the
        // external send lane. Scheduled rows are already APPROVED, so their
        // message status is the conditional claim instead of the inbox state.
        const unknownRetry =
          confirmUnknownOutcome && item.message.status === EmailMessageStatus.UNKNOWN_OUTCOME;
        const claimed =
          scheduledApproval || unknownRetry
            ? await tx.emailMessage.updateMany({
                where: {
                  id: item.message.id,
                  workspaceId,
                  status: unknownRetry ? EmailMessageStatus.UNKNOWN_OUTCOME : item.message.status,
                },
                data: { status: EmailMessageStatus.QUEUED, sendAttempts: { increment: 1 } },
              })
            : await tx.agentInboxItem.updateMany({
                where: { id: itemId, workspaceId, state: AgentInboxState.PENDING },
                data: { state: AgentInboxState.APPROVED },
              });
        if (claimed.count === 0) {
          const current = await tx.agentInboxItem.findFirst({
            where: { id: itemId, workspaceId, ...this.agentInboxScopeWhere(scope) },
            include: { message: true },
          });
          return current
            ? {
                kind: 'result',
                value: {
                  inbox: this.inboxView(current, current.message),
                  message: current.message ? this.composeView(current.message) : null,
                },
              }
            : { kind: 'null' };
        }
        if (unknownRetry) {
          await tx.agentInboxItem.update({
            where: { id: itemId },
            data: { state: AgentInboxState.APPROVED },
          });
        }
        if (!scheduledApproval && !unknownRetry) {
          await tx.emailMessage.update({
            where: { id: item.message.id },
            data: { status: EmailMessageStatus.QUEUED, sendAttempts: { increment: 1 } },
          });
        }
        const outboundMessageId =
          item.message.outboundMessageId ??
          `<${randomUUID()}@${sendFromAddress.split('@')[1] ?? 'example.com'}>`;
        if (!item.message.outboundMessageId) {
          await tx.emailMessage.update({
            where: { id: item.message.id },
            data: { outboundMessageId },
          });
        }

        return {
          kind: 'send',
          itemId,
          messageId: item.message.id,
          draftedBy: item.draftedBy,
          subject: item.message.subject ?? null,
          kitId: item.message.kitId ?? null,
          mailbox: mailbox ?? null,
          scheduledApproval,
          scheduledSend: Boolean(item.message.sendAt && this.readSendAt(item.payload)),
          payload:
            item.payload && typeof item.payload === 'object' && !Array.isArray(item.payload)
              ? (item.payload as Record<string, unknown>)
              : {},
          bodySha256: item.bodySha256 ?? null,
          feedback: approvalFeedback(
            item.bodySha256,
            sentBody,
            scheduledApproval ? item.factualCorrection : factualCorrection,
            approvedBody === undefined ? null : item.message.body,
          ),
          req: {
            fromAddress: sendFromAddress,
            fromName: mailbox?.displayName ?? null,
            toAddress: item.message.toAddress!,
            // Rebuild the FULL payload the approver reviewed — cc/bcc/multi-recipient/
            // html/attachments were persisted at stage time (the approval-fidelity fix);
            // sending without them would deliver less than was approved.
            toAddresses: item.message.toAddresses?.length ? item.message.toAddresses : undefined,
            cc: item.message.ccAddresses?.length ? item.message.ccAddresses : undefined,
            bcc: item.message.bccAddresses?.length ? item.message.bccAddresses : undefined,
            subject: item.message.subject ?? '',
            body: sentBody,
            bodyHtml: item.message.bodyHtml ?? null,
            attachments: this.parseStoredAttachments(item.message.attachments),
            inReplyToThreadId: item.message.inReplyToThreadId ?? null,
            transactional: mailbox?.postmarkLane ?? true,
            // Wave 7 loop protection and RFC 8058 kit headers are both added
            // here, after the exact staged body has been reconstructed.
            headers: [
              ...runtimeHeaders,
              ...kitHeaders,
              { name: 'Message-ID', value: outboundMessageId },
            ],
          },
        };
      },
    );

    if (prep.kind === 'null') return null;
    if (prep.kind === 'suppressed') {
      throw new ForbiddenException({
        reason: RECIPIENT_SUPPRESSED,
        message: RECIPIENT_SUPPRESSED_MESSAGE,
      });
    }
    if (prep.kind === 'body-mismatch') {
      throw new ForbiddenException({
        reason: 'body_sha256_mismatch',
        message:
          'The staged message body no longer matches the hash recorded when it was staged. The send was refused.',
      });
    }
    if (prep.kind === 'result') return prep.value;

    if (prep.kind === 'native-cleanup') {
      // The PENDING → APPROVED claim was already WON inside the authorize tx
      // (claim-then-act, as S5): a reject that lands while the moves run loses
      // to it, and a lost claim never reaches the moves at all. Execute the bulk
      // move in James (best-effort per thread) + tag the overlay, all OUTSIDE
      // the tx; a HARD failure releases the claim back to PENDING so the item
      // stays actionable (moves are idempotent — a retry re-runs them clean),
      // exactly as the calendar branch releases its claim.
      const moved = await this.runNativeCleanup(
        workspaceId,
        ucUid,
        prep.disposition,
        prep.threadIds,
      ).catch(async (error: unknown) => {
        try {
          await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
            tx.agentInboxItem.updateMany({
              where: {
                id: prep.itemId,
                workspaceId,
                state: AgentInboxState.APPROVED,
                reviewedAt: null,
              },
              data: { state: AgentInboxState.PENDING },
            }),
          );
        } catch (revertError) {
          this.logger.warn(
            `native cleanup claim release failed for ${prep.itemId}: ${(revertError as Error).message}`,
          );
        }
        throw error;
      });
      return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
        // Stamp the review attribution and audit. The claim is ours (won above),
        // so this is the same unconditional final write the calendar branch makes.
        const updated = await tx.agentInboxItem.update({
          where: { id: prep.itemId },
          data: {
            state: AgentInboxState.APPROVED,
            reviewedByUcUid: ucUid,
            reviewedAt: new Date(),
            reviewNote: note ?? null,
          },
        });
        await this.recordAction(tx, workspaceId, {
          kind: AgentActionKind.APPROVED,
          agentKey: prep.draftedBy,
          messageId: null,
          actorUcUid: ucUid,
          detail: `native cleanup ${prep.disposition}: ${moved}/${prep.threadIds.length} thread(s) moved in James`,
        });
        this.logger.log(
          `agent-inbox native cleanup item ${prep.itemId} APPROVED by ${ucUid ?? '(unknown)'} — ${moved}/${prep.threadIds.length} threads moved in James`,
        );
        return { inbox: this.inboxView(updated, null), message: null };
      });
    }

    if (prep.kind === 'native-unsubscribe') {
      // One-click POSTs and mailto sends are external calls, so execute them
      // outside the authorize transaction. Each target gets its own result.
      // The PENDING → APPROVED claim was already WON inside the authorize tx
      // (EO-STATUS-GUARD-1C P3-2), so a concurrent reviewer never reaches this
      // lane; a HARD failure releases the claim back to PENDING exactly as the
      // native cleanup and calendar branches release theirs, keeping the item
      // actionable (re-POSTs on retry are the same opt-out the approver chose).
      const result = await this.runNativeUnsubscribe(prep.targets).catch(async (error: unknown) => {
        try {
          await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
            tx.agentInboxItem.updateMany({
              where: {
                id: prep.itemId,
                workspaceId,
                state: AgentInboxState.APPROVED,
                reviewedAt: null,
              },
              data: { state: AgentInboxState.PENDING },
            }),
          );
        } catch (revertError) {
          this.logger.warn(
            `native unsubscribe claim release failed for ${prep.itemId}: ${(revertError as Error).message}`,
          );
        }
        throw error;
      });
      return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
        const updated = await tx.agentInboxItem.update({
          where: { id: prep.itemId },
          data: {
            state: AgentInboxState.APPROVED,
            reviewedByUcUid: ucUid,
            reviewedAt: new Date(),
            reviewNote: note ?? null,
            payload: {
              ...prep.payload,
              result,
            } as unknown as Prisma.InputJsonValue,
          },
        });
        await this.recordAction(tx, workspaceId, {
          kind: AgentActionKind.APPROVED,
          agentKey: prep.draftedBy,
          messageId: null,
          actorUcUid: ucUid,
          detail: `native unsubscribe: ${result.completed}/${result.total_attempted} thread(s) succeeded; ${result.failed} failed`,
        });
        this.logger.log(
          `agent-inbox native unsubscribe item ${prep.itemId} APPROVED by ${ucUid ?? '(unknown)'} — ${result.completed}/${result.total_attempted} threads succeeded`,
        );
        return { inbox: this.inboxView(updated, null), message: null };
      });
    }

    if (prep.kind === 'calendar') {
      // EO-TWICE-F7: the PENDING → APPROVED claim was already WON inside the
      // authorize tx (human-session + configuration refusals run there too,
      // before the claim, so they roll it back). Only this caller can therefore
      // apply the change; a concurrent approver lost the claim and returned
      // the current row instead. A failed application releases the claim again
      // so the notice returns to PENDING for a retry (the pre-fix posture).
      const result = await this.applyCalendarApproval(
        workspaceId,
        ucUid,
        prep.payload,
        calendarIncoming,
      ).catch(async (error: unknown) => {
        try {
          await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
            tx.agentInboxItem.updateMany({
              where: {
                id: prep.itemId,
                workspaceId,
                state: AgentInboxState.APPROVED,
                reviewedAt: null,
              },
              data: { state: AgentInboxState.PENDING },
            }),
          );
        } catch (revertError) {
          this.logger.warn(
            `calendar approval claim release failed for ${prep.itemId}: ${(revertError as Error).message}`,
          );
        }
        throw error;
      });
      return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
        const updated = await tx.agentInboxItem.update({
          where: { id: prep.itemId },
          data: {
            state: AgentInboxState.APPROVED,
            reviewedByUcUid: ucUid,
            reviewedAt: new Date(),
            reviewNote: note ?? null,
            payload: { ...prep.payload, result } as unknown as Prisma.InputJsonValue,
          },
        });
        await this.recordAction(tx, workspaceId, {
          kind: AgentActionKind.APPROVED,
          agentKey: prep.draftedBy,
          messageId: null,
          actorUcUid: ucUid,
          detail: `calendar ${prep.payload.operation}`,
        });
        return { inbox: this.inboxView(updated, null), message: null };
      });
    }

    // EO-STATE r2-1: lock-vs-send-in-flight re-check AT the transport door (KIT
    // ruling), same as compose. The claim is already committed; if the workspace
    // was locked in the meantime the draft must NOT leave: park the message
    // FAILED with the stable workspace_inactive reason, release the claim back
    // to PENDING (the same state a refused approval leaves — a locked workspace
    // then refuses at the door of every later attempt, and the deferred-send
    // scheduler parks the draft with exhausted attempts), and throw the shared
    // 403 problem. Its own short FOR SHARE read, never a tx across the provider.
    const handoffStatus = await this.workspaceStatusForShare(workspaceId);
    if (handoffStatus && handoffStatus !== 'active') {
      await this.prisma
        .withWorkspace(workspaceId, ucUid, async (tx) => {
          await tx.emailMessage.update({
            where: { id: prep.messageId },
            data: {
              status: EmailMessageStatus.FAILED,
              sendFailureReason: WORKSPACE_INACTIVE_SEND_REASON,
            },
          });
          await tx.agentInboxItem.update({
            where: { id: prep.itemId },
            data: { state: AgentInboxState.PENDING },
          });
        })
        .catch((err: unknown) =>
          this.logger.warn(
            `approve lock re-check could not park item ${prep.itemId}: ${(err as Error).message}`,
          ),
        );
      this.assertWorkspaceActiveForHandoff(workspaceId, handoffStatus);
    }

    // PHASE 2 — hand the approved draft to the mail engine / provider, OUTSIDE the
    // tx (degrade-clean: a failed send returns accepted:false, never throws).
    if (prep.mailbox?.provider === 'external_imap' && !agentPrincipal && ucUid)
      prep.req.sendAuthorization = 'approval';
    let result: EngineSendResult;
    try {
      result = await this.callEngine(prep.mailbox, prep.req);
    } catch (error) {
      // ERR-EO-2: the approver-facing reason is a fixed category; the raw upstream
      // engine message (which can echo internal detail) goes to the log, truncated.
      const raw = error instanceof Error ? error.message : String(error);
      this.logger.warn(`approval send engine threw: ${raw.slice(0, 200)}`);
      // EO-SEND-CREDS-NOTSENT-1: a credential-check outage throws BEFORE the
      // provider/engine hand-off, so the mail provably never left. The claim is
      // released back to PENDING (retryable) with the fixed code, never the
      // "may have been sent" unknown-outcome verdict. Every other throw keeps
      // the unknown-outcome handling.
      if (isMailboxCredentialsUnavailable(error)) {
        result = {
          accepted: false,
          providerMessageId: null,
          threadId: null,
          lane: null,
          reason: 'mailbox_credentials_unavailable',
          unknownOutcome: false,
        };
      } else {
        result = {
          accepted: false,
          providerMessageId: null,
          threadId: null,
          lane: null,
          reason: 'engine_send_failed',
          unknownOutcome: true,
        };
      }
    }

    // Wave 7 learning (default ON): the approval vouches for the external
    // recipients. Runs in its OWN fenced call, degrade-clean, so a learning
    // hiccup can never fail an approval whose mail already left.
    // Trust is an explicit human choice. In particular, an omitted flag must
    // never learn an external correspondent from an agent-facing approval.
    if (trustRecipients === true) {
      await this.learnTrustedCorrespondents(workspaceId, ucUid, prep.draftedBy, [
        ...(prep.req.toAddresses?.length ? prep.req.toAddresses : [prep.req.toAddress]),
        ...(prep.req.cc ?? []),
        ...(prep.req.bcc ?? []),
      ]);
    }

    // PHASE 3 — record the send outcome + transition the item. Confirm-on-success-
    // only (mirrors the cleanup branch above): a send the engine did NOT accept must
    // NOT flip the item to APPROVED, or the approver would believe the reply left when
    // it silently failed. Stamp the failure truthfully on the message, leave the item
    // PENDING, and surface the reason so it can be retried or rejected.
    if (!result.accepted) {
      await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
        await this.stampSendResult(tx, prep.messageId, result);
        if (result.unknownOutcome) {
          await tx.agentInboxItem.update({
            where: { id: prep.itemId },
            data: { state: AgentInboxState.PENDING },
          });
        } else if (prep.scheduledSend) {
          const attempts = await tx.emailMessage.findUnique({
            where: { id: prep.messageId },
            select: { sendAttempts: true },
          });
          const delays = [5, 15];
          if (attempts && attempts.sendAttempts < 3) {
            const sendAt = new Date(Date.now() + delays[attempts.sendAttempts - 1] * 60_000);
            await tx.emailMessage.update({ where: { id: prep.messageId }, data: { sendAt } });
            await tx.agentInboxItem.update({
              where: { id: prep.itemId },
              data: {
                state: AgentInboxState.APPROVED,
                payload: {
                  ...prep.payload,
                  sends_at: sendAt.toISOString(),
                } as Prisma.InputJsonValue,
              },
            });
          } else {
            // Expose the final FAILED reason in the normal review queue.
            await tx.agentInboxItem.update({
              where: { id: prep.itemId },
              data: { state: AgentInboxState.PENDING },
            });
          }
        } else {
          await tx.agentInboxItem.update({
            where: { id: prep.itemId },
            data: { state: AgentInboxState.PENDING },
          });
        }
        if (prep.kitId && this.suppressions) {
          await this.suppressions.discardKitToken(tx, workspaceId, prep.messageId);
        }
      });
      this.logger.warn(
        `agent-inbox item ${prep.itemId} send not accepted for message ${prep.messageId}` +
          `${result.reason ? ` (${result.reason})` : ''}; outcome=${result.unknownOutcome ? 'unknown' : 'failed'}`,
      );
      throw new BadRequestException(
        result.unknownOutcome
          ? 'This message may have been sent. Check Sent before retrying.'
          : (result.reason ??
              'The message could not be sent: nothing was approved. Try again or reject.'),
      );
    }

    // The send was accepted — the mirrored review copy in the user's real Drafts
    // folder is now stale (it would read as an unsent duplicate of mail that
    // already left), so reconcile it. Best-effort, after the send, before the
    // status tx: a cleanup failure must never un-approve a delivered message.
    await this.reconcileMirroredDraft(workspaceId, ucUid, prep.itemId, 'approved');

    // A SHORT tx to stamp SENT + flip the item to APPROVED.
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const sent = await this.stampSendResult(tx, prep.messageId, result);
      const updated = await tx.agentInboxItem.update({
        where: { id: prep.itemId },
        data: prep.scheduledApproval
          ? { state: AgentInboxState.APPROVED, ...prep.feedback }
          : {
              state: AgentInboxState.APPROVED,
              reviewedByUcUid: ucUid,
              reviewedAt: new Date(),
              reviewNote: note ?? null,
              ...prep.feedback,
            },
        include: { message: true },
      });
      this.logger.log(
        `agent-inbox item ${prep.itemId} APPROVED by ${ucUid ?? '(unknown)'} — draft handed to send lane (message ${prep.messageId})`,
      );
      if (!prep.scheduledApproval) {
        await this.recordAction(tx, workspaceId, {
          kind: AgentActionKind.APPROVED,
          agentKey: prep.draftedBy,
          messageId: prep.messageId,
          actorUcUid: ucUid,
          detail: approvalAuditDetail(prep.subject, prep.bodySha256, prep.feedback, note),
        });
      }
      return { inbox: this.inboxView(updated, sent), message: this.composeView(sent) };
    });
  }

  private async applyCalendarApproval(
    workspaceId: string,
    ucUid: string | null,
    payload: CalendarDraftRequestPayload,
    incoming?: CalendarCoreIncomingRequest,
  ) {
    const calendar = this.calendar;
    if (!calendar) throw new ServiceUnavailableException('Calendar approval is not configured.');
    if ((await calendar.calendarBackend(workspaceId, ucUid)) === 'legacy') {
      return calendar.applyCalendarDraft(workspaceId, ucUid, payload);
    }
    const parsed = getCalendarDraftPayload(payload);
    if (!parsed) throw new BadRequestException('Invalid calendar draft.');
    if (parsed.operation === 'cancel') {
      if (!parsed.event_id)
        throw new BadRequestException('Calendar cancellation requires event_id.');
      return calendar.deleteEvent(
        workspaceId,
        ucUid,
        {
          mailbox_id: parsed.mailbox_id,
          calendar_id: parsed.calendar_id,
          event_id: parsed.event_id,
          etag: parsed.etag,
          request_id: parsed.request_id,
        },
        incoming,
      );
    }
    if (!parsed.event) throw new BadRequestException('Calendar write requires event details.');
    if (parsed.operation === 'create') {
      return calendar.createEvent(
        workspaceId,
        ucUid,
        {
          ...parsed.event,
          mailbox_id: parsed.mailbox_id,
          calendar_id: parsed.calendar_id,
          request_id: parsed.request_id,
        },
        incoming,
      );
    }
    if (!parsed.event_id) throw new BadRequestException('Calendar update requires event_id.');
    return calendar.updateEvent(
      workspaceId,
      ucUid,
      {
        ...parsed.event,
        mailbox_id: parsed.mailbox_id,
        calendar_id: parsed.calendar_id,
        event_id: parsed.event_id,
        etag: parsed.etag,
        request_id: parsed.request_id,
      },
      incoming,
    );
  }

  /**
   * Reject a pending agent-inbox draft: PENDING → REJECTED; the message is
   * marked REJECTED and never leaves. If the item is no longer PENDING it
   * conflicts (409) — the exception being an idempotent re-reject of an
   * already-REJECTED item, which returns the current view. A reject that lost
   * the race to an approve must never report success over an APPROVED draft.
   */
  async rejectAgentInboxItem(
    workspaceId: string,
    ucUid: string | null,
    itemId: string,
    note?: string | null,
  ): Promise<{ inbox: AgentInboxView; message: MessageComposeView | null } | null> {
    // Do this visibility probe before reconciling any provider-side mirror. A
    // foreign OWNED draft must be indistinguishable from an unknown id and must
    // not trigger an external mailbox lookup or delete attempt.
    const kind = await this.peekAgentInboxKind(workspaceId, ucUid, itemId);
    if (kind === null) return null;
    // A rejected draft must not survive as a mirrored copy in the user's real
    // Drafts folder. Run BEFORE the tx (external call), best-effort; a no-op when
    // there was no mirror (every sovereign/James draft).
    if (kind !== AgentInboxKind.NOTICE) {
      await this.reconcileMirroredDraft(workspaceId, ucUid, itemId, 'rejected');
    }
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      // Tenant fence: scope by workspaceId so a foreign item id resolves to null
      // (→ 404) and can NEVER be acted on across tenants. RLS is inert under the
      // owner role today, so this explicit predicate is the real guard.
      const item = await tx.agentInboxItem.findFirst({
        where: { id: itemId, workspaceId, ...this.agentInboxScopeWhere(scope) },
        include: { message: true },
      });
      if (!item) return null;
      if (item.state !== AgentInboxState.PENDING) {
        // Reviewer P3-1: a reject that lost the race must not report success.
        // Only a row already REJECTED can answer idempotently (a retry of the
        // same logical reject); APPROVED/WITHDRAWN items conflict — the same
        // 409 the in-race claim loser gets, so the answer no longer depends on
        // whether the read landed before or after the winner committed.
        if (item.state !== AgentInboxState.REJECTED) {
          throw new ConflictException('This approval is no longer pending.');
        }
        return {
          inbox: this.inboxView(item, item.message),
          message:
            item.kind === AgentInboxKind.EMAIL && item.message
              ? this.composeView(item.message)
              : null,
        };
      }
      // EO-STATUS-GUARD-1 (S1): claim PENDING → REJECTED conditionally, the same
      // way the approve path claims. A concurrent approve/reject/withdraw that
      // lands between the read and this write wins; the loser conflicts instead
      // of clobbering the winner's result (a bare flip would double the REJECTED
      // audit and, for an EMAIL draft already queued/sent by the winning
      // approve, would mark a sent message REJECTED).
      const claimed = await tx.agentInboxItem.updateMany({
        where:
          item.kind === AgentInboxKind.EMAIL && item.message
            ? {
                id: itemId,
                workspaceId,
                state: AgentInboxState.PENDING,
                // The message must still be pre-send; a send that already left
                // (or queued) wins, and this reject must not mark it REJECTED.
                message: {
                  is: {
                    status: {
                      in: [EmailMessageStatus.PENDING_APPROVAL, EmailMessageStatus.FAILED],
                    },
                  },
                },
              }
            : { id: itemId, workspaceId, state: AgentInboxState.PENDING },
        data: {
          state: AgentInboxState.REJECTED,
          reviewedByUcUid: ucUid,
          reviewedAt: new Date(),
          reviewNote: note ?? null,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictException('This approval is no longer pending.');
      }
      if (item.kind === AgentInboxKind.NOTICE) {
        const updated = await tx.agentInboxItem.findFirst({
          where: { id: itemId, workspaceId },
          include: { message: true },
        });
        if (!updated) return null;
        await this.recordAction(tx, workspaceId, {
          kind: AgentActionKind.REJECTED,
          agentKey: item.draftedBy,
          messageId: null,
          actorUcUid: ucUid,
          detail: item.summary,
        });
        return { inbox: this.inboxView(updated, null), message: null };
      }
      if (item.kind === AgentInboxKind.CLEANUP) {
        const updated = await tx.agentInboxItem.findFirst({
          where: { id: itemId, workspaceId },
          include: { message: true },
        });
        if (!updated) return null;
        return { inbox: this.inboxView(updated, null), message: null };
      }
      if (!item.message) return null;
      const msg = await tx.emailMessage.update({
        where: { id: item.message.id },
        data: { status: EmailMessageStatus.REJECTED },
      });
      const updated = await tx.agentInboxItem.findFirst({
        where: { id: itemId, workspaceId },
      });
      if (!updated) return null;
      this.logger.log(
        `agent-inbox item ${itemId} REJECTED by ${ucUid ?? '(unknown)'} — message ${item.messageId} will not be sent`,
      );
      await this.recordAction(tx, workspaceId, {
        kind: AgentActionKind.REJECTED,
        agentKey: item.draftedBy,
        messageId: item.message.id,
        actorUcUid: ucUid,
        detail: item.message.subject ?? null,
      });
      return { inbox: this.inboxView(updated, msg), message: this.composeView(msg) };
    });
  }

  /** Human-only registration of a bounded template exception for the guard. */
  async approveSendKit(
    workspaceId: string,
    approvedBy: string,
    input: AgentSendKitApprovalInput,
  ): Promise<AgentSendKitListView> {
    if (!approvedBy)
      throw new ForbiddenException('A human identity is required to approve a send kit.');

    const legacyFields = [
      input.bodyTemplate,
      input.placeholderRules,
      input.optionalLines,
      input.subjects,
      input.recipients,
      input.fromAddress,
      input.capPerDay,
      input.expiresAt,
    ];
    const hasLegacyDefinition = legacyFields.some((value) => value !== undefined);
    const hasCompleteLegacyDefinition =
      input.bodyTemplate !== undefined &&
      input.subjects !== undefined &&
      input.recipients !== undefined &&
      input.fromAddress !== undefined &&
      input.capPerDay !== undefined &&
      input.expiresAt !== undefined;
    if (hasLegacyDefinition && !hasCompleteLegacyDefinition) {
      throw new BadRequestException(
        'The legacy approval form must include the complete kit definition.',
      );
    }

    let definition: AgentSendKitDefinition | null = null;
    if (hasCompleteLegacyDefinition) {
      if (!Number.isFinite(input.expiresAt!.getTime()) || input.expiresAt! <= new Date()) {
        throw new BadRequestException('expires_at must be in the future.');
      }
      const legacyInput = {
        bodyTemplate: input.bodyTemplate!,
        placeholderRules: input.placeholderRules,
        optionalLines: input.optionalLines,
        subjects: input.subjects!,
        recipients: input.recipients!,
        fromAddress: input.fromAddress!,
        capPerDay: input.capPerDay!,
      };
      try {
        // Strict by default (EO-ABUSE-1-R6-1): new input is size- and unused-rule limited.
        definition = this.buildSendKitDefinition(legacyInput);
      } catch (strictError) {
        // Lenient only when a stored row exists and the supplied rules equal the stored ones.
        const stored = await this.prisma.withWorkspace(workspaceId, approvedBy, (tx) =>
          tx.agentSendKit.findFirst({
            where: { kitId: input.kitId, workspaceId },
            select: { placeholderRules: true },
          }),
        );
        if (!stored || !placeholderRulesEqual(input.placeholderRules, stored.placeholderRules)) {
          throw strictError;
        }
        definition = this.buildSendKitDefinition({ ...legacyInput, allowUnusedRules: true });
      }
      const computedHash = agentSendKitTemplateSha256(definition);
      if (input.templateSha256 !== computedHash) {
        throw new BadRequestException({
          reason: 'template_hash_mismatch',
          message: 'template_sha256 does not match the supplied send-kit definition.',
        });
      }
    }

    return this.prisma.withWorkspace(workspaceId, approvedBy, async (tx) => {
      await tx.$queryRaw`SELECT "kitId" FROM "agent_send_kits" WHERE "workspaceId" = ${workspaceId} AND "kitId" = ${input.kitId} FOR UPDATE`;
      const sendKitAddresses = await this.visibleSendKitAddresses(tx, workspaceId, approvedBy);
      const existing = await tx.agentSendKit.findFirst({
        where: { kitId: input.kitId, workspaceId },
      });
      if (existing && !this.sendKitAddressVisible(existing.fromAddress, sendKitAddresses)) {
        throw new NotFoundException('The send kit was not found in this workspace.');
      }
      if (!existing) {
        if (!definition || !input.expiresAt) {
          throw new NotFoundException('The proposed send kit was not found in this workspace.');
        }
        if (!this.sendKitAddressVisible(definition.fromAddress, sendKitAddresses)) {
          const scope = await resolveMailboxScope(tx, workspaceId, approvedBy);
          if (scope.patScoped) {
            const mailbox = await tx.mailboxAccount.findFirst({
              where: {
                workspaceId,
                emailAddress: { equals: definition.fromAddress, mode: 'insensitive' },
              },
              select: { id: true },
            });
            if (mailbox) throw new MailboxOutOfScopeException();
          }
          throw new NotFoundException('Mailbox not found.');
        }
        const approvedAt = new Date();
        const created = await tx.agentSendKit.create({
          data: {
            kitId: input.kitId,
            workspaceId,
            state: AgentSendKitState.APPROVED,
            title: input.kitId,
            proposedBy: null,
            proposedAt: null,
            approvedBy,
            approvedAt,
            rejectedBy: null,
            rejectedAt: null,
            note: null,
            templateSha256: input.templateSha256,
            bodyTemplate: definition.bodyTemplate,
            placeholderRules: definition.placeholderRules as Prisma.InputJsonValue,
            optionalLines: definition.optionalLines as unknown as Prisma.InputJsonValue,
            subjects: definition.subjects,
            recipients: definition.recipients,
            recipientHashes: definition.recipientHashes,
            fromAddress: definition.fromAddress,
            capPerDay: definition.capPerDay,
            expiresAt: input.expiresAt,
          },
        });
        return this.sendKitView(tx, created, true);
      }

      const storedState = existing.state ?? AgentSendKitState.APPROVED;
      if (existing.templateSha256 !== input.templateSha256) {
        throw new BadRequestException({
          reason: 'template_hash_mismatch',
          message: 'template_sha256 does not match the stored send-kit proposal.',
        });
      }
      if (storedState === AgentSendKitState.REJECTED) {
        throw new BadRequestException({
          reason: 'kit_rejected',
          message: 'A rejected send kit cannot be approved.',
        });
      }
      if (storedState === AgentSendKitState.APPROVED) {
        throw new BadRequestException({
          reason: 'kit_not_proposed',
          message: 'Only a proposed send kit can be approved.',
        });
      }
      if (storedState !== AgentSendKitState.PROPOSED) {
        throw new BadRequestException({
          reason: 'kit_not_proposed',
          message: 'Only a proposed send kit can be approved.',
        });
      }
      if (!Number.isFinite(existing.expiresAt.getTime()) || existing.expiresAt <= new Date()) {
        throw new BadRequestException({
          reason: 'kit_expired',
          message: 'The send-kit proposal has expired.',
        });
      }
      if (definition && !sameInstant(existing.expiresAt, input.expiresAt!)) {
        throw new BadRequestException({
          reason: 'kit_definition_mismatch',
          message: 'The legacy definition does not match the stored proposal expiry.',
        });
      }
      const updated = await tx.agentSendKit.update({
        where: { kitId: input.kitId },
        data: {
          state: AgentSendKitState.APPROVED,
          approvedBy,
          approvedAt: new Date(),
          rejectedBy: null,
          rejectedAt: null,
        },
      });
      return this.sendKitView(tx, updated, true);
    });
  }

  async rejectSendKit(
    workspaceId: string,
    rejectedBy: string,
    kitId: string,
    note?: string | null,
  ): Promise<AgentSendKitListView> {
    if (!rejectedBy)
      throw new ForbiddenException('A human identity is required to reject a send kit.');
    return this.prisma.withWorkspace(workspaceId, rejectedBy, async (tx) => {
      await tx.$queryRaw`SELECT "kitId" FROM "agent_send_kits" WHERE "workspaceId" = ${workspaceId} AND "kitId" = ${kitId} FOR UPDATE`;
      const sendKitAddresses = await this.visibleSendKitAddresses(tx, workspaceId, rejectedBy);
      const existing = await tx.agentSendKit.findFirst({ where: { kitId, workspaceId } });
      if (!existing) throw new NotFoundException('The send kit was not found in this workspace.');
      if (!this.sendKitAddressVisible(existing.fromAddress, sendKitAddresses)) {
        throw new NotFoundException('The send kit was not found in this workspace.');
      }
      const state = existing.state ?? AgentSendKitState.APPROVED;
      if (state === AgentSendKitState.APPROVED) {
        throw new BadRequestException({
          reason: 'kit_immutable',
          message: 'An approved send kit cannot be rejected.',
        });
      }
      if (state === AgentSendKitState.REJECTED) return this.sendKitView(tx, existing, true);
      const updated = await tx.agentSendKit.update({
        where: { kitId },
        data: {
          state: AgentSendKitState.REJECTED,
          rejectedBy,
          rejectedAt: new Date(),
          note: note?.trim().slice(0, 2000) || existing.note || null,
        },
      });
      return this.sendKitView(tx, updated, true);
    });
  }

  async extendSendKit(
    workspaceId: string,
    extendedBy: string,
    input: AgentSendKitExtensionInput,
  ): Promise<AgentSendKitListView> {
    if (!extendedBy) {
      throw new ForbiddenException('A human identity is required to extend a send kit.');
    }
    this.assertFutureKitExpiry(input.expiresAt);
    const templateSha256 = input.templateSha256.trim();
    if (!/^[0-9a-f]{64}$/i.test(templateSha256)) {
      throw new BadRequestException('template_sha256 must be a 64-character hexadecimal hash.');
    }

    return this.prisma.withWorkspace(workspaceId, extendedBy, async (tx) => {
      let existing = await this.sendKitForHumanAction(tx, workspaceId, extendedBy, input.kitId);
      existing = await this.expireSendKitOnRead(tx, existing, new Date());
      const state = existing.state ?? AgentSendKitState.APPROVED;
      if (
        state !== AgentSendKitState.PROPOSED &&
        state !== AgentSendKitState.APPROVED &&
        state !== AgentSendKitState.EXPIRED
      ) {
        throw new BadRequestException({
          reason: 'kit_not_extendable',
          message: 'Only an active or expired PROPOSED/APPROVED send kit can be extended.',
        });
      }

      const definition = this.sendKitDefinitionFromRow(existing);
      const canonicalHash = agentSendKitTemplateSha256(definition);
      if (templateSha256 !== existing.templateSha256 || canonicalHash !== existing.templateSha256) {
        throw new BadRequestException({
          reason: 'template_hash_mismatch',
          message: 'template_sha256 must re-attest the stored send-kit template exactly.',
        });
      }

      const restoredState =
        state === AgentSendKitState.EXPIRED
          ? (existing.expiredFromState ??
            (existing.approvedAt ? AgentSendKitState.APPROVED : AgentSendKitState.PROPOSED))
          : state;
      const updated = await tx.agentSendKit.update({
        where: { kitId: existing.kitId },
        data: {
          state: restoredState,
          expiredFromState: null,
          expiresAt: input.expiresAt,
        },
      });
      await this.recordAction(tx, workspaceId, {
        kind: AgentActionKind.SEND_KIT_EXTENDED,
        agentKey: existing.proposedBy,
        actorUcUid: extendedBy,
        detail: `${existing.kitId}; template_sha256 re-attested`,
      });
      return this.sendKitView(tx, { ...existing, ...updated }, true);
    });
  }

  async reproposeSendKit(
    workspaceId: string,
    reproposedBy: string,
    input: AgentSendKitReproposalInput,
  ): Promise<AgentSendKitListView> {
    if (!reproposedBy) {
      throw new ForbiddenException('A human identity is required to re-propose a send kit.');
    }
    this.assertFutureKitExpiry(input.expiresAt);

    const result = await this.prisma.withWorkspace(workspaceId, reproposedBy, async (tx) => {
      let existing = await this.sendKitForHumanAction(tx, workspaceId, reproposedBy, input.kitId);
      existing = await this.expireSendKitOnRead(tx, existing, new Date());
      const state = existing.state ?? AgentSendKitState.APPROVED;
      if (state === AgentSendKitState.REJECTED || state === AgentSendKitState.SUPERSEDED) {
        throw new BadRequestException({
          reason: 'kit_not_reproposable',
          message: 'Rejected or superseded send kits cannot be re-proposed.',
        });
      }
      const remaining = await this.unsentSendKitRecipients(tx, existing);
      if (remaining.recipients.length === 0) {
        throw new BadRequestException({
          reason: 'no_unsent_recipients',
          message: 'The send kit has no retained unsent recipients to re-propose.',
        });
      }

      const newKitId = this.reproposalKitId(existing.kitId, input.newKitId);
      if (newKitId === existing.kitId) {
        throw new BadRequestException('new_kit_id must differ from the existing kit id.');
      }
      const collision = await tx.agentSendKit.findFirst({
        where: { kitId: newKitId, workspaceId },
      });
      if (collision) {
        throw new ConflictException({
          reason: 'kit_id_taken',
          message: 'The requested replacement kit id already exists.',
        });
      }

      const definition = this.sendKitDefinitionFromRow(existing, remaining.recipients);
      const created = await tx.agentSendKit.create({
        data: {
          kitId: newKitId,
          workspaceId,
          state: AgentSendKitState.PROPOSED,
          expiredFromState: null,
          title: existing.title,
          proposedBy: existing.proposedBy,
          proposedAt: new Date(),
          approvedBy: null,
          approvedAt: null,
          rejectedBy: null,
          rejectedAt: null,
          note: existing.returnNote ?? existing.note ?? null,
          returnNote: null,
          returnedBy: null,
          returnedAt: null,
          supersededByKitId: null,
          templateSha256: agentSendKitTemplateSha256(definition),
          bodyTemplate: definition.bodyTemplate,
          placeholderRules: definition.placeholderRules as Prisma.InputJsonValue,
          optionalLines: definition.optionalLines as unknown as Prisma.InputJsonValue,
          subjects: definition.subjects,
          recipients: definition.recipients,
          recipientHashes: definition.recipientHashes,
          fromAddress: definition.fromAddress,
          capPerDay: definition.capPerDay,
          expiresAt: input.expiresAt,
        },
      });
      await tx.agentSendKit.update({
        where: { kitId: existing.kitId },
        data: {
          state: AgentSendKitState.SUPERSEDED,
          expiredFromState: null,
          supersededByKitId: newKitId,
        },
      });
      await this.recordAction(tx, workspaceId, {
        kind: AgentActionKind.SEND_KIT_REPROPOSED,
        agentKey: existing.proposedBy,
        actorUcUid: reproposedBy,
        detail: `${existing.kitId} -> ${newKitId}; unsent_count=${remaining.count}`,
      });
      return this.sendKitView(tx, created, true);
    });
    if (result.state === AgentSendKitState.PROPOSED) {
      this.fireApprovalNotice({
        id: result.kit_id,
        workspaceId,
        kind: 'SEND KIT',
        summary: result.title,
        draftedBy: result.proposed_by,
        approvalUrl: result.approval_url,
      });
    }
    return result;
  }

  async returnSendKitToAgent(
    workspaceId: string,
    returnedBy: string,
    input: AgentSendKitReturnInput,
  ): Promise<AgentSendKitListView> {
    if (!returnedBy) {
      throw new ForbiddenException('A human identity is required to return a send kit.');
    }
    const note = input.note.trim();
    if (!note) throw new BadRequestException('note is required when returning a send kit.');
    if (note.length > 2000) throw new BadRequestException('note must be at most 2000 characters.');

    return this.prisma.withWorkspace(workspaceId, returnedBy, async (tx) => {
      let existing = await this.sendKitForHumanAction(tx, workspaceId, returnedBy, input.kitId);
      existing = await this.expireSendKitOnRead(tx, existing, new Date());
      const state = existing.state ?? AgentSendKitState.APPROVED;
      if (state === AgentSendKitState.RETURNED) {
        return this.sendKitView(tx, existing, true);
      }
      if (state === AgentSendKitState.REJECTED || state === AgentSendKitState.SUPERSEDED) {
        throw new BadRequestException({
          reason: 'kit_not_returnable',
          message: 'Rejected or superseded send kits cannot be returned to an agent.',
        });
      }

      const remaining = await this.unsentSendKitRecipients(tx, existing);
      let draftedBy = existing.proposedBy;
      if (!draftedBy && typeof tx.agentInboxItem?.findFirst === 'function') {
        const draft = await tx.agentInboxItem.findFirst({
          where: {
            workspaceId,
            state: AgentInboxState.PENDING,
            message: { is: { kitId: existing.kitId } },
          },
          orderBy: { createdAt: 'desc' },
          select: { draftedBy: true },
        });
        draftedBy = draft?.draftedBy ?? null;
      }
      if (!draftedBy) {
        throw new BadRequestException({
          reason: 'drafting_agent_missing',
          message: 'No drafting agent is attached to this send kit.',
        });
      }

      const notice = await tx.agentInboxItem.create({
        data: {
          workspaceId,
          kind: AgentInboxKind.NOTICE,
          approvalTier: AgentInboxApprovalTier.MAILBOX_OWNER,
          state: AgentInboxState.PENDING,
          draftedBy,
          summary: `Send kit ${existing.kitId} returned for revision`,
          payload: {
            type: 'send_kit_returned',
            kit_id: existing.kitId,
            note,
            unsent_count: remaining.count,
            first_recipients: remaining.recipients.slice(0, 5),
          } as Prisma.InputJsonValue,
        },
      });
      const updated = await tx.agentSendKit.update({
        where: { kitId: existing.kitId },
        data: {
          state: AgentSendKitState.RETURNED,
          returnNote: note,
          returnedBy,
          returnedAt: new Date(),
        },
      });
      await this.recordAction(tx, workspaceId, {
        kind: AgentActionKind.SEND_KIT_RETURNED,
        agentKey: draftedBy,
        actorUcUid: returnedBy,
        detail: `${existing.kitId}; unsent_count=${remaining.count}`,
      });
      const result = await this.sendKitView(tx, { ...existing, ...updated }, true);
      if (notice?.id) result.return_notice_id = notice.id;
      return result;
    });
  }

  private async sendKitForHumanAction(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ucUid: string,
    kitId: string,
  ): Promise<AgentSendKit> {
    await tx.$queryRaw`SELECT "kitId" FROM "agent_send_kits" WHERE "workspaceId" = ${workspaceId} AND "kitId" = ${kitId} FOR UPDATE`;
    const sendKitAddresses = await this.visibleSendKitAddresses(tx, workspaceId, ucUid);
    const existing = await tx.agentSendKit.findFirst({ where: { kitId, workspaceId } });
    if (!existing || !this.sendKitAddressVisible(existing.fromAddress, sendKitAddresses)) {
      throw new NotFoundException('The send kit was not found in this workspace.');
    }
    return existing;
  }

  private assertFutureKitExpiry(expiresAt: Date): void {
    if (!Number.isFinite(expiresAt?.getTime?.()) || expiresAt <= new Date()) {
      throw new BadRequestException('expires_at must be in the future.');
    }
  }

  private sendKitDefinitionFromRow(
    row: AgentSendKit,
    recipients = row.recipients ?? [],
  ): AgentSendKitDefinition {
    return this.buildSendKitDefinition({
      bodyTemplate: row.bodyTemplate ?? '',
      placeholderRules: (row.placeholderRules ?? {}) as Record<string, string>,
      optionalLines: Array.isArray(row.optionalLines)
        ? row.optionalLines.filter((line): line is number => typeof line === 'number')
        : [],
      subjects: row.subjects ?? [],
      recipients,
      fromAddress: row.fromAddress ?? '',
      capPerDay: row.capPerDay ?? 0,
      allowUnusedRules: true,
    });
  }

  private reproposalKitId(existingKitId: string, requested?: string): string {
    const trimmed = requested?.trim();
    if (trimmed) {
      if (trimmed.length > 200)
        throw new BadRequestException('new_kit_id must be at most 200 characters.');
      return trimmed;
    }
    return `${existingKitId.slice(0, 176)}-reproposal-${randomUUID().slice(0, 8)}`;
  }

  // ── Wave 7: the agent-send autonomy matrix support surface ─────────────

  /**
   * Build the pure-matrix context for a REGISTERED agent's requested send:
   * sending-mailbox class (Class B ⇔ an active agent's send identity), internal
   * domains (workspace MailDomain ∪ the agent recipientPolicy), the trusted-
   * correspondent subset of the recipients, and the in-thread-reply-to-inbound
   * proof (runtime attestation OR an SoR RECEIVED row from an external
   * recipient). Runs inside the caller's fenced tx (DB reads only — no engine
   * calls). NON-database lookup failures fall back to a FAIL-SAFE Class-A
   * context (→ the matrix stages a draft). DATABASE failures are re-thrown
   * (EO-TXN-1): Postgres has already aborted the caller's compose tx, so
   * swallowing one only converts the real cause into a 25P02 on the next
   * write — the caller must see the true error, and nothing is sent either
   * way (the tx rolls back).
   */
  private async buildAgentComposeContext(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ucUid: string | null,
    agent: { recipientPolicy: unknown },
    mailbox: MailboxAccount | null,
    input: ComposeInput,
  ): Promise<AgentComposeContext> {
    const mailboxScope = await resolveMailboxScope(tx, workspaceId, ucUid);
    const attachmentCount = input.attachments?.length ?? 0;
    // EVERY recipient (to + cc + bcc), normalized. bcc counts too — an external
    // bcc is still external mail (the safer side).
    const recipients = [
      ...(input.toAddresses?.length ? input.toAddresses : [input.toAddress]),
      ...(input.cc ?? []),
      ...(input.bcc ?? []),
    ]
      .map((r) => normalizeAddress(r))
      .filter(Boolean);
    const autonomousSendEnabled = autonomousSendEnabledEnv();
    try {
      // Sending-mailbox class: agent-linked (ownerKind AGENT, the denormalized
      // Agent.mailboxAccountId cache, or an AgentMailbox junction row with an
      // active agent) ⇒ Class B; a resolvable non-linked box ⇒ Class A ('user');
      // no mailbox at all ⇒ 'unknown' (treated as Class A by the matrix).
      let mailboxClass: MailboxClass = 'unknown';
      if (mailbox) {
        if ((mailbox.ownerKind as string) === 'AGENT') {
          mailboxClass = 'agent';
        } else {
          const byCache = await tx.agent.findFirst({
            where: { workspaceId, active: true, mailboxAccountId: mailbox.id },
            select: { id: true },
          });
          const byJoin = byCache
            ? null
            : await tx.agentMailbox.findFirst({
                where: { workspaceId, mailboxAccountId: mailbox.id, agent: { active: true } },
                select: { id: true },
              });
          mailboxClass = byCache || byJoin ? 'agent' : 'user';
        }
      }

      const domainRows = await tx.mailDomain.findMany({
        where: { workspaceId },
        select: { domain: true },
      });
      const internalDomains = [
        ...new Set([
          ...domainRows.map((r) => r.domain.trim().toLowerCase().replace(/^@/, '')).filter(Boolean),
          ...parseRecipientPolicy(agent.recipientPolicy).internalDomains,
        ]),
      ];

      // A recipient is trusted when its FULL address is trusted (ADDRESS scope)
      // OR its DOMAIN is trusted (DOMAIN scope — "trust everyone @acme.com").
      // We resolve both to the set of effectively-trusted recipient addresses so
      // the downstream all-external-trusted gate (autonomy.ts) is unchanged.
      const domainOf = (addr: string): string => addr.slice(addr.lastIndexOf('@') + 1);
      const recipientDomains = [...new Set(recipients.map(domainOf).filter(Boolean))];
      const trustedRows = recipients.length
        ? await tx.trustedCorrespondent.findMany({
            where: {
              workspaceId,
              OR: [
                { scope: TrustedCorrespondentScope.ADDRESS, address: { in: recipients } },
                { scope: TrustedCorrespondentScope.DOMAIN, address: { in: recipientDomains } },
              ],
            },
            select: { address: true, scope: true },
          })
        : [];
      const trustedExact = new Set(
        trustedRows
          .filter((r) => r.scope === TrustedCorrespondentScope.ADDRESS)
          .map((r) => r.address.toLowerCase()),
      );
      const trustedDomains = new Set(
        trustedRows
          .filter((r) => r.scope === TrustedCorrespondentScope.DOMAIN)
          .map((r) => r.address.toLowerCase()),
      );
      const trustedAddresses = new Set(
        recipients.filter((addr) => {
          const dom = domainOf(addr);
          return trustedExact.has(addr) || (!!dom && trustedDomains.has(dom));
        }),
      );

      // In-thread proof: the runtime attests the inbound it is replying to (it
      // saw the message arrive), OR the SoR carries a RECEIVED row in this
      // thread from one of the external recipients. Anything less = cold.
      const externalSet = new Set(splitRecipients(recipients, internalDomains).external);
      let isInThreadReplyToInbound = false;
      if (input.inReplyToThreadId && externalSet.size > 0) {
        const attested = input.inboundReplyAttestation?.fromAddress
          ? normalizeAddress(input.inboundReplyAttestation.fromAddress)
          : null;
        if (attested && externalSet.has(attested)) {
          isInThreadReplyToInbound = true;
        } else {
          const inbound = await tx.emailMessage.findMany({
            where: {
              workspaceId,
              threadId: input.inReplyToThreadId,
              direction: EmailDirection.RECEIVED,
              ...(mailboxScope.governed ? { mailboxAccountId: { in: mailboxScope.ids } } : {}),
            },
            select: { fromAddress: true },
            take: 200,
          });
          isInThreadReplyToInbound = inbound.some(
            (r) => r.fromAddress && externalSet.has(normalizeAddress(r.fromAddress)),
          );
        }
      }

      return {
        mailboxClass,
        internalDomains,
        recipients,
        isInThreadReplyToInbound,
        attachmentCount,
        trustedAddresses,
        autonomousSendEnabled,
      };
    } catch (err) {
      // EO-TXN-1: a DATABASE failure (timeout, deadlock, lost connection, an
      // aborted statement) means Postgres has already aborted the caller's
      // compose transaction — swallowing it here made the NEXT write in the
      // same tx fail with 25P02 "current transaction is aborted", hiding the
      // real cause in a warn log while compose_email answered 500. Re-throw
      // database errors so the caller sees the truth (the tx rolls back —
      // nothing sends, nothing stages). The Class-A fail-safe stays exactly
      // where it belongs: non-database bugs in the builder above, which leave
      // the transaction healthy and must still stage a draft, never block
      // compose.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError ||
        err instanceof Prisma.PrismaClientUnknownRequestError ||
        err instanceof Prisma.PrismaClientInitializationError
      ) {
        this.logger.warn(
          `agent compose context read failed in the database (workspace ${workspaceId}) — rethrowing, compose tx is aborted: ${err.message}`,
        );
        throw err;
      }
      this.logger.warn(
        `agent compose context build failed (workspace ${workspaceId}) — FAIL-SAFE Class-A context (send will stage): ${(err as Error).message}`,
      );
      return {
        mailboxClass: 'unknown',
        internalDomains: [],
        recipients,
        isInThreadReplyToInbound: false,
        attachmentCount,
        trustedAddresses: new Set(),
        autonomousSendEnabled,
      };
    }
  }

  /**
   * Approve-path learning (Wave 7): upsert a TrustedCorrespondent row for each
   * EXTERNAL recipient of an approved send (external per the workspace's
   * MailDomain rows; with none bound, everything counts as external — exactly
   * the addresses the gate would hold on). Own fenced call, degrade-clean:
   * learning must never fail an approval whose mail already left.
   */
  private async learnTrustedCorrespondents(
    workspaceId: string,
    ucUid: string | null,
    agentKey: string | null,
    rawRecipients: string[],
  ): Promise<void> {
    try {
      await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
        const domainRows = await tx.mailDomain.findMany({
          where: { workspaceId },
          select: { domain: true },
        });
        const internalDomains = domainRows
          .map((r) => r.domain.trim().toLowerCase().replace(/^@/, ''))
          .filter(Boolean);
        const addresses = [
          ...new Set(rawRecipients.map((r) => normalizeAddress(r)).filter(Boolean)),
        ].filter((addr) => isExternalRecipient(addr, internalDomains));
        const now = new Date();
        for (const address of addresses) {
          // Approval learning is ALWAYS address-exact (ADDRESS scope) — vouching
          // for one person must never silently trust their whole domain.
          await tx.trustedCorrespondent.upsert({
            where: {
              workspaceId_scope_address: {
                workspaceId,
                scope: TrustedCorrespondentScope.ADDRESS,
                address,
              },
            },
            create: {
              workspaceId,
              address,
              scope: TrustedCorrespondentScope.ADDRESS,
              source: TrustedCorrespondentSource.APPROVAL,
              approvalCount: 1,
              lastApprovedAt: now,
              addedByUcUid: ucUid,
              addedByAgentKey: agentKey ?? null,
            },
            update: { approvalCount: { increment: 1 }, lastApprovedAt: now },
          });
        }
        if (addresses.length) {
          this.logger.log(
            `trust learning: approval by ${ucUid ?? '(unknown)'} vouched for ${addresses.length} external correspondent(s) (workspace ${workspaceId})`,
          );
        }
      });
    } catch (err) {
      this.logger.warn(
        `trust learning failed for workspace ${workspaceId} (approval already sent — nothing lost): ${(err as Error).message}`,
      );
    }
  }

  /**
   * The auto-sent audit feed (Wave 7): AUTONOMOUS_SEND events newest-first,
   * each joined to its FULL-fidelity message so the audit surface renders the
   * exact email that left without a human in the loop.
   */
  async listAutoSentFeed(
    workspaceId: string,
    ucUid: string | null,
    limit = 50,
  ): Promise<AutoSentItemView[]> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const events = await tx.agentActionEvent.findMany({
        // Explicit workspaceId predicate (RLS is inert under the owner role) +
        // a hard bound, mirroring listAgentInbox.
        where: { workspaceId, kind: AgentActionKind.AUTONOMOUS_SEND },
        orderBy: { createdAt: 'desc' },
        take: Math.min(Math.max(Math.trunc(limit) || 50, 1), 200),
      });
      const ids = [...new Set(events.map((e) => e.messageId).filter((v): v is string => !!v))];
      const messages = ids.length
        ? await tx.emailMessage.findMany({
            where: {
              workspaceId,
              id: { in: ids },
              ...(scope.governed ? { mailboxAccountId: { in: scope.ids } } : {}),
            },
          })
        : [];
      const byId = new Map(messages.map((m) => [m.id, m]));
      return events
        .filter((e) => !e.messageId || byId.has(e.messageId))
        .map((e) => ({
          id: e.id,
          agentKey: e.agentKey ?? null,
          createdAt: e.createdAt ? e.createdAt.toISOString() : null,
          detail: e.detail ?? null,
          message: e.messageId ? this.messageFullView(byId.get(e.messageId) ?? null) : null,
        }));
    });
  }

  /**
   * One agent-inbox item + the FULL staged message (Wave 7 detail read): the
   * approval surface renders the exact email — both bodies, every recipient,
   * attachment meta — plus payload.policy (why the gate held it). Workspace-
   * fenced like the other item lookups; a foreign id resolves to null (→ 404).
   */
  async getAgentInboxItemDetail(
    workspaceId: string,
    ucUid: string | null,
    itemId: string,
  ): Promise<AgentInboxDetailView | null> {
    const result = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const item = await tx.agentInboxItem.findFirst({
        where: { id: itemId, workspaceId, ...this.agentInboxScopeWhere(scope) },
        include: { message: true },
      });
      const kit =
        item?.message?.kitId && typeof tx.agentSendKit?.findFirst === 'function'
          ? await tx.agentSendKit.findFirst({
              where: { kitId: item.message.kitId, workspaceId },
            })
          : null;
      return {
        item,
        kit: kit ? await this.expireSendKitOnRead(tx, kit, new Date()) : null,
      };
    });
    if (!result.item) return null;
    return {
      ...this.inboxView(result.item, result.item.message, result.kit),
      message: this.messageFullView(result.item.message),
    };
  }

  /** Read attachment bytes only after the same item and mailbox scope check as detail. */
  async getAgentInboxAttachment(
    workspaceId: string,
    ucUid: string | null,
    itemId: string,
    index: number,
  ): Promise<{ data: Buffer; contentType: string | null; filename: string | null } | null> {
    if (!Number.isSafeInteger(index) || index < 0) return null;
    const found = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const item = await tx.agentInboxItem.findFirst({
        where: { id: itemId, workspaceId, ...this.agentInboxScopeWhere(scope) },
        include: { message: true },
      });
      const message = item?.message;
      const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
      const raw = attachments[index];
      if (!message || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      const attachment = raw as Record<string, unknown>;
      const filename = [attachment.name, attachment.filename].find((v) => typeof v === 'string') as
        | string
        | undefined;
      const contentType = [attachment.type, attachment.content_type, attachment.contentType].find(
        (v) => typeof v === 'string',
      ) as string | undefined;
      const base64 = attachment.content_base64 ?? attachment.contentBase64;
      if (typeof base64 === 'string') {
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64))
          return null;
        return {
          data: Buffer.from(base64, 'base64'),
          contentType: contentType ?? null,
          filename: filename ?? null,
        };
      }
      const documentId = attachment.documentId ?? attachment.document_id;
      if (typeof documentId === 'string' && message.mailboxAccountId) {
        const row = await tx.outboundAttachment.findFirst({
          where: { id: documentId, workspaceId, mailboxId: message.mailboxAccountId },
          select: { bytes: true, mimeType: true, filename: true },
        });
        return row
          ? { data: Buffer.from(row.bytes), contentType: row.mimeType, filename: row.filename }
          : null;
      }
      const blobId = attachment.blob_id ?? attachment.blobId;
      if (typeof blobId === 'string' && message.mailboxAccountId) {
        return {
          blobId,
          mailboxId: message.mailboxAccountId,
          contentType: contentType ?? null,
          filename: filename ?? null,
        };
      }
      return null;
    });
    if (!found) return null;
    if (found.data !== undefined)
      return { data: found.data, contentType: found.contentType, filename: found.filename };
    const blob = await this.downloadAttachment(workspaceId, ucUid, found.mailboxId, found.blobId);
    return blob
      ? {
          data: blob.data,
          contentType: found.contentType ?? blob.contentType,
          filename: found.filename ?? blob.filename ?? null,
        }
      : null;
  }

  /** An EmailMessage row → the Wave-7 full-fidelity wire shape (null-safe). */
  private messageFullView(
    m: {
      id: string;
      threadId: string | null;
      subject: string | null;
      fromAddress: string | null;
      toAddress: string | null;
      toAddresses: string[];
      ccAddresses: string[];
      bccAddresses: string[];
      body: string | null;
      bodyHtml: string | null;
      attachments: unknown;
      status: EmailMessageStatus;
      mode: EmailMode;
      sentAt: Date | null;
      createdAt: Date;
    } | null,
  ): MessageFullView | null {
    if (!m) return null;
    return {
      id: m.id,
      threadId: m.threadId ?? null,
      subject: m.subject ?? null,
      fromAddress: m.fromAddress ?? null,
      toAddress: m.toAddress ?? null,
      toAddresses: m.toAddresses ?? [],
      ccAddresses: m.ccAddresses ?? [],
      bccAddresses: m.bccAddresses ?? [],
      body: m.body ?? null,
      textBody: m.body ?? null,
      bodyHtml: m.bodyHtml ?? null,
      htmlBody: m.bodyHtml ?? null,
      attachments: this.attachmentsMeta(m.attachments),
      status: this.statusWire(m.status),
      mode: this.modeWire(m.mode),
      sentAt: m.sentAt ? m.sentAt.toISOString() : null,
      createdAt: m.createdAt ? m.createdAt.toISOString() : null,
    };
  }

  /** Stored attachments JSON → display meta [{blobId,name,type,size?}] (tolerant of both key spellings). */
  private attachmentsMeta(value: unknown): {
    index: number;
    downloadable: boolean;
    blobId: string | null;
    name: string | null;
    type: string | null;
    size?: number | null;
  }[] {
    if (!Array.isArray(value)) return [];
    return value
      .map((a, index) => ({ a, index }))
      .filter(
        (entry): entry is { a: Record<string, unknown>; index: number } =>
          !!entry.a && typeof entry.a === 'object' && !Array.isArray(entry.a),
      )
      .map(({ a, index }) => ({
        index,
        downloadable:
          typeof (a.content_base64 ?? a.contentBase64) === 'string' ||
          !!(a.blob_id ?? a.blobId ?? a.documentId ?? a.document_id),
        blobId:
          typeof a.blobId === 'string'
            ? a.blobId
            : typeof a.blob_id === 'string'
              ? a.blob_id
              : null,
        name:
          typeof a.name === 'string' ? a.name : typeof a.filename === 'string' ? a.filename : null,
        type:
          typeof a.type === 'string'
            ? a.type
            : typeof a.content_type === 'string'
              ? a.content_type
              : typeof a.contentType === 'string'
                ? a.contentType
                : null,
        ...(typeof a.size === 'number' ? { size: a.size } : {}),
      }));
  }

  /**
   * The mailbox an agent sends FROM. A registered agent uses its OWN primary
   * mailbox (the isPrimary AgentMailbox binding, cached on Agent.mailboxAccountId);
   * an unregistered agent / one with no mailbox falls back to the workspace
   * default — so the legacy + federation path is unchanged.
   */
  /**
   * Mirror a staged draft into the external provider's Drafts folder and record
   * the reference on the agent-inbox item, so approve/reject can clean it up.
   *
   * STRICTLY best-effort and STRICTLY a review copy:
   *   - it never sends (Graph POST /me/messages files an isDraft message);
   *   - it never gates approval (the agent-inbox item is the choke point);
   *   - a failure is logged and swallowed — the draft is already safely staged,
   *     and losing the convenience copy must not fail the compose.
   * The recorded ref is what makes the mirror reconcilable rather than litter.
   */
  private async mirrorDraftToProvider(
    workspaceId: string,
    ucUid: string | null,
    mirror: ComposeDraftMirror,
  ): Promise<void> {
    try {
      const blobIds = mirror.attachments
        .map((attachment) => attachment.blobId)
        .filter((id): id is string => !!id);
      const staged = await this.readOutboundAttachments(mirror.mailbox, blobIds);
      const stagedById = new Map(staged.map((attachment) => [attachment.id, attachment]));
      const attachments = mirror.attachments.map((attachment) => {
        if (!attachment.blobId) {
          return {
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            contentBase64: attachment.contentBase64 ?? '',
          };
        }
        const stored = stagedById.get(attachment.blobId);
        if (!stored) {
          throw new Error(`attachment document ${attachment.blobId} is no longer readable`);
        }
        return {
          filename: stored.filename,
          mimeType: stored.mimeType,
          contentBase64: stored.contentBase64,
        };
      });
      const res = await this.mailProvider.createDraft(mirror.mailbox, {
        ...mirror.req,
        attachments: attachments.length ? attachments : undefined,
      });
      if (!res.created || !res.draftId) {
        this.logger.warn(
          `compose_email draft mirror NOT created in ${mirror.mailbox.provider} for inbox item ` +
            `${mirror.inboxItemId}${res.reason ? ` (${res.reason})` : ''} — the staged draft is unaffected`,
        );
        return;
      }
      await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
        const item = await tx.agentInboxItem.findFirst({
          where: { id: mirror.inboxItemId, workspaceId },
          select: { payload: true },
        });
        // Merge — never clobber the wave-7 `policy` payload written at staging.
        const base =
          item?.payload && typeof item.payload === 'object' && !Array.isArray(item.payload)
            ? (item.payload as Record<string, unknown>)
            : {};
        await tx.agentInboxItem.update({
          where: { id: mirror.inboxItemId },
          data: {
            payload: {
              ...base,
              providerDraft: {
                provider: mirror.mailbox.provider,
                mailboxAccountId: mirror.mailbox.id,
                draftId: res.draftId,
                webLink: res.webLink ?? null,
                mirroredAt: new Date().toISOString(),
              },
            } as unknown as Prisma.InputJsonValue,
          },
        });
      });
      this.logger.log(
        `compose_email draft mirrored into ${mirror.mailbox.provider} Drafts for ` +
          `${mirror.mailbox.emailAddress} (inbox item ${mirror.inboxItemId})`,
      );
    } catch (err) {
      this.logger.warn(
        `compose_email draft mirror failed for inbox item ${mirror.inboxItemId}: ` +
          `${(err as Error).message} — the staged draft is unaffected`,
      );
    }
  }

  /** The mirrored-draft reference stored on an agent-inbox item payload, if any. */
  private providerDraftRefOf(
    payload: unknown,
  ): { mailboxAccountId: string; draftId: string } | null {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const ref = (payload as Record<string, unknown>)['providerDraft'];
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null;
    const r = ref as Record<string, unknown>;
    const draftId = typeof r['draftId'] === 'string' ? r['draftId'] : null;
    const mailboxAccountId =
      typeof r['mailboxAccountId'] === 'string' ? r['mailboxAccountId'] : null;
    return draftId && mailboxAccountId ? { draftId, mailboxAccountId } : null;
  }

  /**
   * Delete the mirrored provider draft once the agent-inbox item reaches a
   * terminal state — APPROVED (the real send already left; a leftover draft
   * would read as an unsent duplicate) or REJECTED (it must not linger at all).
   * Best-effort: never throws, never blocks the approval/rejection.
   */
  private async reconcileMirroredDraft(
    workspaceId: string,
    ucUid: string | null,
    itemId: string,
    outcome: 'approved' | 'rejected',
  ): Promise<'ok' | 'failed' | 'none'> {
    try {
      const row = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
        tx.agentInboxItem.findFirst({
          where: { id: itemId, workspaceId },
          select: { payload: true },
        }),
      );
      const ref = this.providerDraftRefOf(row?.payload);
      if (!ref) return 'none';

      const mailbox = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
        tx.mailboxAccount.findFirst({ where: { id: ref.mailboxAccountId, workspaceId } }),
      );
      if (!mailbox) return 'failed';

      const ok = await this.mailProvider.deleteDraft(mailbox, ref.draftId);
      this.logger.log(
        `agent-inbox item ${itemId} ${outcome}: mirrored ${mailbox.provider} draft cleanup ` +
          `${ok ? 'OK' : 'FAILED (left in Drafts)'}`,
      );
      return ok ? 'ok' : 'failed';
    } catch (err) {
      this.logger.warn(
        `agent-inbox item ${itemId} ${outcome}: mirrored draft cleanup failed: ${(err as Error).message}`,
      );
      return 'failed';
    }
  }

  /**
   * Validate + resolve To/Cc/Bcc, including reply_all derivation from the
   * latest message in `inReplyToThreadId`. Runs OUTSIDE the compose write tx
   * because reply_all reads the live thread (provider/JMAP).
   */
  private async resolveComposeRecipients(
    workspaceId: string,
    ucUid: string | null,
    input: ComposeInput,
  ): Promise<ResolvedComposeRecipients> {
    const explicit = parseExplicitRecipients({
      toAddress: input.toAddress,
      toAddresses: input.toAddresses,
      cc: input.cc,
      bcc: input.bcc,
    });
    if (!input.replyAll) {
      return toResolved(explicit);
    }
    if (!input.inReplyToThreadId) {
      throw new BadRequestException(
        'reply_all requires in_reply_to_thread_id (the thread id from list_threads / search_mail / get_thread for that mailbox).',
      );
    }
    const mailbox = await this.peekSendMailbox(workspaceId, ucUid, input);
    if (!mailbox) {
      throw new BadRequestException(
        'reply_all needs a sending mailbox (pass from_address for that mailbox).',
      );
    }
    const messages = await this.listThreadMessages(
      workspaceId,
      ucUid,
      input.inReplyToThreadId,
      mailbox.id,
    );
    if (!messages.length) {
      throw new BadRequestException(
        `reply_all could not load thread ${input.inReplyToThreadId} on mailbox ${mailbox.emailAddress}.`,
      );
    }
    const latest = messages[messages.length - 1];
    const derived = deriveReplyAll({
      from: latest.from?.address ?? null,
      to: (latest.to ?? []).map((p) => p.address),
      cc: (latest.cc ?? []).map((p) => p.address),
      selfAddress: mailbox.emailAddress,
    });
    return toResolved(mergeReplyAll(derived, explicit));
  }

  /** Best-effort sending mailbox for reply_all self-exclusion (read-only). */
  private async peekSendMailbox(
    workspaceId: string,
    ucUid: string | null,
    input: ComposeInput,
  ): Promise<MailboxAccount | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      if (input.fromMailboxAccountId) {
        return tx.mailboxAccount.findFirst({
          where: { id: input.fromMailboxAccountId, workspaceId },
        });
      }
      const byAddress = await this.resolveFromAddress(tx, workspaceId, input.fromAddress, scope);
      if (byAddress) return byAddress;
      // Same fallback as the real send (resolveSendMailbox), so the peek and
      // the send cannot diverge and never reach another member's HUMAN mailbox.
      const agentKey = input.draftedBy ?? input.externalSource;
      const agent = agentKey
        ? await tx.agent.findFirst({
            where: { workspaceId, key: agentKey, active: true },
            select: { mailboxAccountId: true },
          })
        : null;
      return this.resolveSendMailbox(tx, workspaceId, agent, ucUid);
    });
  }

  /**
   * Resolve an explicit send-from ADDRESS to its registered mailbox, using the
   * explicit routing rule (see mail-provider/mail-routing.ts).
   *
   * FAILS LOUD on an address the workspace does not serve. That refusal is the
   * whole point: before this, a caller who wanted to send as
   * `aaron@magicunicorn.tech` had no way to say so, and the compose silently
   * resolved to the workspace default (`email-ops@magicunicorn.dev`, James) —
   * i.e. the mail left from the wrong identity and nothing said a word.
   *
   * Returns null when no address was requested (the caller then falls back to
   * the normal agent/default resolution, unchanged).
   */
  private async resolveFromAddress(
    tx: WorkspaceTxClient,
    workspaceId: string,
    fromAddress: string | null | undefined,
    scope?: { ids: string[]; governed: boolean; patScoped?: boolean },
  ) {
    // autonomy's normalizeAddress is the superset (it also unwraps
    // `Name <addr@host>`), so a display-name form routes correctly too.
    const wanted = normalizeAddress(fromAddress ?? '');
    if (!wanted) return null;

    const mailboxes = await tx.mailboxAccount.findMany({ where: { workspaceId } });
    const matching = mailboxes.find((m) => normalizeAddress(m.emailAddress) === wanted);
    if (scope?.governed && matching && !scope.ids.includes(matching.id)) {
      if (scope.patScoped) throw new MailboxOutOfScopeException();
      throw new NotFoundException('Mailbox not found.');
    }
    const route = routeFromAddress(wanted, mailboxes);
    if (!route.ok) {
      const detail =
        route.reason === 'mailbox_inactive'
          ? `The mailbox ${wanted} is inactive.`
          : `No mailbox is registered for ${wanted} in this workspace. ` +
            `Registered send identities: ${routingTable(mailboxes)
              .filter((r) => r.active)
              .map((r) => `${r.address} (${r.lane})`)
              .join(', ')}.`;
      throw new BadRequestException(`Cannot send as ${wanted}. ${detail}`);
    }
    this.logger.log(
      `compose_email from-address ${wanted} routed to lane '${route.lane}' (mailbox ${route.mailbox.id})`,
    );
    const mailbox = mailboxes.find((m) => m.id === route.mailbox.id) ?? null;
    if (scope?.governed && mailbox && !scope.ids.includes(mailbox.id)) {
      if (scope.patScoped) throw new MailboxOutOfScopeException();
      throw new NotFoundException('Mailbox not found.');
    }
    return mailbox;
  }

  private async resolveSendMailbox(
    tx: WorkspaceTxClient,
    workspaceId: string,
    agent: { mailboxAccountId: string | null } | null,
    ucUid: string | null,
  ) {
    if (agent?.mailboxAccountId) {
      const mb = await tx.mailboxAccount.findFirst({
        where: { id: agent.mailboxAccountId, workspaceId },
      });
      if (mb) {
        const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
        const inScope = !scope.governed || scope.ids.includes(mb.id);
        if (inScope && (await this.mayActThroughMailbox(mb, ucUid))) return mb;
      }
    }
    // Never fall back to another member's HUMAN mailbox as the send identity.
    return this.defaultReadableMailbox(tx, workspaceId, ucUid);
  }

  /**
   * Append a row to the agent-mail action/audit log (the activity-feed source).
   * TRANSACTIONAL (not best-effort): it shares the caller's tx, so an event is
   * never recorded for an action that rolled back — and, conversely, an audit
   * INSERT failure rolls the action back (fail-closed; no un-audited action).
   * CAVEAT (compose mode=send): the external handToEngine() runs before this, so
   * a (negligible, single-row-insert) audit failure after a successful external
   * send would roll back the SoR row while the mail already left. Recording the
   * AUTONOMOUS_SEND intent before the engine hand-off is a possible hardening.
   */
  private async recordAction(
    tx: WorkspaceTxClient,
    workspaceId: string,
    data: {
      kind: AgentActionKind;
      agentKey?: string | null;
      messageId?: string | null;
      actorUcUid?: string | null;
      detail?: string | null;
    },
  ): Promise<void> {
    await tx.agentActionEvent.create({
      data: {
        workspaceId,
        kind: data.kind,
        agentKey: data.agentKey ?? null,
        messageId: data.messageId ?? null,
        actorUcUid: data.actorUcUid ?? null,
        detail: data.detail ?? null,
      },
    });
  }

  // ── inbound engagement capture (Phase 2, Part A) ───────────────────────

  /**
   * Record an inbound engagement/delivery signal from the mail engine for a
   * message Email-Ops sent (Postmark today), idempotently + RLS-scoped.
   *
   * THE CRITICAL RLS PATTERN (brief): a provider webhook arrives
   * WORKSPACE-AGNOSTIC. We must NOT widen the RLS bypass to the mutation. So:
   *
   *   1. MINIMAL privileged resolve — a single owner-role / RLS-bypass lookup
   *      that resolves the provider `MessageID` → { id, workspaceId } ONLY. This
   *      is the smallest possible privileged surface: it reads exactly the id +
   *      the owning workspace, nothing else, and never writes. It runs on
   *      `this.prisma` (the base client = the owner connection) deliberately,
   *      because under the live NOBYPASSRLS runtime role a no-GUC read returns 0
   *      rows (fail-closed) and we'd never find the row to scope to.
   *
   *   2. SCOPED mutation — the actual event INSERT + the message status advance
   *      run INSIDE `withWorkspace(resolvedWorkspaceId, …)`, so RLS fences them
   *      to the resolved workspace and the table's WITH CHECK guarantees the row
   *      can only land there. The privileged step never touches a writable
   *      surface; the writable step is always RLS-scoped. The resolve uses
   *      PrismaService.systemClient, the documented ADMIN_DATABASE_URL /
   *      BYPASSRLS side-channel. Do not replace it with the runtime client:
   *      under live NOBYPASSRLS that no-GUC read correctly returns zero rows.
   *
   * IDEMPOTENT: the event is unique on (workspaceId, provider, providerEventId).
   * A re-delivery hits the unique index and is a clean no-op ('duplicate') — no
   * second row, no double/regressed status. The status advance is monotonic
   * (`shouldAdvanceStatus`) so an out-of-order record can't pull a later status
   * back down.
   *
   * UNMATCHED: a signal for a message we didn't send (no row owns the
   * providerMessageId) returns 'unmatched' — the webhook still ACKs 200 so the
   * provider stops retrying (it's not an error, just not ours).
   */
  async recordEngagementEvent(input: EngagementCaptureInput): Promise<EngagementCaptureResult> {
    // ── Step 1: MINIMAL privileged id→workspace resolve (read-only, id-only) ──
    // Resolve the most-recent message carrying this provider id. `select` is
    // restricted to exactly { id, workspaceId, status } — the id+workspace the
    // scoping needs, plus the current status for the monotonic-advance decision.
    // No body, no addressing, no contact — the bypass surface stays minimal.
    const owner = await this.prisma.systemClient.emailMessage.findFirst({
      where: { providerMessageId: input.providerMessageId },
      select: { id: true, workspaceId: true, status: true },
      orderBy: { createdAt: 'desc' },
    });

    if (!owner) {
      this.logger.warn(
        `engagement ${input.provider}/${input.recordType} for providerMessageId=${input.providerMessageId} (event ${input.providerEventId}) matched NO Email-Ops message — ACKing as unmatched (not ours)`,
      );
      return {
        outcome: 'unmatched',
        workspaceId: null,
        emailMessageId: null,
        normalizedKind: input.normalizedKind ? input.normalizedKind.toLowerCase() : null,
        statusBefore: null,
        statusAfter: null,
        statusAdvanced: false,
      };
    }

    // ── Step 2: the ACTUAL mutation, RLS-scoped to the resolved workspace ──
    // EO-TX-FIX-1 E3: a racing duplicate (P2002) is mapped OUTSIDE the
    // transaction (the way EO-FWD-CAPRACE-1 r2 moved the forward claim's P2002
    // out). The failed INSERT aborts the PostgreSQL transaction; catching it
    // inside the callback and returning duplicateResult had Prisma COMMIT an
    // aborted transaction, which is silently turned into a ROLLBACK (25P02 for
    // every later statement). Nothing is lost today because the duplicate
    // path writes nothing after the catch, but the trap must not sit here for
    // the next edit: the error now leaves the callback (the transaction
    // ROLLBACKs) and is mapped below.
    try {
      return await this.prisma.withWorkspace(owner.workspaceId, null, async (tx) => {
        // Idempotent insert: a re-delivery (same workspace+provider+eventId) is
        // a clean no-op. We pre-check then create; a concurrent racing insert
        // still hits the unique constraint (P2002), which the guard outside
        // this transaction also treats as a duplicate, so the path stays safe
        // under at-least-once webhook delivery.
        const already = await tx.emailEngagementEvent.findUnique({
          where: {
            workspaceId_provider_providerEventId: {
              workspaceId: owner.workspaceId,
              provider: input.provider,
              providerEventId: input.providerEventId,
            },
          },
          select: { id: true },
        });
        if (already) {
          this.logger.log(
            `engagement ${input.provider} event ${input.providerEventId} already captured for message ${owner.id} (workspace ${owner.workspaceId}) — idempotent no-op`,
          );
          return this.duplicateResult(owner.workspaceId, owner.id, input, owner.status);
        }

        await tx.emailEngagementEvent.create({
          data: {
            workspaceId: owner.workspaceId,
            emailMessageId: owner.id,
            provider: input.provider,
            providerEventId: input.providerEventId,
            recordType: input.recordType,
            normalizedKind: input.normalizedKind ?? undefined,
            occurredAt: input.occurredAt ?? new Date(),
            raw:
              input.raw === undefined || input.raw === null
                ? undefined
                : (input.raw as Prisma.InputJsonValue),
          },
        });

        // Monotonic status advance: never regress a later status (the webhook is
        // the only non-regressing writer; see message-status.ts).
        const before = owner.status;
        const advance = shouldAdvanceStatus(before, input.statusTarget);
        let after = before;
        if (input.statusTarget && advance) {
          // EO-STATUS-GUARD-1 (S8): claim the advance from the observed prior
          // status. A racing webhook (same message, higher-or-different rung) may
          // have moved the status after our resolve; a blind overwrite could pull
          // a terminal BOUNCED back to DELIVERED. On a missed claim, re-read the
          // fresh status and re-decide ONCE (monotonic) — never a blind write.
          const claimed = await tx.emailMessage.updateMany({
            where: { id: owner.id, workspaceId: owner.workspaceId, status: before },
            data: { status: input.statusTarget },
          });
          if (claimed.count > 0) {
            after = input.statusTarget;
            this.logger.log(
              `engagement ${input.provider}/${input.recordType} advanced message ${owner.id} status ${before} → ${after} (workspace ${owner.workspaceId})`,
            );
          } else {
            const fresh = await tx.emailMessage.findFirst({
              where: { id: owner.id, workspaceId: owner.workspaceId },
              select: { status: true },
            });
            const current = fresh?.status ?? before;
            if (shouldAdvanceStatus(current, input.statusTarget)) {
              const retried = await tx.emailMessage.updateMany({
                where: { id: owner.id, workspaceId: owner.workspaceId, status: current },
                data: { status: input.statusTarget },
              });
              if (retried.count > 0) {
                after = input.statusTarget;
                this.logger.log(
                  `engagement ${input.provider}/${input.recordType} advanced message ${owner.id} status ${current} → ${after} after a racing capture (workspace ${owner.workspaceId})`,
                );
              } else {
                // A third writer won while we retried; report the actual status.
                const actual = await tx.emailMessage.findFirst({
                  where: { id: owner.id, workspaceId: owner.workspaceId },
                  select: { status: true },
                });
                after = actual?.status ?? current;
              }
            } else {
              after = current;
              this.logger.log(
                `engagement ${input.provider}/${input.recordType} for message ${owner.id} implies ${input.statusTarget} but a racing capture already advanced it to ${current} — status held (non-regressing)`,
              );
            }
          }
        } else if (input.statusTarget && !advance) {
          this.logger.log(
            `engagement ${input.provider}/${input.recordType} for message ${owner.id} implies ${input.statusTarget} but current ${before} is >= that rung — status held (non-regressing)`,
          );
        }

        return {
          outcome: 'recorded' as const,
          workspaceId: owner.workspaceId,
          emailMessageId: owner.id,
          normalizedKind: input.normalizedKind ? input.normalizedKind.toLowerCase() : null,
          statusBefore: before.toLowerCase(),
          statusAfter: after.toLowerCase(),
          statusAdvanced: after !== before,
        };
      });
    } catch (err) {
      // A concurrent insert of the same provider event raced us - treat the
      // unique violation as the idempotent no-op it is, OUTSIDE the (now
      // rolled back) transaction. EO-TX-FIX-1 E3.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        this.logger.log(
          `engagement ${input.provider} event ${input.providerEventId} raced a concurrent capture for message ${owner.id} — idempotent no-op`,
        );
        return this.duplicateResult(owner.workspaceId, owner.id, input, owner.status);
      }
      throw err;
    }
  }

  /** Shared shape for an idempotent-duplicate engagement capture (no change). */
  private duplicateResult(
    workspaceId: string,
    emailMessageId: string,
    input: EngagementCaptureInput,
    currentStatus: EmailMessageStatus,
  ): EngagementCaptureResult {
    return {
      outcome: 'duplicate',
      workspaceId,
      emailMessageId,
      normalizedKind: input.normalizedKind ? input.normalizedKind.toLowerCase() : null,
      statusBefore: currentStatus.toLowerCase(),
      statusAfter: currentStatus.toLowerCase(),
      statusAdvanced: false,
    };
  }

  // ── helpers ────────────────────────────────────────────────────────────

  private normalizeComposeAttachments(
    attachments?: ComposeInput['attachments'],
  ): ComposeAttachmentInput[] | undefined {
    if (!attachments?.length) return undefined;
    try {
      return validateComposeAttachments(attachments, composeAttachmentPolicy()).map((attachment) =>
        this.serializeComposeAttachment(attachment),
      );
    } catch (error) {
      const ref = randomUUID().slice(0, 8);
      this.logger.warn(
        `compose attachment validation failed ref ${ref}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new BadRequestException(`Invalid attachment. (ref ${ref})`);
    }
  }

  /** Convert the canonical record back to the persisted, backwards-compatible wire shape. */
  private serializeComposeAttachment(
    attachment: NormalizedComposeAttachment,
  ): ComposeAttachmentInput {
    return {
      ...(attachment.documentId ? { documentId: attachment.documentId } : {}),
      ...(attachment.blobId ? { blob_id: attachment.blobId } : {}),
      ...(attachment.filename ? { filename: attachment.filename, name: attachment.filename } : {}),
      ...(attachment.contentType
        ? { content_type: attachment.contentType, type: attachment.contentType }
        : {}),
      ...(attachment.contentBase64 ? { content_base64: attachment.contentBase64 } : {}),
      ...(attachment.size != null ? { size: attachment.size } : {}),
    };
  }

  /**
   * Resolve documentId and external uploaded-blob references under the selected
   * mailbox. A missing/foreign document is a compose error, never a send that
   * silently omits a file.
   */
  private async resolveComposeAttachmentDocuments(
    tx: WorkspaceTxClient,
    workspaceId: string,
    mailbox: MailboxAccount | null,
    attachments?: ComposeInput['attachments'],
  ): Promise<ComposeAttachmentInput[] | undefined> {
    if (!attachments?.length) return undefined;

    let normalized: NormalizedComposeAttachment[];
    try {
      normalized = validateComposeAttachments(attachments, composeAttachmentPolicy());
    } catch (error) {
      const ref = randomUUID().slice(0, 8);
      this.logger.warn(
        `compose attachment resolution failed ref ${ref}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new BadRequestException(`Invalid attachment. (ref ${ref})`);
    }

    const external = !!mailbox && this.mailProvider.handles(mailbox);
    const ids = normalized
      .map((attachment) => attachment.documentId ?? (external ? attachment.blobId : undefined))
      .filter((id): id is string => !!id);
    const rows =
      ids.length && mailbox
        ? await tx.outboundAttachment.findMany({
            where: { workspaceId, mailboxId: mailbox.id, id: { in: [...new Set(ids)] } },
            select: { id: true, filename: true, mimeType: true, size: true, bytes: true },
          })
        : [];
    const byId = new Map(rows.map((row) => [row.id, row]));

    const resolved = normalized.map((attachment) => {
      const documentId = attachment.documentId ?? (external ? attachment.blobId : undefined);
      if (!documentId) return this.serializeComposeAttachment(attachment);
      const row = byId.get(documentId);
      if (!row) {
        throw new BadRequestException(
          `Attachment documentId '${documentId}' is not readable from the selected mailbox.`,
        );
      }
      return this.serializeComposeAttachment(
        external
          ? {
              blobId: row.id,
              filename: row.filename,
              contentType: row.mimeType,
              size: row.size,
            }
          : {
              filename: row.filename,
              contentType: row.mimeType,
              contentBase64: Buffer.from(row.bytes).toString('base64'),
              size: row.size,
            },
      );
    });

    try {
      return validateComposeAttachments(resolved, composeAttachmentPolicy()).map((attachment) =>
        this.serializeComposeAttachment(attachment),
      );
    } catch (error) {
      const ref = randomUUID().slice(0, 8);
      this.logger.warn(
        `resolved attachment validation failed ref ${ref}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new BadRequestException(`Invalid attachment. (ref ${ref})`);
    }
  }

  /** Refuse a configured mail engine before writing a staged/queued row. */
  private assertAttachmentLaneSupports(
    mailbox: MailboxAccount | null,
    attachments?: ComposeInput['attachments'],
  ): void {
    if (!attachments?.length || (mailbox && this.mailProvider.handles(mailbox))) return;
    const engine = this.stalwart as unknown as {
      supportsAttachments?: (
        transactional: boolean,
        attachments: ComposeAttachmentInput[],
      ) => boolean;
    };
    if (typeof engine.supportsAttachments !== 'function') return;
    const transactional = mailbox?.postmarkLane ?? true;
    if (!engine.supportsAttachments(transactional, attachments)) {
      const lane =
        mailbox?.postmarkLane === false ? 'the James/SMTP lane' : 'the configured mail lane';
      throw new BadRequestException(
        `Attachments are not supported by ${lane}; compose was refused before anything was sent.`,
      );
    }
  }

  /**
   * Call the mail engine / external provider to actually send. This is PURE
   * external work (NO database access) so it runs OUTSIDE the withWorkspace
   * interactive transaction — a slow provider send (Gmail/Graph, >5s) must not
   * hold the Prisma tx open past its timeout and roll back the SoR row for mail
   * that already DELIVERED (the §3 send-transaction-timeout bug). Degrade-clean:
   * a failure returns accepted:false (never throws); the caller records FAILED.
   *
   * External account (gmail / microsoft) → its provider API; the sovereign
   * mailbox → Stalwart/Postmark. The result is normalized across both.
   */
  /**
   * Resolve a reply's REAL threading headers from an INTERNAL message id (the
   * webmail wave's in_reply_to contract: the client sends the id from its
   * thread-detail API, not an RFC Message-ID). Tries the id directly as a JMAP
   * email id first (covers replying to received mail, or mail already sent via
   * JMAP); falls back to resolving it as one of OUR OWN local SoR row ids and
   * retrying with that row's providerMessageId. Degrade-clean: null when
   * unresolved (the composer then sends without perfect threading headers).
   */
  private async resolveReplyHeaders(
    mailbox: MailboxAccount | null,
    internalId: string,
    workspaceId: string,
    ucUid: string | null,
  ): Promise<{ messageIdHeader: string | null; references: string[] | null } | null> {
    if (!mailbox || mailbox.provider === 'external_imap') return null;
    const direct = await this.stalwart.getMessageHeaders(mailbox.emailAddress, internalId);
    if (direct) return direct;
    const row = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.emailMessage.findFirst({
        where: { id: internalId, workspaceId, mailboxAccountId: mailbox.id },
        select: { providerMessageId: true },
      }),
    );
    if (row?.providerMessageId) {
      return this.stalwart.getMessageHeaders(mailbox.emailAddress, row.providerMessageId);
    }
    return null;
  }

  /**
   * EO-STATE r2-1 (KIT ruling): the lock-vs-send-in-flight re-check, run
   * IMMEDIATELY before every transport hand-off (both callEngine sites). A
   * SHORT standalone transaction that takes the workspace row FOR SHARE and
   * returns its status — the provider call never runs inside a DB transaction.
   * The status-changing UPDATE (workspace-provisioning patch) takes the same
   * row FOR UPDATE, so a lock whose UPDATE committed before this read is
   * ALWAYS seen here, and a lock that begins after it waits behind the FOR
   * SHARE instead of slipping in mid-hand-off. Null = a legacy test double
   * without raw SQL (treated as active, same convention as the optional-chain
   * workspace reads above).
   */
  private async workspaceStatusForShare(workspaceId: string): Promise<string | null> {
    const raw = this.prisma as unknown as {
      $queryRaw?: (query: Prisma.Sql) => Promise<{ status: string }[]>;
    };
    // Legacy test doubles expose only the model/tx seams; treat them as active
    // (same convention as the optional-chain workspace reads in compose).
    if (typeof raw.$queryRaw !== 'function') return null;
    const rows = await raw.$queryRaw(
      Prisma.sql`SELECT status FROM "workspaces" WHERE id = ${workspaceId} FOR SHARE`,
    );
    return rows[0]?.status ?? null;
  }

  /**
   * EO-STATE r2-1: refuse a transport hand-off when the FOR SHARE re-check sees
   * a locked workspace. Throws the shared workspace-inactive 403 problem; the
   * caller leaves the message UNSENT with the workspace_inactive reason.
   */
  private assertWorkspaceActiveForHandoff(workspaceId: string, status: string): never {
    this.logger.log(
      `send hand-off blocked at transport door: workspace ${workspaceId} is ${status} (locked)`,
    );
    throw new ForbiddenException(
      workspaceInactiveProblem(
        workspaceId,
        status,
        'This workspace was locked before the message left; it was not sent.',
      ),
    );
  }

  private async callEngine(
    mailbox: MailboxAccount | null,
    req: SendReq,
  ): Promise<EngineSendResult> {
    if (mailbox && this.mailProvider.handles(mailbox)) {
      // EO-ATTACH-RETRY-1: READ the staged external attachment bytes WITHOUT
      // consuming the rows, and pass them inline to the provider, which folds
      // them into the Gmail MIME / Graph attachments array. The rows are
      // deleted only once the provider ACCEPTED the message (or the outcome is
      // unknown and the bytes may have left). A definite not-sent BEFORE the
      // hand-off (the credential-check 503, account_not_connected,
      // engine_unavailable) leaves every row, so the retry the approver is
      // offered can still send the mail WITH its files. A stale/foreign blob
      // id resolves to nothing and consumes nothing (the partial-lookup rule),
      // rather than sending a message that silently lost its file.
      const blobIds = [
        ...new Set(
          (req.attachments ?? [])
            .map((attachment) => attachment.blobId)
            .filter((id): id is string => !!id),
        ),
      ];
      const staged = await this.readOutboundAttachments(mailbox, blobIds);
      const stagedById = new Map(blobIds.map((id, index) => [id, staged[index]]));
      if (staged.length !== new Set(blobIds).size) {
        return {
          accepted: false,
          providerMessageId: null,
          threadId: req.inReplyToThreadId,
          lane: null,
          reason: 'attachment document is no longer readable; nothing was sent',
        };
      }
      const attachments = (req.attachments ?? []).map((attachment) => {
        const stored = attachment.blobId ? stagedById.get(attachment.blobId) : undefined;
        return stored
          ? {
              filename: stored.filename,
              mimeType: stored.mimeType,
              contentBase64: stored.contentBase64,
            }
          : {
              filename: attachment.name,
              mimeType: attachment.type,
              contentBase64: attachment.contentBase64 ?? '',
            };
      });
      const toList = req.toAddresses?.length ? req.toAddresses : [req.toAddress];
      let r: MailProviderSendResult;
      try {
        r = await this.mailProvider.send(mailbox, {
          ...(mailbox.provider === 'external_imap' && req.sendAuthorization
            ? { sendAuthorization: req.sendAuthorization }
            : {}),
          from: req.fromAddress,
          to: toList[0],
          toAddresses: toList,
          subject: req.subject,
          body: req.body,
          // cc/bcc/html ride the external lane too. They used to be dropped here
          // silently, which is data loss on its own and would additionally make an
          // approved draft send to fewer people than the approver was shown.
          // toAddresses is the full To list — Graph/Gmail used to take only `to`
          // (the first address), which silently dropped extra To recipients.
          bodyHtml: req.bodyHtml ?? null,
          cc: req.cc,
          bcc: req.bcc,
          inReplyToThreadId: req.inReplyToThreadId,
          attachments,
          outboundMessageId: req.headers?.find((h) => h.name === 'Message-ID')?.value,
        } as Parameters<MailProviderPort['send']>[1]);
      } catch (error) {
        // The credential-check 503 (EO-SEND-CREDS-NOTSENT-1) dies BEFORE any
        // hand-off: the mail provably never left, so the staged rows stay for
        // the retry. Every other throw means the bytes may already be in
        // flight: consume them so a blind retry cannot re-send them.
        if (!isMailboxCredentialsUnavailable(error)) {
          await this.consumeOutboundAttachments(mailbox, blobIds);
        }
        throw error;
      }
      // Consume-on-send for a send that ACCEPTED or may have left (unknown
      // outcome); a definite not-sent keeps the rows for the retry.
      if (r.accepted || r.reason === 'UNKNOWN_OUTCOME') {
        await this.consumeOutboundAttachments(mailbox, blobIds);
      }
      return {
        accepted: r.accepted,
        providerMessageId: r.providerMessageId,
        threadId: r.threadId,
        lane: r.accepted ? mailbox.provider : null,
        reason: r.reason,
        unknownOutcome: r.reason === 'UNKNOWN_OUTCOME',
      };
    }
    const engine = this.stalwart as unknown as {
      supportsInlineAttachments?: (
        transactional: boolean,
        attachments: SendReq['attachments'],
      ) => boolean;
    };
    const inlineAttachments =
      typeof engine.supportsInlineAttachments === 'function' &&
      engine.supportsInlineAttachments(req.transactional, req.attachments);
    const jamesAttachments = [] as {
      blobId?: string;
      name: string;
      type: string;
      contentBase64?: string;
    }[];
    for (const attachment of req.attachments ?? []) {
      if (attachment.blobId) {
        jamesAttachments.push({
          blobId: attachment.blobId,
          name: attachment.name,
          type: attachment.type,
        });
      } else if (attachment.contentBase64 && inlineAttachments) {
        jamesAttachments.push({
          name: attachment.name,
          type: attachment.type,
          contentBase64: attachment.contentBase64,
        });
      } else if (attachment.contentBase64) {
        const uploaded = await this.stalwart.uploadBlob(
          req.fromAddress,
          Buffer.from(attachment.contentBase64, 'base64'),
          attachment.type,
          attachment.name,
        );
        if (!uploaded) {
          return {
            accepted: false,
            providerMessageId: null,
            threadId: req.inReplyToThreadId,
            lane: null,
            reason: 'attachment_upload_failed',
          };
        }
        jamesAttachments.push({
          blobId: uploaded.blobId,
          name: attachment.name,
          type: attachment.type,
        });
      }
    }
    const r = await this.stalwart.send(
      req.fromAddress,
      {
        fromAddress: req.fromAddress,
        fromName: req.fromName,
        toAddress: req.toAddress,
        toAddresses: req.toAddresses,
        subject: req.subject,
        body: req.body,
        bodyHtml: req.bodyHtml ?? null,
        inReplyToThreadId: req.inReplyToThreadId,
        cc: req.cc,
        bcc: req.bcc,
        attachments: jamesAttachments,
        inReplyTo: req.inReplyTo,
        references: req.references,
        headers: req.headers,
      },
      req.transactional,
    );
    return {
      accepted: r.accepted,
      providerMessageId: r.providerMessageId,
      threadId: r.threadId,
      lane: r.lane,
      reason: r.reason ?? null,
      unknownOutcome:
        !r.accepted &&
        (r.reason === 'UNKNOWN_OUTCOME' ||
          r.reason?.includes('no response') === true ||
          (r.lane === 'james' && r.reason === 'james submission returned no id') ||
          (r.lane === 'postmark' &&
            !/^HTTP \d+$/.test(r.reason ?? '') &&
            !r.reason?.includes('not configured'))),
    };
  }

  /**
   * Persist a callEngine() result onto the SoR row (status SENT/FAILED + the
   * provider id + thread + sentAt). Runs inside the caller's SHORT post-send tx.
   * The row is already durable (recorded QUEUED before the send); this only
   * advances its status — so a slow send never risked rolling the row back.
   */
  private async stampSendResult(
    tx: WorkspaceTxClient,
    messageId: string,
    result: EngineSendResult,
  ) {
    const status = result.accepted
      ? EmailMessageStatus.SENT
      : result.unknownOutcome
        ? EmailMessageStatus.UNKNOWN_OUTCOME
        : EmailMessageStatus.FAILED;
    if (!result.accepted) {
      this.logger.warn(
        `message ${messageId} send NOT accepted by mail engine (lane=${result.lane ?? 'none'}): ${result.reason ?? 'unknown'}; recorded ${status}`,
      );
    }
    return tx.emailMessage.update({
      where: { id: messageId },
      data: {
        status,
        providerMessageId: result.providerMessageId,
        threadId: result.threadId ?? undefined,
        sentAt: result.accepted ? new Date() : null,
        sendFailureReason: result.accepted
          ? null
          : (result.reason ??
            (result.unknownOutcome ? 'UNKNOWN_OUTCOME' : 'Send was not accepted')),
      },
    });
  }

  /**
   * The mailbox a mailbox-less staged draft names by its own From address, or
   * null. NEVER the workspace default (which may be another member's HUMAN
   * mailbox): the approval fence then applies to whatever this returns.
   */
  private async mailboxByStagedFrom(
    tx: WorkspaceTxClient,
    workspaceId: string,
    fromAddress: string | null | undefined,
  ) {
    const wanted = normalizeAddress(fromAddress ?? '');
    if (!wanted) return null;
    const all = await tx.mailboxAccount.findMany({ where: { workspaceId, active: true } });
    return all.find((m) => normalizeAddress(m.emailAddress) === wanted) ?? null;
  }

  private async resolveUserByUcUid(tx: WorkspaceTxClient, ucUid: string | null) {
    if (!ucUid) return null;
    return tx.user.findFirst({
      where: {
        OR: [{ keycloakId: ucUid }, { id: ucUid }],
      },
    });
  }

  /**
   * Resolve a contact's deliverable address. Contact-Ops is the canonical
   * phonebook (federated), but Email-Ops doesn't store contacts; for the read
   * path we use the most recent outbound `toAddress` we recorded for this
   * contact as the address hint (a brand-new contact with no history yields null
   * and the live-thread lookup is skipped — degrade-clean).
   */
  private async contactAddress(
    tx: WorkspaceTxClient,
    workspaceId: string,
    contactId: string,
    mailboxIds?: string[],
  ): Promise<string | null> {
    const last = await tx.emailMessage.findFirst({
      where: {
        workspaceId,
        contactId,
        toAddress: { not: null },
        ...(mailboxIds ? { mailboxAccountId: { in: mailboxIds } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      select: { toAddress: true },
    });
    return last?.toAddress ?? null;
  }

  private addressEntries(addresses: string[]): { email: string; displayName: string | null }[] {
    return addresses
      .map((raw) => {
        const match = raw.match(/^\s*(?:"?([^"<]*)"?\s*)?<([^<>\s]+@[^<>\s]+)>\s*$/);
        const email = (match?.[2] ?? raw).trim().toLowerCase();
        const displayName = (match?.[1] ?? '').trim() || null;
        return { email, displayName };
      })
      .filter((p) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email));
  }

  private async rememberContactsFromMessages(
    tx: WorkspaceTxClient,
    workspaceId: string,
    mailboxId: string,
    mailboxAddress: string,
    messages: MessageView[],
  ): Promise<void> {
    const entries = messages.flatMap((m) => [
      ...(m.from ? [{ email: m.from.address, displayName: m.from.name }] : []),
      ...m.to.map((p) => ({ email: p.address, displayName: p.name })),
      ...(m.cc ?? []).map((p) => ({ email: p.address, displayName: p.name })),
    ]);
    await this.rememberContacts(tx, workspaceId, mailboxId, mailboxAddress, entries);
  }

  private async rememberContacts(
    tx: WorkspaceTxClient,
    workspaceId: string,
    mailboxId: string,
    mailboxAddress: string,
    entries: { email: string; displayName: string | null }[],
  ): Promise<void> {
    const own = mailboxAddress.trim().toLowerCase();
    const now = new Date();
    const byEmail = new Map<string, { email: string; displayName: string | null }>();
    for (const entry of entries) {
      const email = entry.email.trim().toLowerCase();
      if (!email || email === own || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
      const existing = byEmail.get(email);
      if (!existing || (!existing.displayName && entry.displayName)) {
        byEmail.set(email, { email, displayName: entry.displayName?.trim() || null });
      }
    }
    for (const entry of byEmail.values()) {
      await tx.mailContact.upsert({
        where: {
          workspaceId_mailboxAccountId_email: {
            workspaceId,
            mailboxAccountId: mailboxId,
            email: entry.email,
          },
        },
        create: {
          workspaceId,
          mailboxAccountId: mailboxId,
          email: entry.email,
          displayName: entry.displayName,
          lastSeenAt: now,
          frequency: 1,
        },
        update: {
          ...(entry.displayName ? { displayName: entry.displayName } : {}),
          lastSeenAt: now,
          frequency: { increment: 1 },
        },
      });
    }
  }

  /** StalwartMessageDetail -> the enriched MessageView wire shape (webmail-wave thread-detail). */
  private toDetailedMessageView(m: StalwartMessageDetail): MessageView {
    return {
      id: m.id,
      thread_id: m.threadId,
      from: m.from ? { address: m.from.address, name: m.from.name } : null,
      to: m.to.map((p) => ({ address: p.address, name: p.name })),
      subject: m.subject,
      sent_at: m.sentAt,
      preview: m.preview,
      direction: m.direction,
      cc: m.cc.map((p) => ({ address: p.address, name: p.name })),
      bcc: m.bcc.map((p) => ({ address: p.address, name: p.name })),
      html_body: m.htmlBody,
      text_body: m.textBody,
      message_id_header: m.messageIdHeader,
      references: m.references,
      is_unread: m.isUnread,
      flagged: m.flagged,
      attachments: m.attachments.map((a) => ({
        blob_id: a.blobId,
        name: a.name,
        type: a.type,
        size: a.size,
        cid: a.cid,
      })),
      ...(m.dsn !== undefined ? { dsn: m.dsn } : {}),
    };
  }

  private composeView(m: {
    id: string;
    standingApprovalId?: string | null;
    threadId: string | null;
    status: EmailMessageStatus;
    mode: EmailMode;
    externalSource: string | null;
    externalRef: string | null;
    createdAt: Date;
    fromAddress?: string | null;
    toAddress?: string | null;
    toAddresses?: string[];
    ccAddresses?: string[];
    bccAddresses?: string[];
    attachments?: unknown;
  }): MessageComposeView {
    const to = m.toAddresses?.length ? m.toAddresses : m.toAddress ? [m.toAddress] : [];
    return {
      id: m.id,
      ...(m.standingApprovalId ? { standing_approval_id: m.standingApprovalId } : {}),
      thread_id: m.threadId ?? null,
      status: this.statusWire(m.status),
      mode: this.modeWire(m.mode),
      external_source: m.externalSource ?? null,
      external_ref: m.externalRef ?? null,
      created_at: m.createdAt ? m.createdAt.toISOString() : null,
      to,
      cc: m.ccAddresses ?? [],
      bcc: m.bccAddresses ?? [],
      from_address: m.fromAddress ?? null,
      attachments: this.attachmentsMeta(m.attachments).map((attachment) => ({
        name: attachment.name,
        type: attachment.type,
        size: attachment.size ?? null,
      })),
    };
  }

  private redactAttachmentBytes(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((entry) => this.redactAttachmentBytes(entry));
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => key !== 'content_base64' && key !== 'contentBase64')
          .map(([key, entry]) => [key, this.redactAttachmentBytes(entry)]),
      );
    }
    return value;
  }

  private inboxView(
    it: {
      id: string;
      messageId: string | null;
      kind?: AgentInboxKind;
      approvalTier?: AgentInboxApprovalTier;
      approvalReason?: string | null;
      payload?: unknown;
      state: AgentInboxState;
      draftedBy: string | null;
      summary: string | null;
      reviewedByUcUid: string | null;
      reviewedAt: Date | null;
      reviewNote: string | null;
      bodySha256?: string | null;
      sentBodySha256?: string | null;
      editedBeforeSend?: boolean | null;
      factualCorrection?: boolean | null;
      // EO-APPROVAL-NOTE-1: the approver-only note staged with this draft.
      approvalNote?: string | null;
      createdAt: Date;
    },
    msg: {
      toAddress: string | null;
      fromAddress?: string | null;
      toAddresses?: string[];
      ccAddresses?: string[];
      bccAddresses?: string[];
      subject: string | null;
      body?: string | null;
      preview?: string | null;
      attachments?: unknown;
      inReplyToThreadId?: string | null;
      kitId?: string | null;
      standingApprovalId?: string | null;
      status?: EmailMessageStatus;
      sendFailureReason?: string | null;
    } | null,
    kit?: Pick<AgentSendKit, 'state' | 'expiresAt' | 'expiredFromState'> | null,
  ): AgentInboxView {
    const originalPayload = this.cleanupPayload(it.payload);
    const kitHold = kit ? this.agentSendKitHoldReason(kit) : null;
    const payload = kitHold
      ? this.payloadWithKitHoldReason(originalPayload, kitHold)
      : originalPayload;
    const isCleanup = it.kind === AgentInboxKind.CLEANUP;
    const toAddresses = isCleanup
      ? []
      : msg?.toAddresses?.length
        ? msg.toAddresses
        : msg?.toAddress
          ? [msg.toAddress]
          : [];
    return {
      id: it.id,
      message_id: it.messageId,
      message_status: msg?.status?.toLowerCase() ?? null,
      send_failure_reason: msg?.sendFailureReason ?? null,
      kind: it.kind ?? 'EMAIL',
      approval_tier: (it.approvalTier ?? AgentInboxApprovalTier.MAILBOX_OWNER).toLowerCase() as
        | 'owner_admin'
        | 'mailbox_owner',
      approval_reason: it.approvalReason ?? null,
      state: it.state.toLowerCase(),
      drafted_by: it.draftedBy ?? null,
      summary: it.summary ?? (isCleanup ? this.cleanupSummary(payload) : null),
      to_address: isCleanup ? null : (msg?.toAddress ?? null),
      to_addresses: toAddresses,
      cc: isCleanup ? [] : (msg?.ccAddresses ?? []),
      bcc: isCleanup ? [] : (msg?.bccAddresses ?? []),
      from_address: isCleanup ? null : (msg?.fromAddress ?? null),
      subject: isCleanup ? this.cleanupSubject(payload) : (msg?.subject ?? null),
      body_preview: isCleanup
        ? this.cleanupBodyPreview(payload)
        : msg
          ? (msg.preview ?? this.snippet(msg.body))
          : null,
      // Legacy rows have no immutable baseline; never infer one from the
      // mutable staged message body. Their edit evidence remains unknown.
      body_sha256: it.bodySha256 ?? null,
      sent_body_sha256: it.sentBodySha256 ?? null,
      edited_before_send: it.editedBeforeSend ?? null,
      factual_correction: it.factualCorrection ?? null,
      thread_id: isCleanup ? null : (msg?.inReplyToThreadId ?? null),
      kit_id: isCleanup ? null : (msg?.kitId ?? null),
      ...(!isCleanup && msg?.standingApprovalId
        ? { standing_approval_id: msg.standingApprovalId }
        : {}),
      attachments: isCleanup
        ? []
        : this.attachmentsMeta(msg?.attachments).map((a) => ({
            name: a.name ?? 'attachment',
            type: a.type ?? null,
            size: a.size ?? null,
          })),
      sends_at: this.readSendAt(it.payload),
      reviewed_by_uc_uid: it.reviewedByUcUid ?? null,
      reviewed_at: it.reviewedAt ? it.reviewedAt.toISOString() : null,
      review_note: it.reviewNote ?? null,
      // EO-APPROVAL-NOTE-1: the approver-only note staged with this draft.
      // Plain text on the wire; the approval UI must render it as text, never HTML.
      approval_note: it.approvalNote ?? null,
      created_at: it.createdAt ? it.createdAt.toISOString() : null,
      // Wave 7: EMAIL items now carry payload too (payload.policy — why the
      // gate held the send). Additive: pre-wave EMAIL items had a null payload
      // in the DB, so they keep rendering null here.
      payload:
        isCleanup || kitHold || (it.payload && typeof it.payload === 'object')
          ? (this.redactAttachmentBytes(payload) as Record<string, unknown>)
          : null,
    };
  }

  private agentSendKitHoldReason(
    kit: Pick<AgentSendKit, 'state' | 'expiresAt' | 'expiredFromState'>,
  ): { code: string; message: string } | null {
    const state = this.sendKitState(kit, new Date());
    const reason =
      state === AgentSendKitState.EXPIRED
        ? 'kit_expired'
        : state === AgentSendKitState.RETURNED
          ? 'kit_returned'
          : state === AgentSendKitState.SUPERSEDED
            ? 'kit_superseded'
            : state === AgentSendKitState.REJECTED
              ? 'kit_rejected'
              : state === AgentSendKitState.PROPOSED
                ? 'kit_not_approved'
                : null;
    return reason ? { code: reason, message: AGENT_SEND_KIT_REASON_MESSAGES[reason] } : null;
  }

  private payloadWithKitHoldReason(
    payload: Record<string, unknown>,
    reason: { code: string; message: string },
  ): Record<string, unknown> {
    const rawPolicy = payload.policy;
    const existingReasons =
      rawPolicy && typeof rawPolicy === 'object' && !Array.isArray(rawPolicy)
        ? Array.isArray((rawPolicy as Record<string, unknown>).reasons)
          ? ((rawPolicy as Record<string, unknown>).reasons as unknown[]).filter(
              (value): value is { code?: unknown; message?: unknown } =>
                !!value && typeof value === 'object' && !Array.isArray(value),
            )
          : []
        : [];
    const reasons = [
      reason,
      ...existingReasons
        .filter((value) => value.code !== reason.code)
        .map((value) => ({
          code: typeof value.code === 'string' ? value.code : 'hold',
          message: typeof value.message === 'string' ? value.message : 'The draft is held.',
        })),
    ];
    return {
      ...payload,
      policy: { decision: 'hold', reasons },
    };
  }

  private readSendAt(payload: unknown): string | null {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const value = (payload as Record<string, unknown>).sends_at;
    return typeof value === 'string' ? value : null;
  }

  private snippet(body: string | null | undefined): string | null {
    if (!body) return null;
    const flat = body.replace(/\s+/g, ' ').trim();
    return flat.length > 140 ? `${flat.slice(0, 137)}…` : flat;
  }

  private summary(
    subject: string | null | undefined,
    to: string | null | undefined,
    extras?: { toAddresses?: string[]; cc?: string[]; bcc?: string[] },
  ): string {
    const s = subject?.trim() || '(no subject)';
    const tos = extras?.toAddresses?.length ? extras.toAddresses : to ? [to] : [];
    const bits: string[] = [];
    if (tos.length) bits.push(tos.join(', '));
    if (extras?.cc?.length) bits.push(`cc ${extras.cc.join(', ')}`);
    if (extras?.bcc?.length) bits.push(`bcc ${extras.bcc.join(', ')}`);
    return bits.length ? `${s} → ${bits.join('; ')}` : s;
  }

  private cleanupPayload(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  private nativeUnsubscribeTargets(payload: Record<string, unknown>): NativeUnsubscribeTarget[] {
    const raw = payload.unsubscribe_targets;
    if (!Array.isArray(raw)) return [];
    return raw.filter((value): value is NativeUnsubscribeTarget => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const target = value as Record<string, unknown>;
      return (
        typeof target.thread_id === 'string' &&
        typeof target.message_id === 'string' &&
        typeof target.mailbox === 'string' &&
        (typeof target.one_click_url === 'string' || typeof target.mailto === 'string')
      );
    });
  }

  /** Threads targeted by a NATIVE bulk-triage cleanup payload (else null). */
  private nativeCleanupThreadIds(payload: Record<string, unknown>): string[] | null {
    if (payload.native !== true) return null;
    const ids = payload.thread_ids;
    return Array.isArray(ids) ? ids.map((t) => String(t)).filter(Boolean) : [];
  }

  private cleanupSummary(payload: Record<string, unknown>): string | null {
    const nativeIds = this.nativeCleanupThreadIds(payload);
    if (nativeIds) {
      if (String(payload.action ?? '').toUpperCase() === 'UNSUBSCRIBE') {
        return `Unsubscribe ${nativeIds.length} thread${nativeIds.length === 1 ? '' : 's'} in your inbox`;
      }
      const verb = payload.action === MessageDisposition.TRASH ? 'Move to Trash' : 'Archive';
      return `${verb} ${nativeIds.length} thread${nativeIds.length === 1 ? '' : 's'} in your inbox`;
    }
    const action = typeof payload.action === 'string' ? payload.action : 'cleanup';
    const provider = typeof payload.provider === 'string' ? payload.provider : '';
    const count = Array.isArray((payload.plan as Record<string, unknown> | undefined)?.safe)
      ? ((payload.plan as Record<string, unknown>).safe as unknown[]).length
      : 0;
    return `${action}${provider ? ` on ${provider}` : ''}${count ? ` (${count} safe)` : ''}`;
  }

  private cleanupSubject(payload: Record<string, unknown>): string | null {
    if (this.nativeCleanupThreadIds(payload)) {
      if (String(payload.action ?? '').toUpperCase() === 'UNSUBSCRIBE')
        return 'Unsubscribe threads';
      return payload.action === MessageDisposition.TRASH ? 'Trash threads' : 'Archive threads';
    }
    const action = typeof payload.action === 'string' ? payload.action : 'Cleanup';
    return `${action[0]?.toUpperCase() ?? 'C'}${action.slice(1)} request`;
  }

  private cleanupBodyPreview(payload: Record<string, unknown>): string | null {
    const nativeIds = this.nativeCleanupThreadIds(payload);
    if (nativeIds) {
      if (String(payload.action ?? '').toUpperCase() === 'UNSUBSCRIBE') {
        return `${nativeIds.length} thread${nativeIds.length === 1 ? '' : 's'} will use their advertised unsubscribe target in your James mailbox on approval.`;
      }
      const verb = payload.action === MessageDisposition.TRASH ? 'trashed' : 'archived';
      return `${nativeIds.length} thread${nativeIds.length === 1 ? '' : 's'} will be ${verb} in your James mailbox on approval.`;
    }
    const plan =
      payload.plan && typeof payload.plan === 'object'
        ? (payload.plan as Record<string, unknown>)
        : null;
    const safe = Array.isArray(plan?.safe) ? (plan?.safe as Array<Record<string, unknown>>) : [];
    const protectedCount = Array.isArray(plan?.protected)
      ? (plan?.protected as unknown[]).length
      : 0;
    return `${safe.length} safe · ${protectedCount} protected`;
  }

  /** Surfaced for a future REST seam / tests that want a Prisma type alias. */
  static readonly _txType: Prisma.TransactionClient | undefined = undefined;
}

/** Cheap equality of a supplied rule map and a stored JSON rule map (count first). */
function placeholderRulesEqual(supplied: unknown, stored: unknown): boolean {
  if (!supplied || !stored || typeof supplied !== 'object' || typeof stored !== 'object') {
    return false;
  }
  const a = supplied as Record<string, unknown>;
  const b = stored as Record<string, unknown>;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k]);
}
