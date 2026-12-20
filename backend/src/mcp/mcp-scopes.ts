import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { checkPat, PatRecord, PatScope } from '../auth/pat-scope';

/** Every MCP tool has one required PAT scope; JWT callers bypass this map. */
export const MCP_TOOL_SCOPES = {
  health: 'mail:read',
  list_my_workspaces: 'mail:read',
  email_ops_health: 'mail:read',
  list_agents: 'mail:read',
  pause_agent: 'admin:provision',
  resume_agent: 'admin:provision',
  provision_mailbox: 'admin:provision',
  provision_agent: 'admin:provision',
  set_disposition: 'mail:write',
  set_sender_policy: 'mail:write',
  list_threads_with_contact: 'mail:read',
  list_thread_messages: 'mail:read',
  // compose_email spans TWO privilege levels. The static scope here is the
  // FLOOR (staging a draft = writing mail); sending additionally requires
  // 'agent-inbox:approve', enforced per-call in EmailOpsTools.composeEmail via
  // enforceExtraScope. Requiring approve for BOTH modes forced every
  // draft-only agent to hold send authority just to use the approval queue —
  // which inverted the agent inbox from a choke point into a formality.
  compose_email: 'mail:write',
  list_threads: 'mail:read',
  get_thread: 'mail:read',
  get_attachment: 'mail:read',
  search_mail: 'mail:read',
  set_read: 'mail:write',
  bulk_disposition: 'mail:write',
  list_folders: 'mail:read',
  create_folder: 'mail:write',
  rename_folder: 'mail:write',
  delete_folder: 'mail:write',
  move_to_folder: 'mail:write',
  snooze_thread: 'mail:write',
  unsnooze_thread: 'mail:write',
  list_snoozed: 'mail:read',
  schedule_send: 'agent-inbox:approve',
  cancel_scheduled_send: 'mail:write',
  list_scheduled_sends: 'mail:read',
  list_agent_mailboxes: 'mail:read',
  get_agent_mailbox: 'mail:read',
  list_mail_rules: 'mail:read',
  create_mail_rule: 'mail:write',
  update_mail_rule: 'mail:write',
  delete_mail_rule: 'mail:write',
  list_connected_accounts: 'mail:read',
  get_inbox_stats: 'cleaner:run',
  analyze_inbox: 'cleaner:run',
  plan_cleanup: 'cleaner:run',
  clean_trash: 'cleaner:run',
  clean_delete: 'cleaner:run',
  organize_messages: 'cleaner:run',
  unsubscribe_sender: 'cleaner:run',
  undo_batch: 'cleaner:run',
  list_agent_inbox: 'agent-inbox:read',
  approve_agent_inbox_item: 'agent-inbox:approve',
  bulk_approve_agent_inbox_items: 'agent-inbox:approve',
  reject_agent_inbox_item: 'agent-inbox:approve',
  // An application takes back, or reads, the draft IT staged. Both act only on
  // the caller's own staged drafts, so they cost what staging costs (mail:write)
  // and never the reviewer's agent-inbox:approve: the inbox withholds that from
  // the application that drafts.
  withdraw_agent_inbox_draft: 'mail:write',
  get_agent_inbox_draft: 'mail:write',
  propose_send_kit: 'mail:write',
  list_send_kits: 'agent-inbox:read',
  get_send_kit: 'agent-inbox:read',
  request_standing_approval: 'agent-inbox:approve',
  list_standing_approvals: 'agent-inbox:read',
  approve_standing_approval: 'agent-inbox:approve',
  revoke_standing_approval: 'agent-inbox:approve',
  approve_send_kit: 'agent-inbox:approve',
  reject_send_kit: 'agent-inbox:approve',
  return_send_kit_to_agent: 'agent-inbox:approve',
  list_trusted_correspondents: 'mail:read',
  trust_correspondent: 'mail:write',
  untrust_correspondent: 'mail:write',
  list_suppressed_recipients: 'mail:read',
  suppress_recipient: 'mail:write',
  sweep_hard_bounces: 'mail:write',
  list_mail_domains: 'mail:read',
  get_mail_domain_verification: 'mail:read',
  list_mail_accounts: 'mail:read',
  ensure_mail_domain: 'admin:provision',
  remove_mail_domain: 'admin:provision',
  set_mailbox_quota: 'admin:provision',
  remove_mailbox_engine: 'admin:provision',
  ui_navigate: 'ui:control',
  ui_open_thread: 'ui:control',
  ui_compose: 'ui:control',
  ui_switch_space: 'ui:control',
  ui_notify: 'ui:control',
  list_calendars: 'mail:read',
  list_events: 'mail:read',
  find_free_time: 'mail:read',
  create_event: 'mail:write',
  update_event: 'mail:write',
  cancel_event: 'mail:write',
} as const satisfies Record<string, PatScope>;

