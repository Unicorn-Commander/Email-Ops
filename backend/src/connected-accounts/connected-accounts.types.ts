export type ConnectedProvider = 'gmail' | 'microsoft';

export type CleanupMode = 'trash' | 'delete' | 'archive_purge';
export type CleanupWriteMode = CleanupMode | 'archive' | 'label' | 'unsubscribe' | 'undo';

export interface EngineMessageSummary {
  id: string;
  thread_id?: string | null;
  subject?: string | null;
  sender?: string | null;
  recipient?: string | null;
  date?: string | null;
  snippet?: string | null;
  labels?: string[] | null;
  is_read?: boolean;
  is_starred?: boolean | null;
  has_attachments?: boolean;
  // null is a documented wire value: the engine sends Python None for
  // size-unknown rows (Graph $search omits the size extended property).
  size_bytes?: number | null;
  internal_date?: number | null;
  headers?: Record<string, string>;
  raw_data?: unknown;
  [key: string]: unknown;
}

export interface EngineListMessagesResult {
  messages: EngineMessageSummary[];
  next_token?: string | null;
}

export interface EngineBackupManifest {
  version: string;
  created_at: string;
  query: string;
  total_messages: number;
  errors: number;
  path: string;
  provider: string;
}

export interface EngineArchiveRef {
  bucket: string;
  key: string;
  format: string;
  total_messages: number;
  bytes: number;
  content_bytes?: number;
  sha256: string;
  created_at: string;
}

export interface EngineArchiveVerifyResult {
  success: boolean;
  total_messages: number;
  bytes: number;
  sha256?: string;
  message: string;
}

export interface EngineArchiveRestoreResult {
  restored: number;
  failed: Array<{ id?: string; error?: string }> | number;
}

export interface CleanupPlanMessageView {
  id: string;
  sender: string | null;
  subject: string | null;
  date: string | null;
  size_bytes: number;
  starred: boolean;
  labels: string[];
  protected: boolean;
  reason: string | null;
}

export interface CleanupPlanCounts {
  reviewed: number;
  safe: number;
  protected: number;
}

export interface CleanupPlanResult {
  provider: ConnectedProvider;
  criteria: Record<string, unknown>;
  counts: CleanupPlanCounts;
  freesBytes: number;
  protected: CleanupPlanMessageView[];
  safe: CleanupPlanMessageView[];
  backup_query: string;
}

export interface CleanupExecutionBackupRef {
  path: string;
  verified: boolean;
  created_at: string | null;
  total_messages: number;
  bucket?: string;
  key?: string;
  bytes?: number;
  sha256?: string;
  expires_at?: string | null;
  retained?: boolean;
  download_url?: string | null;
}

export interface CleanupExecutionResult {
  ok: boolean;
  provider: ConnectedProvider;
  mode: CleanupWriteMode;
  batch_id: string;
  action: string;
  plan: CleanupPlanResult;
  result: {
    completed: number;
    failed: number;
    bytes_freed: number;
    total_attempted: number;
  };
  backup_ref?: CleanupExecutionBackupRef | null;
  status: 'completed' | 'pending' | 'rejected' | 'failed' | 'undone';
  staged?: boolean;
  staged_item_id?: string | null;
  reason?: string | null;
  /** Per-sender unsubscribe outcomes (never a blanket success). */
  unsubscribe_results?: EngineUnsubscribeSenderResult[];
}

export interface CleanupBatchView {
  id: string;
  provider: ConnectedProvider;
  action: string;
  mode: CleanupWriteMode;
  state: string;
  summary: string;
  params: string;
  result: string;
  backup_ref: string | null;
  archive_bucket?: string | null;
  archive_key?: string | null;
  archive_bytes?: number | null;
  archive_sha256?: string | null;
  archive_expires_at?: string | null;
  archive_retained?: boolean;
  restored_at?: string | null;
  undoable: boolean;
  created_at: string;
  updated_at: string;
}

