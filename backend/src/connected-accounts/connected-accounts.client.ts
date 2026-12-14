import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConnectedAccountsEnginePort } from './connected-accounts.port';
import {
  EngineBackupManifest,
  EngineArchiveRef,
  EngineArchiveRestoreResult,
  EngineArchiveVerifyResult,
  EngineAccountProfile,
  EngineInboxStats,
  EngineListMessagesResult,
  EngineMailDraftResult,
  EngineMailFolder,
  EngineInboundPollResult,
  EngineMailAttachmentBytes,
  EngineMailSendResult,
  EngineMailThreadActionResult,
  EngineMailReadStatus,
  EngineMailThreadResult,
  EngineMailThreadsResult,
  EngineMessageSummary,
  EngineUnsubscribeResult,
} from './connected-accounts.types';

/** Time for the engine to send the stream's status line. */
export const CHAT_STREAM_CONNECT_TIMEOUT_MS = 10_000;

/**
 * EO-ENGINE-UNKNOWN-1: transport codes that prove the request NEVER LEFT this
 * process (connect refused / DNS never resolved). Anything else (abort after
 * the body was written, socket reset, an unclassifiable error) may have
 * reached the engine, so the send outcome is UNKNOWN.
 */
const NEVER_SENT_TRANSPORT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

function transportErrorCode(err: unknown): string | null {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.cause?.code ?? e?.code ?? null;
}

/**
 * The client-side stand-in for "the engine may already have handed the mail to
 * Gmail/Graph". `reason: 'UNKNOWN_OUTCOME'` is the verdict the provider lane
 * and the UNKNOWN_OUTCOME approval flow (confirmUnknownOutcome) already speak;
 * the mail may have left, so a plain retry is never offered for it.
 */
function engineSendOutcomeUnknown(): EngineMailSendResult {
  return { accepted: false, provider_message_id: null, thread_id: null, reason: 'UNKNOWN_OUTCOME' };
}

@Injectable()
export class CleanerEngineClient extends ConnectedAccountsEnginePort {
  private readonly logger = new Logger(CleanerEngineClient.name);

  constructor(private readonly config: ConfigService) {
    super();
    if (!this.isConfigured()) {
      this.logger.warn(
        'CLEANER_ENGINE_URL / CLEANER_ENGINE_TOKEN unset — the Cleaner Engine is DORMANT; inbox stats / analysis will degrade-clean until configured.',
      );
    } else {
      this.logger.log(`Cleaner Engine target: ${this.baseUrl}`);
    }
  }

  private get baseUrl(): string | null {
    const raw = this.config.get<string>('CLEANER_ENGINE_URL');
    return raw && raw.trim() ? raw.trim().replace(/\/$/, '') : null;
  }

  private get token(): string | null {
    const raw = this.config.get<string>('CLEANER_ENGINE_TOKEN');
    return raw && raw.trim() ? raw.trim() : null;
  }

  private get timeoutMs(): number {
    const raw = this.config.get<string>('CLEANER_ENGINE_TIMEOUT_MS');
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? n : 10000;
  }

