/**
 * EngineMailProvider — the external-provider impl of MailProviderPort.
 *
 * Handles 'gmail' and 'microsoft' mailboxes by resolving a per-request OAuth
 * token from the Keycloak broker (keyed by the linking user's keycloakId, which
 * is MailboxAccount.ownerKey) and calling the cleaner-engine's /mail/* routes —
 * reusing the exact token→credentials→engine chain the Cleaner already uses.
 *
 * Degrade-clean everywhere: reads return an empty list PLUS a typed `status`
 * so a connected mailbox cannot look empty when the engine is unwired,
 * unreachable, or the provider refused. Sends still return accepted:false.
 * Status values never include tokens or provider error bodies.
 *
 * The ONE EO-ERRMASK-P3-1a exception: a storage/broker OUTAGE while resolving
 * the mailbox credentials is never answered "not connected" - it throws a
 * retryable 503 (the same verdict EO-ERRMASK-FIX-1c gives for the connected-
 * accounts broker reads). Fail closed: credentials are never ANSWERED on an
 * error, but the reader sees "temporarily unavailable", not "not connected".
 */

import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { MailboxAccount, User } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BrokerTokenOutcome, KeycloakBrokerService } from '../auth/keycloak-broker.service';
import { ConnectedAccountsEnginePort } from '../connected-accounts/connected-accounts.port';
import { isDatabaseUnavailableError } from '../common/database-availability';
import {
  MailProviderListOpts,
  MailProviderListResult,
  MailProviderDraftRequest,
  MailProviderDraftResult,
  MailProviderNeedsReconnect,
  MailProviderPort,
  MailProviderSendRequest,
  MailProviderSendResult,
  MailProviderThreadResult,
} from './mail-provider.port';
import { isMailReadUnavailable, MailReadStatus, parseMailReadStatus } from './mail-read-status';
import { parseSearchQuery, buildGmailQuery } from '../stalwart/search-query';
import { InboundPollResult } from '../stalwart/stalwart.types';

type ExternalProvider = 'gmail' | 'microsoft';

/**
 * EO-REFRESH-RECONNECT-1: narrows the credentials/verdict union. A plain `in`
 * check cannot discriminate because Record<string, unknown> admits every key.
 */
function isNeedsReconnect(
  value: Record<string, unknown> | MailProviderNeedsReconnect,
): value is MailProviderNeedsReconnect {
  return (value as { needsReconnect?: unknown }).needsReconnect === true;
}

@Injectable()
export class EngineMailProvider extends MailProviderPort {
  private readonly logger = new Logger(EngineMailProvider.name);

  constructor(
    private readonly engine: ConnectedAccountsEnginePort,
    private readonly broker: KeycloakBrokerService,
    private readonly prisma: PrismaService,
  ) {
    super();
  }

  handles(mailbox: Pick<MailboxAccount, 'provider'>): boolean {
    return mailbox.provider === 'gmail' || mailbox.provider === 'microsoft';
  }

  async listInbox(
    mailbox: MailboxAccount,
    opts: MailProviderListOpts,
  ): Promise<MailProviderListResult> {
    // Gmail/Graph paginate by opaque pageToken, NOT numeric offset. A page-2+
    // request that only carries offset would previously re-serve page 1 of the
    // unfiltered folder — the exact dishonest bug this method exists to fix.
    // Without a pageToken, any offset > 0 is an explicit "no more pages".
    const offset = opts.offset ?? 0;
    const pageToken = opts.pageToken?.trim() || null;
    if (offset > 0 && !pageToken) {
      return this.emptyPage('ok', {
        reason: 'external mailboxes page by opaque page_token, not numeric offset — no more pages',
      });
    }

    if (!this.engine.isConfigured()) return this.emptyPage('engine_not_configured');

    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) return this.emptyPage('provider_auth_failed');