export interface EngineInboxStats {
  total_messages: number;
  total_threads: number;
  unread_count: number;
  promotional_count: number;
  social_count: number;
  storage_used_bytes: number;
  storage_limit_bytes?: number;
  [key: string]: unknown;
}

/**
 * EO-REFRESH-RECONNECT-2 (send-back P1-1): the closed repair word for a stamped
 * mailbox. 'sign_in' = a fresh sign-in can help (reasons no_session /
 * grant_denied, or any reason the sweep could not name); 'relink' = the
 * provider link itself is gone (reason not_linked), so the mailbox has to be
 * connected again and a plain sign-in cannot heal it.
 */
export type NeedsReconnectWord = 'sign_in' | 'relink';

export interface LinkedAccountView {
  provider: ConnectedProvider;
  linked: boolean;
  /**
   * EO-REFRESH-RECONNECT-2: repair word when the CALLER owns at least one
   * ACTIVE mailbox of this provider whose stored sign-in is gone
   * (needsReconnectAt stamped by the inbound sweep), in a workspace where the
   * CALLER is an ACTIVE member (send-back P3-3). Matched by owner key only,
   * exactly like AuthService.clearNeedsReconnectForUser: one closed word per
   * provider leaves the server, never a raw reason code, mailbox id, address
   * or workspace name. false = nothing stamped (or the broker now answers this
   * provider live: the link finished, the stamp was cleared at once, the row
   * is healthy immediately). null means this read failed; the rest of the
   * answer stays as today. Nothing on main returned this field before the
   * word, so the word is its first shipped form (no boolean client exists).
   */
  needsReconnect: NeedsReconnectWord | false | null;
}

export interface ConnectedAccountsListResult {
  accounts: LinkedAccountView[];
}

/** In-app disconnect. Never includes a token, secret, or mailbox credential. */
export interface DisconnectProviderResult {
  provider: ConnectedProvider;
  status: 'disconnected';
  broker: 'unlinked' | 'already_absent';
  mailboxes_deactivated: number;
  refresh_token_cleared: boolean;
}

export interface ProviderUnavailableResult {
  available: false;
  provider: ConnectedProvider;
  reason: string;
}

export interface ProviderInboxStatsResult {
  available: true;
  provider: ConnectedProvider;
  stats: EngineInboxStats;
}

export interface ProviderAnalysisResult {
  available: true;
  provider: ConnectedProvider;
  analysis: Record<string, unknown>;
}

export type ConnectedAccountsStatsResult = ProviderUnavailableResult | ProviderInboxStatsResult;
export type ConnectedAccountsAnalysisResult = ProviderUnavailableResult | ProviderAnalysisResult;

// ── Unified-inbox client verbs (the cleaner-engine /mail/* routes) ──
// Raw engine shapes for listing inbox THREADS, reading a full thread, and
// SENDING via an external Gmail/M365 account. The MailProviderPort maps these to
// the federation ThreadView/MessageView wire shapes.

export interface EngineMailParticipant {
  address: string;
  name: string | null;
}

export interface EngineMailThread {
  id: string;
  subject: string | null;
  participants: EngineMailParticipant[];
  last_message_at: string | null;
  last_snippet: string | null;
  message_count: number;
  unread: boolean;
  /** Any message in the thread starred (Gmail STARRED) / flagged (Graph). */
  flagged?: boolean;
}

export type EngineMailReadStatus =
  | 'ok'
  | 'engine_not_configured'
  | 'engine_unreachable'
  | 'provider_auth_failed'
  | 'provider_error';

export interface EngineMailThreadsResult {
  threads: EngineMailThread[];
  /** Opaque provider cursor for the next page (Gmail pageToken / Graph nextLink). */
  next_page_token?: string | null;
  /** True only when next_page_token is present — never inferred from result length. */
  has_more?: boolean;
  /** False when the provider refused the search rather than returning unfiltered mail. */
  search_supported?: boolean;
  reason?: string | null;
  /**
   * Additive empty-vs-unavailable discriminator. Absent/`ok` = the read
   * completed. Never carries tokens or provider error bodies.
   */
  status?: EngineMailReadStatus;
}