export type McpToolName = keyof typeof MCP_TOOL_SCOPES;

/**
 * EO-STATE-2: the read scopes. A tool whose MCP_TOOL_SCOPES entry is one of
 * these only reads, so a locked (suspended / archived / deleting) workspace
 * still serves it: an operator must be able to see what is there to explain
 * the lock.
 */
export const MCP_READ_SCOPES: ReadonlySet<PatScope> = new Set<PatScope>([
  'mail:read',
  'agent-inbox:read',
]);

/**
 * EO-STATE-2: tools that keep working in a LOCKED workspace even though their
 * scope is not a read scope. Stopping things must never be blocked by the lock,
 * and a read-only preview is not a write to the mail stream:
 *   - pause_agent: freeze the agent fleet (the opposite of sending).
 *   - reject_agent_inbox_item: decline a queued draft (never sends).
 *   - cancel_scheduled_send: stop a pending send.
 *   - get_inbox_stats / analyze_inbox / plan_cleanup: cleaner:run scope but
 *     read-only previews (cleaner-engine analysis, no mutation).
 *   - get_agent_inbox_draft: EO-STATE r2-3: a pure READ of a draft this caller
 *     staged. Its PAT scope stays mail:write (reading your own draft still
 *     costs what staging it cost); only the workspace-WRITE gate is lifted, so
 *     an application can still check its draft's fate while the workspace is
 *     locked.
 */
export const MCP_LOCK_EXEMPT_TOOLS: ReadonlySet<McpToolName> = new Set<McpToolName>([
  'pause_agent',
  'reject_agent_inbox_item',
  'cancel_scheduled_send',
  'get_inbox_stats',
  'analyze_inbox',
  'plan_cleanup',
  'get_agent_inbox_draft',
]);

/**
 * EO-STATE-2: true for a tool that WRITES in the workspace it acts in, so the
 * MCP dispatch must assert the workspace is writable before running it. Reads
 * (MCP_READ_SCOPES) and the stop/preview tools (MCP_LOCK_EXEMPT_TOOLS) are not
 * writes.
 */
export function isMcpWriteTool(name: McpToolName): boolean {
  return !MCP_READ_SCOPES.has(MCP_TOOL_SCOPES[name]) && !MCP_LOCK_EXEMPT_TOOLS.has(name);
}

export interface PatTaggedIdentity {
  __patAuth?: PatRecord;
}

/**
 * EO-ROLE-FLOOR-1: the MCP tools that MUTATE mail (send, draft, move, flags,
 * folders, rules, triage/sender-policy, trusted correspondents, snooze,
 * schedule) plus the seven EO-MCP-CLEANER-FLOOR-1 cleaner tools (plan_cleanup,
 * analyze_inbox, clean_trash, clean_delete, organize_messages,
 * unsubscribe_sender, undo_batch). A HUMAN session or a PAT holder acting
 * through these must hold the workspace's MEMBER floor, exactly like the REST
 * routes decorated with @RequireWorkspaceRole(WorkspaceRole.MEMBER). An
 * AGENT-originated principal (client credentials / federation, no PAT) keeps
 * its current path: mode=draft stages into the agent inbox for a human
 * approver; that flow and resolveSendMailbox are deliberately untouched here.
 * analyze_inbox and plan_cleanup are read-only previews held to the MEMBER
 * floor to match the REST cleaner routes, which require MEMBER even for
 * analyze / plan.
 * EO-WRITEGATE-FIX-1 (EW-3): the three calendar event tools (create_event,
 * update_event, cancel_event) join the set. REST floored calendar/event writes
 * to MEMBER (EO-VIEWER-WRITE-FIX-1 F-2) but over MCP an ACTIVE VIEWER human/PAT
 * still reached them — with approved=true they wrote the calendar backend
 * directly. Same MEMBER floor now, same fixed 403; agent-originated principals
 * keep the draft-staging path.
 */