  isConfigured(): boolean {
    return this.baseUrl !== null && this.token !== null;
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'X-Engine-Token': this.token ?? '',
    };
  }

  private endpoint(path: string): string | null {
    const base = this.baseUrl;
    if (!base) return null;
    return new URL(path.replace(/^\//, ''), `${base}/`).toString().replace(/\/$/, '');
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await fetch(url, { ...init, redirect: 'manual', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async postJson<T>(path: string, body: unknown): Promise<T | null> {
    const url = this.endpoint(path);
    if (!url || !this.token) return null;

    let res: Response;
    try {
      res = await this.fetchWithTimeout(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
      });
    } catch (err) {
      this.logger.warn(`Cleaner Engine transport error on ${path}: ${(err as Error).message}`);
      return null;
    }

    if (!res.ok) {
      this.logger.warn(`Cleaner Engine HTTP ${res.status} on ${path}`);
      return null;
    }

    try {
      return (await res.json()) as T;
    } catch (err) {
      this.logger.warn(`Cleaner Engine non-JSON response on ${path}: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * EO-ENGINE-UNKNOWN-1: the send-lane twin of `postJson`. A lost reply on
   * /mail/send is NOT proof the mail was not sent: after the request body was
   * written, a timeout/abort, a socket reset, a 5xx (or 3xx answered by the
   * gateway in front of the engine), or a 2xx the client cannot parse all
   * leave it possible the engine already handed the mail to Gmail/Graph, and
   * a "definite not-sent" answer invites a double send on retry.
   *
   * Returns null ONLY for NEVER SENT: engine dormant (no url/token), or a
   * connect-level error that proves the request never left (ECONNREFUSED,
   * ENOTFOUND/EAI_AGAIN DNS), or a 4xx the engine answers before sending
   * (400/401/403/422/429...). Anything else returns the synthetic
   * `reason:'UNKNOWN_OUTCOME'` result so the provider lane and the
   * confirmUnknownOutcome approval gate apply. Errors are logged by CLASS
   * only - never a message, address, token or body.
   */
  private async postMailSend(body: unknown): Promise<EngineMailSendResult | null> {
    const url = this.endpoint('/mail/send');
    if (!url || !this.token) return null;

    let res: Response;
    try {
      res = await this.fetchWithTimeout(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
      });
    } catch (err) {
      const cls = (err as Error | null)?.name ?? 'unknown';
      const code = transportErrorCode(err) ?? 'none';
      if (NEVER_SENT_TRANSPORT_CODES.has(code)) {
        this.logger.warn(
          `Cleaner Engine send transport error on /mail/send (class=${cls}, code=${code}): never sent`,
        );
        return null;
      }
      this.logger.warn(
        `Cleaner Engine send transport error on /mail/send (class=${cls}, code=${code}): outcome UNKNOWN (abort/reset/unclassified - the request may have reached the engine)`,
      );
      return engineSendOutcomeUnknown();
    }

    if (!res.ok) {
      if (res.status >= 400 && res.status < 500) {
        this.logger.warn(`Cleaner Engine HTTP ${res.status} on /mail/send: never sent`);
        return null;
      }
      this.logger.warn(
        `Cleaner Engine HTTP ${res.status} on /mail/send: outcome UNKNOWN (the engine may already have submitted)`,
      );
      return engineSendOutcomeUnknown();
    }

    try {
      return (await res.json()) as EngineMailSendResult;
    } catch (err) {
      this.logger.warn(
        `Cleaner Engine non-JSON send response on /mail/send (class=${(err as Error | null)?.name ?? 'unknown'}): outcome UNKNOWN (the engine may already have submitted)`,
      );
      return engineSendOutcomeUnknown();
    }
  }

  private async postText(path: string, body: unknown): Promise<string | null> {
    const url = this.endpoint(path);
    if (!url || !this.token) return null;

    let res: Response;
    try {
      res = await this.fetchWithTimeout(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
      });
    } catch (err) {
      this.logger.warn(`Cleaner Engine transport error on ${path}: ${(err as Error).message}`);
      return null;
    }

    if (!res.ok) {
      this.logger.warn(`Cleaner Engine HTTP ${res.status} on ${path}`);
      return null;
    }

    try {
      return await res.text();
    } catch (err) {
      this.logger.warn(`Cleaner Engine text parse error on ${path}: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Mail-thread reads must distinguish empty from unavailable. `postJson` maps
   * every failure to null, which the inbox then renders as an empty mailbox.
   * This helper never reads or forwards the engine's error body (it can echo
   * credentials); it only classifies by config, transport, and HTTP status.
   */
  private async postMailRead<T extends { status?: EngineMailReadStatus }>(
    path: string,
    body: unknown,
    unavailable: (status: EngineMailReadStatus) => T,
  ): Promise<T> {
    if (!this.isConfigured()) return unavailable('engine_not_configured');

    const url = this.endpoint(path);
    if (!url || !this.token) return unavailable('engine_not_configured');

    let res: Response;
    try {
      res = await this.fetchWithTimeout(url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
      });
    } catch {
      this.logger.warn(`Cleaner Engine transport error on ${path}`);
      return unavailable('engine_unreachable');
    }

    if (!res.ok) {
      this.logger.warn(`Cleaner Engine HTTP ${res.status} on ${path}`);
      if (res.status >= 500 || res.status === 401 || res.status === 403) {
        return unavailable('engine_unreachable');
      }
      return unavailable('provider_error');
    }

    try {
      return (await res.json()) as T;
    } catch {
      this.logger.warn(`Cleaner Engine non-JSON response on ${path}`);
      return unavailable('engine_unreachable');
    }
  }

  async getInboxStats(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
  ): Promise<EngineInboxStats | null> {
    return this.postJson<EngineInboxStats>('/accounts/stats', { provider, credentials });
  }

  /**
   * Conversational assistant turn — forwards a user message plus a context blob
   * (current mailbox/folder/thread digest) to the engine's LLM chat endpoint.
   * Returns the assistant text, or null when the engine/gateway is dormant.
   */
  async chat(message: string, context: Record<string, unknown> = {}): Promise<string | null> {
    const res = await this.postJson<{ response?: string }>('/ai/chat', { message, context });
    return res?.response ?? null;
  }

  /**
   * Streaming chat: POSTs to the engine's SSE endpoint and returns the raw Response
   * so the controller can proxy the `token`/`actions`/`done` frames to the browser.
   * No buffered-request timeout (a long stream must not be aborted mid-body), but a
   * CONNECT timeout (until the engine sends the status line), and `opts.signal`
   * aborts the engine request at ANY point of the stream, body included (the
   * caller ties it to the browser's response close). Returns null when the engine
   * is dormant, the connect times out, or the caller already went away.
   */
  async chatStream(
    message: string,
    context: Record<string, unknown> = {},
    opts?: { signal?: AbortSignal },
  ): Promise<Response | null> {
    const url = this.endpoint('/ai/chat/stream');
    if (!url || !this.token) return null;
    const caller = opts?.signal;
    if (caller?.aborted) return null;
    const controller = new AbortController();
    const connectTimer = setTimeout(() => controller.abort(), CHAT_STREAM_CONNECT_TIMEOUT_MS);
    const onCallerAbort = () => controller.abort();
    // Kept for the stream's lifetime: removed only when no stream is returned.
    caller?.addEventListener('abort', onCallerAbort, { once: true });
    try {
      const res = await fetch(url, {
        method: 'POST',
        redirect: 'manual',
        headers: { ...this.headers(), Accept: 'text/event-stream' },
        body: JSON.stringify({ message, context }),
        signal: controller.signal,
      });
      if (!res.ok) {
        this.logger.warn(`Cleaner Engine HTTP ${res.status} on /ai/chat/stream`);
        caller?.removeEventListener('abort', onCallerAbort);
        controller.abort();
        return null;
      }
      return res;
    } catch (err) {
      this.logger.warn(
        `Cleaner Engine transport error on /ai/chat/stream: ${(err as Error).message}`,
      );
      caller?.removeEventListener('abort', onCallerAbort);
      return null;
    } finally {
      clearTimeout(connectTimer);
    }
  }

  async analyzeInbox(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    const raw = await this.postText('/ai/analyze', { provider, credentials });
    if (!raw) return null;

    const trimmed = raw.trim();
    if (!trimmed) return null;

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.parse(trimmed) as Record<string, unknown>;
      } catch (err) {
        this.logger.warn(`Cleaner Engine analyze JSON parse error: ${(err as Error).message}`);
        return null;
      }
    }

    const blocks = trimmed.split(/\n\s*\n/).reverse();
    for (const block of blocks) {
      const lines = block.split(/\r?\n/);
      let eventName = '';
      const dataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (eventName === 'result' && dataLines.length > 0) {
        try {
          return JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
        } catch (err) {
          this.logger.warn(`Cleaner Engine analyze SSE parse error: ${(err as Error).message}`);
          return null;
        }
      }
    }

    this.logger.warn('Cleaner Engine analyze response could not be parsed');
    return null;
  }

  async listMessages(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    query = '',
    maxResults = 100,
    pageToken: string | null = null,
  ): Promise<EngineListMessagesResult | null> {
    return this.postJson<EngineListMessagesResult>('/messages/list', {
      provider,
      credentials,
      query,
      max_results: maxResults,
      page_token: pageToken,
    });
  }

  async getMessage(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    messageId: string,
    format: 'metadata' | 'full' | 'minimal' = 'metadata',
  ): Promise<EngineMessageSummary | null> {
    return this.postJson<EngineMessageSummary>('/messages/get', {
      provider,
      credentials,
      message_id: messageId,
      format,
    });
  }

  async batchTrash(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    messageIds: string[],
  ): Promise<{ count: number } | null> {
    return this.postJson<{ count: number }>('/cleanup/trash', {
      provider,
      credentials,
      message_ids: messageIds,
    });
  }

  async batchDelete(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    messageIds: string[],
  ): Promise<{ count: number } | null> {
    return this.postJson<{ count: number }>('/cleanup/delete', {
      provider,
      credentials,
      message_ids: messageIds,
    });
  }

  async batchArchive(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    messageIds: string[],
    label?: string | null,
  ): Promise<{ count: number } | null> {
    return this.postJson<{ count: number }>('/cleanup/organize', {
      provider,
      credentials,
      message_ids: messageIds,
      label: label ?? null,
    });
  }

  async archiveCreate(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    messageIds: string[],
    garage: { bucket: string; key_prefix: string },
    options: { query?: string; workspaceId?: string; expiresAt?: string | null } = {},
  ): Promise<EngineArchiveRef | null> {
    return this.postJson<EngineArchiveRef>('/archive/create', {
      provider,
      credentials,
      message_ids: messageIds,
      garage,
      query: options.query ?? '',
      workspace_id: options.workspaceId,
      expires_at: options.expiresAt ?? null,
    });
  }

  async archiveVerify(bucket: string, key: string): Promise<EngineArchiveVerifyResult | null> {
    return this.postJson<EngineArchiveVerifyResult>('/archive/verify', { bucket, key });
  }

  async archiveRestore(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    bucket: string,
    key: string,
  ): Promise<EngineArchiveRestoreResult | null> {
    return this.postJson<EngineArchiveRestoreResult>('/archive/restore', {
      provider,
      credentials,
      bucket,
      key,
    });
  }

  async backupCreate(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    query: string,
    path: string,
  ): Promise<EngineBackupManifest | null> {
    return this.postJson<EngineBackupManifest>('/backup/create', {
      provider,
      credentials,
      query,
      path,
    });
  }

  async backupVerify(path: string): Promise<Record<string, unknown> | null> {
    return this.postJson<Record<string, unknown>>('/backup/verify', { path });
  }

  // ── Unified-inbox verbs (degrade-clean: null on dormant/transport/HTTP error) ──

  async getAccountProfile(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
  ): Promise<EngineAccountProfile | null> {
    return this.postJson<EngineAccountProfile>('/accounts/profile', { provider, credentials });
  }

  async listMailThreads(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    folder: EngineMailFolder,
    limit = 50,
    query: string | null = null,
    pageToken: string | null = null,
  ): Promise<EngineMailThreadsResult | null> {
    return this.postMailRead<EngineMailThreadsResult>(
      '/mail/threads',
      {
        provider,
        credentials,
        folder,
        limit,
        query: query ?? '',
        page_token: pageToken,
      },
      (status) => ({
        threads: [],
        next_page_token: null,
        has_more: false,
        search_supported: true,
        reason: null,
        status,
      }),
    );
  }

  async unsubscribeSenders(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    senderGroup: string[],
  ): Promise<EngineUnsubscribeResult | null> {
    return this.postJson<EngineUnsubscribeResult>('/cleanup/unsubscribe', {
      provider,
      credentials,
      sender_group: senderGroup,
    });
  }

  async getMailThread(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    threadId: string,
  ): Promise<EngineMailThreadResult | null> {
    return this.postMailRead<EngineMailThreadResult>(
      '/mail/thread',
      {
        provider,
        credentials,
        thread_id: threadId,
      },
      (status) => ({ messages: [], status }),
    );
  }

  // Thread-level triage verbs. The thread id rides in the PATH (the engine's
  // /mail/threads/{id}/... routes), so encode it — Microsoft conversation ids
  // are base64 and may contain '/' or '='.

  async archiveMailThread(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    threadId: string,
  ): Promise<EngineMailThreadActionResult | null> {
    return this.postJson<EngineMailThreadActionResult>(
      `/mail/threads/${encodeURIComponent(threadId)}/archive`,
      { provider, credentials },
    );
  }

  async trashMailThread(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    threadId: string,
  ): Promise<EngineMailThreadActionResult | null> {
    return this.postJson<EngineMailThreadActionResult>(
      `/mail/threads/${encodeURIComponent(threadId)}/trash`,
      { provider, credentials },
    );
  }

  async spamMailThread(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    threadId: string,
  ): Promise<EngineMailThreadActionResult | null> {
    return this.postJson<EngineMailThreadActionResult>(
      `/mail/threads/${encodeURIComponent(threadId)}/spam`,
      { provider, credentials },
    );
  }

  async restoreMailThreadToInbox(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    threadId: string,
  ): Promise<EngineMailThreadActionResult | null> {
    return this.postJson<EngineMailThreadActionResult>(
      `/mail/threads/${encodeURIComponent(threadId)}/inbox`,
      { provider, credentials },
    );
  }

  async flagMailThread(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    threadId: string,
    flagged: boolean,
  ): Promise<EngineMailThreadActionResult | null> {
    return this.postJson<EngineMailThreadActionResult>(
      `/mail/threads/${encodeURIComponent(threadId)}/flag`,
      { provider, credentials, flagged },
    );
  }

  async getMailAttachment(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    messageId: string,
    attachmentId: string,
  ): Promise<EngineMailAttachmentBytes | null> {
    return this.postJson<EngineMailAttachmentBytes>('/mail/attachment', {
      provider,
      credentials,
      message_id: messageId,
      attachment_id: attachmentId,
    });
  }

  async pollInbound(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    sinceIso: string | null,
  ): Promise<EngineInboundPollResult | null> {
    return this.postJson<EngineInboundPollResult>('/mail/poll-inbound', {
      provider,
      credentials,
      since_iso: sinceIso,
    });
  }

  async setMailThreadRead(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    threadId: string,
    read: boolean,
  ): Promise<EngineMailThreadActionResult | null> {
    return this.postJson<EngineMailThreadActionResult>(
      `/mail/threads/${encodeURIComponent(threadId)}/read`,
      { provider, credentials, read },
    );
  }

  async sendMail(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    message: {
      from: string;
      to: string;
      toAddresses?: string[];
      subject: string;
      body: string;
      bodyHtml?: string | null;
      cc?: string[];
      bcc?: string[];
      inReplyToThreadId?: string | null;
      attachments?: { filename: string; mimeType: string; contentBase64: string }[];
    },
  ): Promise<EngineMailSendResult | null> {
    // EO-ENGINE-UNKNOWN-1: send-lane classification (never-sent vs unknown);
    // null now means "provably never left", a lost reply means unknown.
    return this.postMailSend({
      provider,
      credentials,
      from: message.from,
      to: message.to,
      to_addresses: message.toAddresses?.length ? message.toAddresses : null,
      subject: message.subject,
      body: message.body,
      body_html: message.bodyHtml ?? null,
      cc: message.cc?.length ? message.cc : null,
      bcc: message.bcc?.length ? message.bcc : null,
      in_reply_to_thread_id: message.inReplyToThreadId ?? null,
      attachments: message.attachments?.length
        ? message.attachments.map((a) => ({
            filename: a.filename,
            mime_type: a.mimeType,
            content_base64: a.contentBase64,
          }))
        : null,
    });
  }

  async createMailDraft(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    message: {
      from: string;
      to: string;
      toAddresses?: string[];
      subject: string;
      body: string;
      bodyHtml?: string | null;
      cc?: string[];
      bcc?: string[];
      inReplyToThreadId?: string | null;
      attachments?: { filename: string; mimeType: string; contentBase64: string }[];
    },
  ): Promise<EngineMailDraftResult | null> {
    return this.postJson<EngineMailDraftResult>('/mail/draft', {
      provider,
      credentials,
      from: message.from,
      to: message.to,
      to_addresses: message.toAddresses?.length ? message.toAddresses : null,
      subject: message.subject,
      body: message.body,
      body_html: message.bodyHtml ?? null,
      cc: message.cc?.length ? message.cc : null,
      bcc: message.bcc?.length ? message.bcc : null,
      in_reply_to_thread_id: message.inReplyToThreadId ?? null,
      attachments: message.attachments?.length
        ? message.attachments.map((a) => ({
            filename: a.filename,
            mime_type: a.mimeType,
            content_base64: a.contentBase64,
          }))
        : null,
    });
  }

  async deleteMailDraft(
    provider: 'gmail' | 'microsoft',
    credentials: Record<string, unknown>,
    draftId: string,
  ): Promise<EngineMailThreadActionResult | null> {
    return this.postJson<EngineMailThreadActionResult>('/mail/draft/delete', {
      provider,
      credentials,
      draft_id: draftId,
    });
  }
}