/** Per-sender result of an RFC 2369 / RFC 8058 unsubscribe attempt. */
export type UnsubscribeSenderStatus = 'unsubscribed' | 'link_returned' | 'unavailable' | 'failed';

export interface EngineUnsubscribeSenderResult {
  sender: string;
  status: UnsubscribeSenderStatus;
  method?: string | null;
  url?: string | null;
  detail?: string | null;
  message_id?: string | null;
}

export interface EngineUnsubscribeResult {
  results: EngineUnsubscribeSenderResult[];
}

export interface EngineMailAttachment {
  id: string;
  filename?: string | null;
  mime_type?: string | null;
  size?: number;
  is_inline?: boolean;
  cid?: string | null;
}

export interface EngineMailMessage {
  id: string;
  thread_id: string;
  from: EngineMailParticipant | null;
  to: EngineMailParticipant[];
  subject: string | null;
  sent_at: string | null;
  preview: string | null;
  direction: 'received' | 'sent' | 'draft';
  // Full bodies for the /mail reader on the user's OWN connected mailbox.
  // Populated by the engine's get_thread (reader path); the cleaner analysis
  // path never sets these. Absent/null when the provider returned metadata only.
  body_text?: string | null;
  body_html?: string | null;
  // Attachment metadata (no bytes) — bytes fetched on demand via getMailAttachment.
  attachments?: EngineMailAttachment[];
}

/** One newly-arrived inbound message (poll-inbound), for classification + rules. */
export interface EngineInboundMessage {
  thread_id: string;
  from_address?: string | null;
  to_addresses?: string[];
  subject?: string | null;
  received_at: string;
  agent_autoreply?: boolean;
}

/** Result of an external inbox delta poll (mirrors the sovereign InboundPollResult). */
export interface EngineInboundPollResult {
  cursor: string | null;
  new_messages: EngineInboundMessage[];
}

/** Bytes of one attachment, fetched on demand for the reader. */
export interface EngineMailAttachmentBytes {
  found: boolean;
  content_base64?: string;
  mime_type?: string | null;
  filename?: string | null;
  size?: number;
}

export interface EngineMailThreadResult {
  messages: EngineMailMessage[];
  /** Additive empty-vs-unavailable discriminator. See EngineMailThreadsResult. */
  status?: EngineMailReadStatus;
}

export interface EngineMailSendResult {
  accepted: boolean;
  provider_message_id: string | null;
  thread_id: string | null;
  reason: string | null;
}

/**
 * Result of creating a REAL draft in the external provider's Drafts folder.
 * A draft SENDS NOTHING — it is the review copy the human sees in their own
 * Outlook/Gmail while the agent-inbox item waits for approval.
 *
 * `created:false` + `reason` is the honest degrade (provider unusable, provider
 * has no draft lane, Graph refused). The caller must never report a mirror it
 * did not actually create.
 */
export interface EngineMailDraftResult {
  created: boolean;
  draft_id: string | null;
  thread_id: string | null;
  web_link: string | null;
  reason: string | null;
}

/**
 * Result of a thread-level TRIAGE verb (archive / trash / spam / inbox-restore /
 * read) applied in the REAL external mailbox; `moved` = messages the batch
 * touched. `ok:false` is the engine's degrade-clean answer (unusable provider /
 * provider error) — never an HTTP error.
 */
export interface EngineMailThreadActionResult {
  ok: boolean;
  moved: number;
}

/** The client mail folders the unified inbox can request from a provider. */
export type EngineMailFolder = 'inbox' | 'archive' | 'spam' | 'trash' | 'sent' | 'drafts';

/** The authenticated account's own profile (the AUTHORITATIVE linked address). */
export interface EngineAccountProfile {
  email: string;
  [key: string]: unknown;
}