    // Query mapping is PER PROVIDER. Gmail wants app operators rewritten into
    // Gmail `q` syntax. Microsoft must receive the RAW query and parse it itself
    // (its provider maps pure free-text onto Graph $search and returns
    // search_supported:false for operators it cannot honour) — handing Microsoft
    // a Gmail-syntax string means its parser never engages, so the filter is lost
    // AND the honest capability signal can never fire. Send each provider the
    // query shape it actually understands.
    const rawQuery = opts.query?.trim() || '';
    const providerQuery =
      auth.provider === 'microsoft'
        ? rawQuery || null
        : (rawQuery ? buildGmailQuery(parseSearchQuery(rawQuery)) : '') || null;

    const res = await this.engine.listMailThreads(
      auth.provider,
      auth.credentials,
      opts.folder,
      opts.limit,
      providerQuery,
      pageToken,
    );
    if (!res) return this.emptyPage('engine_unreachable');

    const status = parseMailReadStatus(res.status);
    if (isMailReadUnavailable(status) && (res.threads ?? []).length === 0) {
      return this.emptyPage(status, { reason: res.reason ?? null });
    }

    const next = res.next_page_token ?? null;
    return {
      threads: (res.threads ?? []).map((t) => ({
        id: t.id,
        subject: t.subject,
        message_count: t.message_count,
        unread: t.unread,
        // Read-back so a really-starred thread shows starred (the star no longer
        // reverts on refresh). Omitted → undefined → renders unstarred, honestly.
        flagged: t.flagged ?? false,
        last_message_at: t.last_message_at,
        last_snippet: t.last_snippet,
        participants: t.participants.map((p) => ({ address: p.address, name: p.name })),
      })),
      nextPageToken: next,
      hasMore: Boolean(next ?? res.has_more),
      searchSupported: res.search_supported !== false,
      reason: res.reason ?? null,
      status: 'ok',
    };
  }

  async listThreadMessages(
    mailbox: MailboxAccount,
    threadId: string,
  ): Promise<MailProviderThreadResult> {
    if (!this.engine.isConfigured()) {
      return { messages: [], status: 'engine_not_configured' };
    }
    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) return { messages: [], status: 'provider_auth_failed' };
    const res = await this.engine.getMailThread(auth.provider, auth.credentials, threadId);
    if (!res) return { messages: [], status: 'engine_unreachable' };
    const status = parseMailReadStatus(res.status);
    if (isMailReadUnavailable(status) && (res.messages ?? []).length === 0) {
      return { messages: [], status };
    }
    return {
      status: 'ok',
      messages: res.messages.map((m) => ({
        id: m.id,
        thread_id: m.thread_id,
        from: m.from ? { address: m.from.address, name: m.from.name } : null,
        to: m.to.map((p) => ({ address: p.address, name: p.name })),
        subject: m.subject,
        sent_at: m.sent_at,
        preview: m.preview,
        direction: m.direction,
        // Pass the full bodies the reader path now supplies through to the
        // MessageView; the frontend prefers html_body/text_body over preview.
        html_body: m.body_html ?? null,
        text_body: m.body_text ?? null,
        // Attachment metadata (bytes fetched on demand). The blob_id is a composite
        // `${messageId}::${attachmentId}` so the download route can address the
        // per-message provider attachment id (Gmail/Graph have no global blob store).
        attachments: (m.attachments ?? []).map((a) => ({
          blob_id: `${m.id}::${a.id}`,
          name: a.filename ?? null,
          type: a.mime_type ?? null,
          size: a.size ?? null,
          cid: a.cid ?? null,
        })),
      })),
    };
  }

  async send(
    mailbox: MailboxAccount,
    req: MailProviderSendRequest,
  ): Promise<MailProviderSendResult> {
    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) {
      return {
        accepted: false,
        providerMessageId: null,
        threadId: null,
        reason: 'account_not_connected',
      };
    }
    const res = await this.engine.sendMail(auth.provider, auth.credentials, {
      from: req.from,
      to: req.to,
      toAddresses: req.toAddresses,
      subject: req.subject,
      body: req.body,
      bodyHtml: req.bodyHtml ?? null,
      cc: req.cc,
      bcc: req.bcc,
      inReplyToThreadId: req.inReplyToThreadId ?? null,
      attachments: req.attachments,
    });
    // EO-ENGINE-UNKNOWN-1: null from the client now means the send was PROVABLY
    // never sent (dormant engine, connect-refused/DNS, a pre-send 4xx), so
    // 'engine_unavailable' stays the retryable not-sent verdict. A lost reply
    // after the request may have reached the engine arrives as a typed
    // accepted:false with reason 'UNKNOWN_OUTCOME' and passes through untouched
    // below, so callEngine marks unknownOutcome and a plain retry cannot offer
    // the approver a double send.
    if (!res) {
      return {
        accepted: false,
        providerMessageId: null,
        threadId: null,
        reason: 'engine_unavailable',
      };
    }
    return {
      accepted: res.accepted,
      providerMessageId: res.provider_message_id,
      threadId: res.thread_id,
      reason: res.reason,
    };
  }

  /**
   * Mirror a staged draft into the provider's REAL Drafts folder (Graph
   * `POST /me/messages` for Microsoft). Sends NOTHING — the agent-inbox item
   * remains the approval choke point; this copy exists so the human can read
   * the exact text in their own Outlook before approving.
   */
  async createDraft(
    mailbox: MailboxAccount,
    req: MailProviderDraftRequest,
  ): Promise<MailProviderDraftResult> {
    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) {
      return {
        created: false,
        draftId: null,
        threadId: null,
        webLink: null,
        reason: 'account_not_connected',
      };
    }
    const res = await this.engine.createMailDraft(auth.provider, auth.credentials, {
      from: req.from,
      to: req.to,
      toAddresses: req.toAddresses,
      subject: req.subject,
      body: req.body,
      bodyHtml: req.bodyHtml ?? null,
      cc: req.cc,
      bcc: req.bcc,
      inReplyToThreadId: req.inReplyToThreadId ?? null,
      attachments: req.attachments,
    });
    if (!res) {
      return {
        created: false,
        draftId: null,
        threadId: null,
        webLink: null,
        reason: 'engine_unavailable',
      };
    }
    return {
      created: res.created,
      draftId: res.draft_id,
      threadId: res.thread_id,
      webLink: res.web_link,
      reason: res.reason,
    };
  }

  async deleteDraft(mailbox: MailboxAccount, draftId: string): Promise<boolean> {
    if (!draftId) return false;
    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) return false;
    const res = await this.engine.deleteMailDraft(auth.provider, auth.credentials, draftId);
    return res?.ok === true;
  }

  // Thread-level triage verbs: same auth chain as the reads, engine answers
  // {ok, moved}. Success requires ok:true AND moved > 0 — the engine returns
  // ok:true, moved:0 for a thread id it doesn't know (a foreign/sovereign id
  // probed by the across-mailboxes loop), and that MUST read as "did not move"
  // or the caller reports a triage that never happened. ok:false / a dormant
  // engine's null map to false as before.

  async archiveThread(mailbox: MailboxAccount, threadId: string): Promise<boolean> {
    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) return false;
    const res = await this.engine.archiveMailThread(auth.provider, auth.credentials, threadId);
    return res?.ok === true && (res.moved ?? 0) > 0;
  }

  async trashThread(mailbox: MailboxAccount, threadId: string): Promise<boolean> {
    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) return false;
    const res = await this.engine.trashMailThread(auth.provider, auth.credentials, threadId);
    return res?.ok === true && (res.moved ?? 0) > 0;
  }

  async spamThread(mailbox: MailboxAccount, threadId: string): Promise<boolean> {
    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) return false;
    const res = await this.engine.spamMailThread(auth.provider, auth.credentials, threadId);
    return res?.ok === true && (res.moved ?? 0) > 0;
  }

  async restoreThreadToInbox(mailbox: MailboxAccount, threadId: string): Promise<boolean> {
    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) return false;
    const res = await this.engine.restoreMailThreadToInbox(
      auth.provider,
      auth.credentials,
      threadId,
    );
    return res?.ok === true && (res.moved ?? 0) > 0;
  }

  async setThreadRead(mailbox: MailboxAccount, threadId: string, read: boolean): Promise<boolean> {
    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) return false;
    const res = await this.engine.setMailThreadRead(
      auth.provider,
      auth.credentials,
      threadId,
      read,
    );
    return res?.ok === true;
  }

  async setThreadFlagged(
    mailbox: MailboxAccount,
    threadId: string,
    flagged: boolean,
  ): Promise<boolean> {
    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) return false;
    const res = await this.engine.flagMailThread(
      auth.provider,
      auth.credentials,
      threadId,
      flagged,
    );
    return res?.ok === true;
  }

  async getInboxCounts(
    mailbox: MailboxAccount,
  ): Promise<{ inboxUnread: number; inboxTotal: number } | null> {
    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) return null;
    const stats = await this.engine.getInboxStats(auth.provider, auth.credentials);
    if (!stats) return null;
    return { inboxUnread: stats.unread_count ?? 0, inboxTotal: stats.total_messages ?? 0 };
  }

  async pollInbound(
    mailbox: MailboxAccount,
    sinceIso: string | null,
  ): Promise<InboundPollResult | MailProviderNeedsReconnect | null> {
    // EO-REFRESH-RECONNECT-1: a missing/denied owner token is a DEFINITIVE
    // verdict the watcher stamps + stops polling on; an outage still throws
    // from authFor (retryable, today's behavior).
    const auth = await this.authFor(mailbox);
    if (!auth) return null;
    if ('needsReconnect' in auth) return auth;
    const res = await this.engine.pollInbound(auth.provider, auth.credentials, sinceIso);
    if (!res) return null;
    return {
      cursor: res.cursor ?? null,
      newMessages: (res.new_messages ?? []).map((m) => ({
        threadId: m.thread_id,
        fromAddress: m.from_address ?? null,
        toAddresses: m.to_addresses ?? [],
        subject: m.subject ?? null,
        receivedAt: m.received_at,
        agentAutoreply: m.agent_autoreply === true,
      })),
    };
  }

  async downloadAttachment(
    mailbox: MailboxAccount,
    messageId: string,
    attachmentId: string,
  ): Promise<{ data: Buffer; contentType: string | null; filename: string | null } | null> {
    const auth = await this.authFor(mailbox);
    if (!auth || 'needsReconnect' in auth) return null;
    const res = await this.engine.getMailAttachment(
      auth.provider,
      auth.credentials,
      messageId,
      attachmentId,
    );
    if (!res || res.found !== true || !res.content_base64) return null;
    return {
      data: Buffer.from(res.content_base64, 'base64'),
      contentType: res.mime_type ?? null,
      filename: res.filename ?? null,
    };
  }

  /**
   * The AUTHORITATIVE linked address for (provider, owning user) — resolved from
   * the provider itself via the broker token, so a Gmail/M365 whose address
   * differs from the user's login identity registers correctly. null when the
   * account isn't connected / the engine is dormant (the caller falls back).
   */
  async resolveOwnAddress(provider: ExternalProvider, ucUid: string): Promise<string | null> {
    const credentials = await this.credentialsForUser(provider, ucUid);
    if (isNeedsReconnect(credentials)) return null;
    const profile = await this.engine.getAccountProfile(provider, credentials);
    const email = profile?.email?.trim().toLowerCase();
    return email || null;
  }

  // ── helpers ──

  private emptyPage(
    status: MailReadStatus,
    extra: { reason?: string | null } = {},
  ): MailProviderListResult {
    return {
      threads: [],
      nextPageToken: null,
      hasMore: false,
      searchSupported: true,
      reason: extra.reason ?? null,
      status,
    };
  }

  private providerOf(mailbox: Pick<MailboxAccount, 'provider'>): ExternalProvider | null {
    return mailbox.provider === 'gmail' || mailbox.provider === 'microsoft'
      ? mailbox.provider
      : null;
  }

  private aliasFor(provider: ExternalProvider): 'google' | 'microsoft' {
    return provider === 'gmail' ? 'google' : 'microsoft';
  }

  private credentialsFor(provider: ExternalProvider, token: string): Record<string, unknown> {
    return provider === 'gmail' ? { token } : { access_token: token };
  }

  /**
   * EO-ERRMASK-P3-1a: the retryable answer whenever the credential check
   * itself fails (database blip or broker outage). Same verdict shape as
   * safeBrokerUnavailable in connected-accounts.service.ts (#219): the caller's
   * error path answers 503 / "temporarily unavailable", never "not connected".
   * The body is fixed text - never the exception message, never a credential.
   */
  private credentialsCheckUnavailable(): ServiceUnavailableException {
    return new ServiceUnavailableException({
      code: 'mailbox_credentials_unavailable',
      message: 'The mailbox connection could not be checked. Try again in a moment.',
    });
  }

  /**
   * {credentials} for (provider, owning user keycloakId) via the KC broker, or
   * a typed needs-reconnect verdict (EO-REFRESH-RECONNECT-1).
   *
   * EO-ERRMASK-P3-1a: a verdict stays reserved for the REAL negatives (no
   * owning user key, no User row, no broker session / no linked account — the
   * owner's sign-in session is gone). A database error or a broker OUTAGE/5xx
   * is not "not connected": it throws a retryable 503 so a connected mailbox is
   * never shown "mailbox not connected" while storage or Keycloak is simply
   * down. Fail closed: credentials are never answered on an error (mirrors
   * safeBrokerToken from EO-ERRMASK-FIX-1c).
   */
  private async credentialsForUser(
    provider: ExternalProvider,
    ucUid: string | null,
  ): Promise<Record<string, unknown> | MailProviderNeedsReconnect> {
    if (!ucUid) return { needsReconnect: true, reason: 'no_owner' };
    let user: User | null;
    try {
      // The mailbox ownerKey is the owning user's identity, but depending on the
      // auth path that stamped it, it can be the uchub `sub` (keycloakId) OR the
      // local User.id. Resolve by EITHER so the broker token (keyed off the real
      // User row) is found regardless of which flavor was stored.
      user = await this.prisma.user.findFirst({
        where: { OR: [{ keycloakId: ucUid }, { id: ucUid }] },
      });
    } catch (err) {
      this.logger.warn(
        `credentialsForUser(${provider}, ${ucUid}) user lookup threw (${(err as Error)?.name ?? 'unknown'}${
          isDatabaseUnavailableError(err) ? ', database unavailable' : ''
        }) - answering 503, not "not connected"`,
      );
      throw this.credentialsCheckUnavailable();
    }
    if (!user) return { needsReconnect: true, reason: 'no_user' };
    let outcome: BrokerTokenOutcome;
    try {
      outcome = await this.broker.getProviderAccessTokenOutcome(user, this.aliasFor(provider));
    } catch (err) {
      this.logger.warn(
        `credentialsForUser(${provider}, ${ucUid}) broker token read threw (${(err as Error)?.name ?? 'unknown'}) - answering 503, not "not connected"`,
      );
      throw this.credentialsCheckUnavailable();
    }
    if (outcome.status === 'unavailable') {
      this.logger.warn(
        `credentialsForUser(${provider}, ${ucUid}) broker unavailable - answering 503, not "not connected"`,
      );
      throw this.credentialsCheckUnavailable();
    }
    // 'not-linked' is definitive (no stored session / grant denied / alias
    // not linked): a needs-reconnect verdict carrying the broker's cause
    // (F3), never a bare null.
    return outcome.status === 'token'
      ? this.credentialsFor(provider, outcome.token)
      : { needsReconnect: true, reason: outcome.cause };
  }

  /**
   * Resolve {provider, credentials} for a mailbox via the KC broker, or a
   * needs-reconnect verdict (EO-REFRESH-RECONNECT-1). null only for a mailbox
   * this provider does not serve (the router already gates on handles()).
   */
  private async authFor(
    mailbox: MailboxAccount,
  ): Promise<
    | { provider: ExternalProvider; credentials: Record<string, unknown> }
    | MailProviderNeedsReconnect
    | null
  > {
    const provider = this.providerOf(mailbox);
    if (!provider) return null;
    const credentials = await this.credentialsForUser(provider, mailbox.ownerKey);
    if (isNeedsReconnect(credentials)) return credentials;
    return { provider, credentials };
  }
}