export const MCP_MAIL_MUTATING_TOOLS: ReadonlySet<McpToolName> = new Set<McpToolName>([
  'compose_email',
  'set_disposition',
  'set_sender_policy',
  'set_read',
  'bulk_disposition',
  'create_folder',
  'rename_folder',
  'delete_folder',
  'move_to_folder',
  'snooze_thread',
  'unsnooze_thread',
  'schedule_send',
  'cancel_scheduled_send',
  'create_mail_rule',
  'update_mail_rule',
  'delete_mail_rule',
  'trust_correspondent',
  'untrust_correspondent',
  // EO-ROLE-FLOOR-1 send-back B3: staging a send kit or a standing-approval
  // request is a mail-campaign write; a VIEWER human/PAT is refused the same
  // fixed 403. Agent-originated principals keep the agent-inbox path.
  'propose_send_kit',
  'request_standing_approval',
  // EO-MCP-CLEANER-FLOOR-1: the seven cleaner tools. REST has required an
  // ACTIVE MEMBER on every cleaner route since EO-VIEWER-WRITE-FIX-1 (PR 238:
  // @RequireWorkspaceRole(MEMBER) on analyze / cleanup/plan / cleanup/execute /
  // organize / unsubscribe / undo); over MCP an ACTIVE VIEWER could still do
  // what REST refused. Same MEMBER floor now, same fixed 403. Agent-originated
  // principals keep the agent-inbox staging path (isAgentOriginatedMcpPrincipal
  // is checked before the floor), and analyze_inbox / plan_cleanup stay
  // lock-exempt previews in MCP_LOCK_EXEMPT_TOOLS: the two sets gate different
  // things (workspace lifecycle vs. caller role).
  'plan_cleanup',
  'analyze_inbox',
  'clean_trash',
  'clean_delete',
  'organize_messages',
  'unsubscribe_sender',
  'undo_batch',
  // EO-WRITEGATE-FIX-1 EW-3: the calendar event writes. REST has required an
  // ACTIVE MEMBER on POST/PATCH/DELETE calendar events since
  // EO-VIEWER-WRITE-FIX-1 (F-2); over MCP a VIEWER human/PAT still wrote the
  // calendar backend directly with approved=true (calendar.tools.ts). Same
  // fixed 403; agent-originated principals keep the NOTICE-draft staging path.
  'create_event',
  'update_event',
  'cancel_event',
]);

/**
 * True for a machine principal that reached MCP WITHOUT a personal access
 * token: a federation actor/auth or an OAuth client-credentials call. Those
 * keep the agent-inbox autonomy path. A PAT always returns false: the token is
 * a person's credential and its OWNER's workspace role decides (the PAT scopes
 * in enforceMcpToolScope stay the additional fence).
 */
export function isAgentOriginatedMcpPrincipal(user: object | null | undefined): boolean {
  if (!user) return false;
  const identity = user as PatTaggedIdentity & {
    __isFederationActor?: unknown;
    __isFederationAuth?: unknown;
    __clientId?: unknown;
  };
  if (identity.__patAuth) return false;
  return !!(
    identity.__isFederationActor ||
    identity.__isFederationAuth ||
    (typeof identity.__clientId === 'string' && identity.__clientId.trim() !== '')
  );
}

/** Single PAT authorization decision used by the MCP registration wrapper. */
export function enforceMcpToolScope(
  identity: PatTaggedIdentity,
  toolName: McpToolName,
  nowIso = new Date().toISOString(),
): void {
  const pat = identity.__patAuth;
  if (!pat) {
    return;
  }

  const required = MCP_TOOL_SCOPES[toolName];
  const decision = checkPat(pat, required, nowIso);
  if (decision.ok) {
    return;
  }

  if (decision.reason === 'missing-scope') {
    throw new ForbiddenException({
      statusCode: 403,
      error: 'Forbidden',
      reason: decision.reason,
      message: `Personal access token requires scope ${required}`,
    });
  }

  throw new UnauthorizedException({
    statusCode: 401,
    error: 'Unauthorized',
    reason: decision.reason,
    message: `Personal access token ${decision.reason}`,
  });
}

/**
 * Enforce an ADDITIONAL scope for one call shape, on top of the tool's static
 * scope from MCP_TOOL_SCOPES.
 *
 * Exists for tools that legitimately span two privilege levels — today only
 * compose_email, where mode='draft' merely stages into the approval queue
 * (mail:write) but mode='send' puts mail on the wire (agent-inbox:approve).
 * JWT callers bypass PAT scoping here exactly as they do in enforceMcpToolScope.
 */
export function enforceExtraScope(
  identity: PatTaggedIdentity,
  required: PatScope,
  context: string,
  nowIso = new Date().toISOString(),
): void {
  const pat = identity.__patAuth;
  if (!pat) {
    return;
  }

  const decision = checkPat(pat, required, nowIso);
  if (decision.ok) {
    return;
  }

  if (decision.reason === 'missing-scope') {
    throw new ForbiddenException({
      statusCode: 403,
      error: 'Forbidden',
      reason: decision.reason,
      message: `Personal access token requires scope ${required} for ${context}`,
    });
  }

  throw new UnauthorizedException({
    statusCode: 401,
    error: 'Unauthorized',
    reason: decision.reason,
    message: `Personal access token ${decision.reason}`,
  });
}
