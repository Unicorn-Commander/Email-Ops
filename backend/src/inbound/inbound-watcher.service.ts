import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { MailProviderNeedsReconnect, MailProviderPort } from '../mail-provider/mail-provider.port';
import { InboundPollResult, InboundMessageRef } from '../stalwart/stalwart.types';
import { MailTriageService } from '../mail-triage/mail-triage.service';
import { MailRulesService } from '../mail-rules/mail-rules.service';
import { MailRuleRow } from '../mail-rules/mail-rules.types';
import { BUSINESS_TIME_ZONE } from '../common/business-time';
import {
  inboundWatcherEnabled,
  inboundWatcherExternalEnabled,
} from '../common/workspace/feature-flags';
import { AgentReplyOutcome, AgentReplyService } from '../agent-reply/agent-reply.service';
import { withTimeout } from '../common/async/concurrency';
import { WORKER_HEARTBEAT_NAMES, WorkerHeartbeatRegistry } from '../health/worker-heartbeats';
import { MailboxAccount, MessageDisposition, Prisma } from '@prisma/client';

/**
 * A claim older than this that never finished belongs to a crashed sweep and is
 * taken over (EO167-F-5). Well above DRAFT_TIMEOUT_MS so a live sweep is never
 * overtaken mid-message.
 *
 * Known cost (EO168-R2-P3-2): if the process dies between claiming a message
 * and finishing (or releasing) it, every later sweep finds that live claim,
 * stops the mailbox there and holds its cursor, so the mailbox's newer mail
 * waits up to CLAIM_TTL_MS (15 min) before the takeover. Nothing is lost or
 * duplicated. Failures the sweep survives (a failed draft or rules apply)
 * release the claim at once and do not wait.
 */
export const CLAIM_TTL_MS = 15 * 60_000;
/** Upper bound on one awaited reply draft (two LLM turns + retry + compose). */
export const DRAFT_TIMEOUT_MS = 120_000;
/**
 * EO168-R3-P2-1: claims one message may take (first try plus takeovers after a
 * failed rules apply or a crash) before it is finished as failed and the
 * cursor passes it. Also the attempt cap of a parked reply draft.
 */
export const MAX_ATTEMPTS = 5;
/** Pending drafts retried per mailbox per sweep (each bounded by DRAFT_TIMEOUT_MS). */
export const DRAFT_RETRY_BATCH = 3;
/** Backoff before draft attempt `attempt + 1`: 1, 2, 4, 8 minutes. */
export function draftBackoffMs(attempt: number): number {
  return 60_000 * 2 ** Math.max(0, attempt - 1);
}

/**
 * EO-168-G-1: backoff before the next rules-apply attempt of a message whose
 * rules apply failed: 1, 2, 4 ... minutes, capped at 60. The attempt count is
 * the one the claim already records (incremented on every takeover), and
 * MAX_ATTEMPTS still finishes the message as failed - only the retry PACE
 * changes, so one poison message is no longer retried on every sweep.
 */
export const RULES_APPLY_BACKOFF_CAP_MS = 60 * 60_000;
export function rulesApplyBackoffMs(attempts: number): number {
  return Math.min(RULES_APPLY_BACKOFF_CAP_MS, 60_000 * 2 ** Math.max(0, attempts - 1));
}

/** EO-SILENT-F5: the inbound cron period (CronExpression.EVERY_MINUTE). */
export const INBOUND_SWEEP_INTERVAL_MS = 60_000;

/**
 * EO-REFRESH-RECONNECT-1 (F2): a stamped mailbox is re-polled once its stamp
 * is older than this. Relinking Google/Microsoft from the accounts page (and
 * a later owner assignment) does NOT go through storeKcRefreshToken, so the
 * stamp would otherwise stay until the owner signs in again. A re-verdict
 * moves the stamp forward (next recheck an hour out); a good poll clears it.
 */
export const NEEDS_RECONNECT_RECHECK_MS = 60 * 60_000;

/**
 * The inbound half of the agent-email fabric: a per-mailbox JMAP delta poll that
 * turns a message ARRIVING at a sovereign James mailbox into (a) an app-layer
 * classification (sender-policy + SpamPort → disposition — this is the single
 * caller that finally lights up MailTriageService.classifyInbound) and (b) a
 * reply-routing signal for AGENT mailboxes (email an agent → it can answer; the
 * Brigade runtime that drafts the reply into the approval queue is the external
 * follow-up this seam hands off to).
 *
 * DORMANT by default (INBOUND_WATCHER_ENABLED unset/false) so it deploys inert
 * and is enabled + verified deliberately — the codebase's dormant-seam posture.
 * Cross-tenant enumeration uses the sanctioned systemClient (BYPASSRLS); every
 * per-row mutation stays fenced through withWorkspace.
 */
@Injectable()
export class InboundWatcherService {
  private readonly logger = new Logger(InboundWatcherService.name);
  private running = false;
  /**
   * EO168-R2-P2-3: messages whose rules RAN but whose rulesAppliedAt stamp
   * failed, keyed `${mailboxId}|${messageKey}`. The retry skips the rules and
   * only re-tries the stamp. Per process: a restart in that window can apply
   * the rules a second time (the stamp is the durable record).
   */
  private readonly rulesRanUnstamped = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly stalwart: StalwartPort,
    private readonly mailProvider: MailProviderPort,
    private readonly triage: MailTriageService,
    private readonly rules: MailRulesService,
    private readonly agentReply: AgentReplyService,
    // EO-SILENT-F5: optional (last) so the positional unit specs stay valid.
    @Optional() private readonly heartbeats?: WorkerHeartbeatRegistry,
  ) {
    // Declared even when the watcher is dormant, so /health lists it. When the
    // watcher is switched OFF by INBOUND_WATCHER_ENABLED it is not a broken
    // sweep, so it is marked off (never stale) instead of reading as stale.
    this.heartbeats?.register(WORKER_HEARTBEAT_NAMES.inboundWatcher, INBOUND_SWEEP_INTERVAL_MS);
    this.heartbeats?.setOff(WORKER_HEARTBEAT_NAMES.inboundWatcher, !inboundWatcherEnabled());
  }

  @Cron(CronExpression.EVERY_MINUTE, { timeZone: BUSINESS_TIME_ZONE })
  async scheduledSweep(): Promise<void> {
    if (!inboundWatcherEnabled()) return; // inert until deliberately turned on
    if (this.running) return; // never overlap a slow sweep with the next tick
    this.running = true;
    try {
      const seen = await this.runSweep();
      // EO-SILENT-F5: a completed sweep is the heartbeat.
      this.heartbeats?.markOk(WORKER_HEARTBEAT_NAMES.inboundWatcher);
      if (seen > 0) this.logger.log(`inbound sweep: classified ${seen} new message(s)`);
    } catch (err) {
      this.logger.warn(`inbound sweep failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * Poll every active mailbox once — sovereign (James) AND external (Gmail/M365)
   * — returns how many new messages were classified. External mailboxes are
   * HUMAN-owned, so they get classification + rules but never the agent
   * auto-reply hand-off (that stays gated to AGENT mailboxes below).
   */
  async runSweep(): Promise<number> {
    // External (Gmail/M365) polling is gated separately + default-off, so this
    // deploys inert on a ring where the watcher already runs on sovereign mail.
    const includeExternal = inboundWatcherExternalEnabled();
    // EO-REFRESH-RECONNECT-1: mailboxes whose owner's sign-in session is gone
    // are stamped (needsReconnectAt) and skipped here — no more once-a-minute
    // re-attempt of a dead token. F2: a stamp older than the recheck window is
    // polled once more (a relink from the accounts page does not clear it);
    // that recheck is an hour apart, not a minute.
    const recheckBefore = new Date(Date.now() - NEEDS_RECONNECT_RECHECK_MS);
    const reconnectWhere = {
      OR: [{ needsReconnectAt: null }, { needsReconnectAt: { lt: recheckBefore } }],
    };
    const mailboxes = await this.prisma.systemClient.mailboxAccount.findMany({
      where: includeExternal
        ? { active: true, ...reconnectWhere }
        : { active: true, provider: 'stalwart', ...reconnectWhere },
      take: 500,
      orderBy: { updatedAt: 'asc' },
    });

    // Preload ALL enabled rules ONCE per sweep (the sanctioned systemClient
    // cross-tenant enumeration, same doctrine as the mailbox scan above) and
    // group by mailbox — pollOne then skips rules work instantly (no queries)
    // for mailboxes with none. Degrade-clean: a rules load failure warns and
    // the sweep still classifies (rules must never block triage).
    const rulesByMailbox = new Map<string, MailRuleRow[]>();
    try {
      const ruleRows = await this.prisma.systemClient.mailRule.findMany({
        where: { enabled: true },
        select: {
          id: true,
          workspaceId: true,
          mailboxId: true,
          name: true,
          enabled: true,
          priority: true,
          match: true,
          actions: true,
        },
        orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
      });
      for (const row of ruleRows) {
        const group = rulesByMailbox.get(row.mailboxId);
        if (group) group.push(row);
        else rulesByMailbox.set(row.mailboxId, [row]);
      }
    } catch (err) {
      this.logger.warn(`inbound sweep: rules preload failed: ${(err as Error).message}`);
    }

    let total = 0;
    for (const mb of mailboxes) {
      try {
        total += await this.pollOne(mb, rulesByMailbox.get(mb.id));
      } catch (err) {
        this.logger.warn(`inbound poll failed for ${mb.emailAddress}: ${(err as Error).message}`);
      }
      // After the new mail: parked reply drafts whose backoff ran out.
      try {
        await this.retryPendingDrafts(mb);
      } catch (err) {
        this.logger.warn(`draft retry failed for ${mb.emailAddress}: ${(err as Error).message}`);
      }
    }
    return total;
  }

  /**
   * The per-message dedupe key (Kit F92): the engine message id when the poll
   * provides one, else the RFC Message-ID, else a synthetic key. The engine id
   * and the header id are different namespaces, so they are namespaced too:
   * a collision between the two would silently suppress a real message.
   */
  private messageKey(msg: InboundMessageRef): string {
    if (msg.messageId) return `id:${msg.messageId}`;
    if (msg.messageIdHeader) return `mid:${msg.messageIdHeader}`;
    return `syn:${msg.receivedAt}@${msg.threadId}`;
  }

  /**
   * Claim this message for processing (EO167-F-4/F-5).
   *
   * - `claimed`: this sweep owns it (a new claim, or a takeover of a claim older
   *   than CLAIM_TTL_MS that never finished: its sweep crashed). `rulesDone`
   *   says the rules engine already ran for it on an earlier attempt.
   * - `done`: an earlier sweep finished it (processedAt set): skip. Also
   *   when a stale claim already used MAX_ATTEMPTS: it is finished as failed
   *   here (failedAt) instead of being retried again (EO168-R3-P2-1).
   * - `busy`: a live claim of another sweep: stop this mailbox here.
   *
   * A store error THROWS: the caller stops the mailbox's cursor at this message
   * and never skips it.
   */
  private async claimMessage(
    mb: MailboxAccount,
    key: string,
  ): Promise<
    | { state: 'claimed'; rulesDone: boolean; attempts: number }
    | { state: 'done' }
    | { state: 'busy' }
  > {
    return this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', async (tx) => {
      const now = new Date();
      const inserted = await tx.inboundProcessedMessage.createMany({
        data: [
          {
            workspaceId: mb.workspaceId,
            mailboxId: mb.id,
            messageKey: key,
            claimedAt: now,
            attempts: 1,
          },
        ],
        skipDuplicates: true,
      });
      if (inserted.count === 1) return { state: 'claimed', rulesDone: false, attempts: 1 } as const;
      const row = await tx.inboundProcessedMessage.findUnique({
        where: { mailboxId_messageKey: { mailboxId: mb.id, messageKey: key } },
      });
      if (!row) throw new Error('inbound claim row vanished');
      if (row.processedAt) return { state: 'done' } as const;
      if (now.getTime() - row.claimedAt.getTime() < CLAIM_TTL_MS) return { state: 'busy' } as const;
      if (row.attempts >= MAX_ATTEMPTS) {
        const gaveUp = await tx.inboundProcessedMessage.updateMany({
          where: { id: row.id, claimedAt: row.claimedAt, processedAt: null },
          data: { processedAt: now, failedAt: now },
        });
        if (gaveUp.count !== 1) return { state: 'busy' } as const;
        this.logger.warn(
          `inbound ${mb.emailAddress} message=${key} FAILED after ${row.attempts} attempts; finished, cursor moves on`,
        );
        return { state: 'done' } as const;
      }
      // A stale, unfinished claim: take it over. Conditional on the claimedAt we
      // read, so two sweeps cannot both take over the same claim.
      const attemptsAfterTakeover = row.attempts + 1;
      const taken = await tx.inboundProcessedMessage.updateMany({
        where: { id: row.id, claimedAt: row.claimedAt, processedAt: null },
        data: { claimedAt: now, attempts: { increment: 1 } },
      });
      return taken.count === 1
        ? ({
            state: 'claimed',
            rulesDone: row.rulesAppliedAt != null,
            attempts: attemptsAfterTakeover,
          } as const)
        : ({ state: 'busy' } as const);
    });
  }

  /** Stamp a claimed message's progress (rules ran / fully processed). */
  private async markMessage(
    mb: MailboxAccount,
    key: string,
    field: 'rulesAppliedAt' | 'processedAt',
  ): Promise<void> {
    await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
      tx.inboundProcessedMessage.updateMany({
        where: { mailboxId: mb.id, messageKey: key },
        data: { [field]: new Date() },
      }),
    );
  }

  /**
   * Poll one mailbox and process its new messages IN ORDER. Processing stops
   * at the first message that cannot be finished (claim store error, a live
   * claim of another sweep, a failed rules apply; a failed reply draft does
   * NOT stop it, see retryPendingDrafts); the cursor then advances only to the newest receivedAt strictly
   * older than that message, so the next poll re-delivers it (EO167-F-7).
   */
  private async pollOne(mb: MailboxAccount, mailboxRules?: MailRuleRow[]): Promise<number> {
    // Route the delta-poll by mailbox kind: external (Gmail/M365) via the
    // provider port, sovereign via James. Both return the same InboundPollResult.
    const result: InboundPollResult | MailProviderNeedsReconnect | null = this.mailProvider.handles(
      mb,
    )
      ? await this.mailProvider.pollInbound(mb, mb.inboundCursor)
      : await this.stalwart.pollInbound(mb.emailAddress, mb.inboundCursor);
    if (!result) return 0; // engine dormant / degrade-clean
    // EO-REFRESH-RECONNECT-1: the owner's sign-in session is gone. Stamp the
    // mailbox ONCE (conditional write) and log exactly one line (mailbox id +
    // reason code); a re-verdict after the recheck window only moves the stamp
    // forward and logs nothing.
    if ('needsReconnect' in result) {
      await this.recordNeedsReconnect(mb, result.reason);
      return 0;
    }
    // F2: a stamped mailbox polled again after the recheck window and got a
    // REAL poll result: the state is stale, clear both columns (fenced,
    // conditional on the stamp we read) and let the mailbox re-enter the
    // ordinary pool.
    if (mb.needsReconnectAt != null) {
      await this.clearNeedsReconnect(mb);
    }

    let processed = 0;
    let stoppedAt: InboundMessageRef | null = null;
    // Keys finished in THIS poll of THIS mailbox (a message listed twice).
    const seen = new Set<string>();
    const finished: string[] = [];
    for (const msg of result.newMessages) {
      const key = this.messageKey(msg);
      if (seen.has(key)) continue;
      const ok = await this.processMessage(mb, msg, key, mailboxRules);
      if (ok === 'stop') {
        stoppedAt = msg;
        break;
      }
      seen.add(key);
      finished.push(msg.receivedAt);
      if (ok === 'processed') processed += 1;
    }

    // Advance the persisted high-water mark (baseline included), fenced write.
    // Never past an unfinished message. Every delivered receivedAt is newer
    // than the prior cursor (the poll's own filter), so this never moves back.
    let cursor: string | null = result.cursor;
    if (stoppedAt) {
      const stop = stoppedAt.receivedAt;
      cursor = finished
        .filter((at) => at < stop)
        .reduce<string | null>((mx, at) => (mx == null || at > mx ? at : mx), null);
    }
    if (cursor && cursor !== mb.inboundCursor) {
      await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
        tx.mailboxAccount.update({ where: { id: mb.id }, data: { inboundCursor: cursor } }),
      );
    }
    return processed;
  }

  /**
   * EO-REFRESH-RECONNECT-1: record a needs-reconnect verdict. A FIRST verdict
   * stamps the mailbox once (conditional on needsReconnectAt still being null,
   * fenced through withWorkspace, so a race with a sign-in that just cleared
   * it is a no-op) and logs exactly one line: the mailbox id and the reason
   * code ONLY, never an email address, never a token. A RE-verdict on an
   * already-stamped row (the F2 recheck window) moves the stamp forward,
   * conditional on the stamp we read, and logs nothing.
   */
  private async recordNeedsReconnect(
    mb: MailboxAccount,
    reason: MailProviderNeedsReconnect['reason'],
  ): Promise<void> {
    const stamp = new Date();
    if (mb.needsReconnectAt == null) {
      // The opposite sign-in race also heals itself: if the owner signed in
      // just BEFORE this stamp (their clear ran first), the stamp outlives a
      // FRESH session. That is bounded: the F2 recheck window polls this
      // mailbox once more after NEEDS_RECONNECT_RECHECK_MS, that poll uses the
      // new refresh token, and a real result clears both columns (clearNeedsReconnect).
      const stamped = await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
        tx.mailboxAccount.updateMany({
          where: { id: mb.id, needsReconnectAt: null },
          data: { needsReconnectAt: stamp, needsReconnectReason: reason },
        }),
      );
      if (stamped.count === 1) {
        this.logger.warn(`inbound mailbox ${mb.id} needs reconnect: ${reason}`);
      }
      return;
    }
    await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
      tx.mailboxAccount.updateMany({
        where: { id: mb.id, needsReconnectAt: mb.needsReconnectAt },
        data: { needsReconnectAt: stamp, needsReconnectReason: reason },
      }),
    );
  }

  /**
   * F2: clear the needs-reconnect state after a successful recheck poll.
   * Conditional on the stamp we read (a concurrent re-stamp or a sign-in
   * clear wins), so this can never clobber a newer verdict.
   */
  private async clearNeedsReconnect(mb: MailboxAccount): Promise<void> {
    await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
      tx.mailboxAccount.updateMany({
        where: { id: mb.id, needsReconnectAt: mb.needsReconnectAt },
        data: { needsReconnectAt: null, needsReconnectReason: null },
      }),
    );
  }

  /** One message: claim, classify, rules, agent draft, finish. */
  private async processMessage(
    mb: MailboxAccount,
    msg: InboundMessageRef,
    key: string,
    mailboxRules?: MailRuleRow[],
  ): Promise<'processed' | 'skipped' | 'stop'> {
    const ref = `${mb.emailAddress} thread=${msg.threadId} message=${key}`;
    let claim: Awaited<ReturnType<InboundWatcherService['claimMessage']>>;
    try {
      claim = await this.claimMessage(mb, key);
    } catch (err) {
      // F-4: never process (or skip) a message whose claim was not recorded.
      this.logger.warn(`inbound claim failed for ${ref}: ${(err as Error).message}; cursor held`);
      return 'stop';
    }
    if (claim.state === 'done') return 'skipped';
    if (claim.state === 'busy') {
      this.logger.log(`inbound ${ref} is claimed by another sweep; cursor held`);
      return 'stop';
    }

    // The spam/sender-policy seam finally has a caller: ALLOW→INBOX, BLOCK→Spam,
    // else the (dormant-until-engine) SpamPort verdict; stamps the overlay + SoR.
    // Idempotent, so a retried message is simply re-classified.
    const classification = await this.triage.classifyInbound(mb.workspaceId, 'inbound-watcher', {
      threadId: msg.threadId,
      fromAddress: msg.fromAddress,
      subject: msg.subject,
    });
    const rulesKey = `${mb.id}|${key}`;
    if (claim.rulesDone) this.rulesRanUnstamped.delete(rulesKey);
    if (mailboxRules?.length && !claim.rulesDone) {
      // The RULES ENGINE seam: a failed apply leaves the message unfinished
      // and stops the mailbox here (the next sweep retries it). applyInbound's
      // own catch keeps the common case inside; this guard is the net.
      if (!this.rulesRanUnstamped.has(rulesKey)) {
        try {
          // Pass the full mailbox so external rule actions route to the provider.
          await this.rules.applyInbound(
            mb.workspaceId,
            mb.id,
            mb.emailAddress,
            msg,
            mailboxRules,
            mb,
          );
        } catch (err) {
          this.logger.warn(`rules apply failed for ${ref}: ${(err as Error).message}`);
          return this.release(mb, key, ref, claim.attempts);
        }
        this.rulesRanUnstamped.add(rulesKey);
      }
      // EO168-R2-P2-3: the rules ran; a failed STAMP is not a failed apply.
      // Remember it so the retry stamps without applying the rules again.
      try {
        await this.markMessage(mb, key, 'rulesAppliedAt');
        this.rulesRanUnstamped.delete(rulesKey);
      } catch (err) {
        this.logger.warn(
          `rules ran but the rules stamp failed for ${ref}: ${(err as Error).message}; rules will not re-run`,
        );
        return this.release(mb, key, ref, claim.attempts);
      }
    }
    // Public-contact mail must be classified BEFORE it reaches an agent. A
    // spam result is retained in the mailbox's Spam disposition for review,
    // but is never allowed to consume an agent/LLM turn or create a reply
    // draft. This is the actual routing boundary; the reply service's own
    // per-mailbox cap remains a second line of defence for mail classified
    // clean or when the spam engine is dormant.
    if (mb.ownerKind === 'AGENT' && classification.disposition !== MessageDisposition.SPAM) {
      // Reply-routing seam: an agent received mail. The AGENT-REPLY RUNTIME
      // drafts a reply into the approval queue (dormant unless
      // AGENT_REPLY_RUNTIME_ENABLED). Awaited and bounded (F-8); idempotent per
      // inbound message. EO168-R3-P2-1: a failed draft no longer holds the
      // message. Triage and rules already ran, so the message finishes and the
      // cursor moves; the draft is parked ('pending') and retried by later
      // sweeps with backoff until MAX_ATTEMPTS (retryPendingDrafts).
      const outcome = await this.runDraft(mb, msg);
      try {
        await this.finishMessage(mb, key, this.draftRecord(outcome, 1, msg, ref));
      } catch (err) {
        // The work ran but is not recorded as done: hold the cursor. After the
        // claim TTL a later sweep retakes it (rules are not re-applied and the
        // draft is idempotent).
        this.logger.warn(
          `inbound finish failed for ${ref}: ${(err as Error).message}; cursor held`,
        );
        return 'stop';
      }
      return 'processed';
    }

    try {
      await this.finishMessage(mb, key, {});
    } catch (err) {
      // The work ran but is not recorded as done: hold the cursor. After the
      // claim TTL a later sweep retakes it (rules are not re-applied).
      this.logger.warn(`inbound finish failed for ${ref}: ${(err as Error).message}; cursor held`);
      return 'stop';
    }
    return 'processed';
  }

  /** Mark a claimed message done, with its draft record when it has one. */
  private async finishMessage(
    mb: MailboxAccount,
    key: string,
    draft: Prisma.InboundProcessedMessageUpdateManyMutationInput,
  ): Promise<void> {
    await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
      tx.inboundProcessedMessage.updateMany({
        where: { mailboxId: mb.id, messageKey: key },
        data: { processedAt: new Date(), ...draft },
      }),
    );
  }

  /**
   * One bounded draft attempt. Never throws: a timeout is a `failed` outcome
   * and the draft is told to stop (EO168-R2-P3-3: no further LLM attempt, no
   * compose; an LLM call already in flight still runs out).
   */
  private async runDraft(mb: MailboxAccount, msg: InboundMessageRef): Promise<AgentReplyOutcome> {
    const deadline = new AbortController();
    try {
      return await withTimeout(
        this.agentReply.draftReplyOutcome(
          mb.workspaceId,
          { id: mb.id, emailAddress: mb.emailAddress, workspaceId: mb.workspaceId },
          msg,
          deadline.signal,
        ),
        DRAFT_TIMEOUT_MS,
        'agent-reply draft',
      );
    } catch (err) {
      deadline.abort();
      return { status: 'failed', reason: (err as Error).message };
    }
  }

  /**
   * The draft columns for attempt `attempt`'s outcome: settled (staged or
   * skipped), parked for a retry after a backoff, or failed for good at
   * MAX_ATTEMPTS. The inbound ref is kept only while a retry needs it.
   */
  private draftRecord(
    outcome: AgentReplyOutcome,
    attempt: number,
    msg: InboundMessageRef,
    ref: string,
  ): Prisma.InboundProcessedMessageUpdateManyMutationInput {
    if (outcome.status !== 'failed') {
      return {
        draftStatus: outcome.status,
        draftAttempts: attempt,
        draftRetryAt: null,
        draftMessage: Prisma.DbNull,
      };
    }
    if (attempt >= MAX_ATTEMPTS) {
      this.logger.warn(
        `agent-reply draft FAILED for ${ref} (attempt ${attempt}/${MAX_ATTEMPTS}): ${outcome.reason}; giving up`,
      );
      return {
        draftStatus: 'failed',
        draftAttempts: attempt,
        draftRetryAt: null,
        draftMessage: Prisma.DbNull,
      };
    }
    const retryAt = new Date(Date.now() + draftBackoffMs(attempt));
    this.logger.warn(
      `agent-reply draft FAILED for ${ref} (attempt ${attempt}/${MAX_ATTEMPTS}): ${outcome.reason}; ` +
        `retry after ${retryAt.toISOString()}`,
    );
    return {
      draftStatus: 'pending',
      draftAttempts: attempt,
      draftRetryAt: retryAt,
      draftMessage: msg as unknown as Prisma.InputJsonValue,
    };
  }

  /**
   * Retry this mailbox's parked drafts whose backoff ran out (EO168-R3-P2-1).
   * Each retry first takes a lease (draftRetryAt pushed out by CLAIM_TTL_MS and
   * draftAttempts incremented IN THE SAME WRITE, conditional on the value read,
   * so two sweeps never run the same retry and a crash mid-retry still burns
   * the attempt); a crash leaves the lease to expire and the draft is retried
   * UNTIL the counted draftAttempts reach MAX_ATTEMPTS: a due row at the cap is
   * finished as failed (never leased, its draft never runs again).
   * The draft itself is idempotent on its external_ref.
   */
  private async retryPendingDrafts(mb: MailboxAccount): Promise<void> {
    if (mb.ownerKind !== 'AGENT') return;
    const now = new Date();
    const due = await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
      tx.inboundProcessedMessage.findMany({
        where: { mailboxId: mb.id, draftStatus: 'pending', draftRetryAt: { lte: now } },
        orderBy: { draftRetryAt: 'asc' },
        take: DRAFT_RETRY_BATCH,
      }),
    );
    for (const row of due) {
      const ref = `${mb.emailAddress} message=${row.messageKey}`;
      // EO-168-G-3: the attempt count counted IN THE LEASE is the BOUND. A row
      // that already used MAX_ATTEMPTS (e.g. an attempt that killed the worker,
      // so the lease expired without settling) is finished as failed here and
      // its draft NEVER runs again.
      if (row.draftAttempts >= MAX_ATTEMPTS) {
        const gaveUp = await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
          tx.inboundProcessedMessage.updateMany({
            where: { id: row.id, draftStatus: 'pending', draftRetryAt: row.draftRetryAt },
            data: { draftStatus: 'failed', draftRetryAt: null, draftMessage: Prisma.DbNull },
          }),
        );
        if (gaveUp.count === 1) {
          this.logger.warn(
            `agent-reply draft FAILED for ${ref}: lease expired at attempt ` +
              `${row.draftAttempts}/${MAX_ATTEMPTS}; giving up`,
          );
        }
        continue;
      }
      const leased = await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
        tx.inboundProcessedMessage.updateMany({
          where: { id: row.id, draftStatus: 'pending', draftRetryAt: row.draftRetryAt },
          // EO-168-G-3: the attempt is COUNTED IN THE LEASE, so a crash or kill
          // during runDraft still burns one of MAX_ATTEMPTS (the record written
          // after the attempt sets draftAttempts to the same number, no re-inc).
          data: {
            draftRetryAt: new Date(Date.now() + CLAIM_TTL_MS),
            draftAttempts: { increment: 1 },
          },
        }),
      );
      if (leased.count !== 1) continue;
      const attempt = row.draftAttempts + 1;
      const msg = row.draftMessage as unknown as InboundMessageRef | null;
      const outcome: AgentReplyOutcome = msg?.threadId
        ? await this.runDraft(mb, msg)
        : { status: 'failed', reason: 'no stored message' };
      const record = msg?.threadId
        ? this.draftRecord(outcome, attempt, msg, ref)
        : this.draftRecord(outcome, MAX_ATTEMPTS, {} as InboundMessageRef, ref);
      await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
        tx.inboundProcessedMessage.updateMany({ where: { id: row.id }, data: record }),
      );
    }
  }

  /**
   * Hand an unfinished message back: park the claim so the next sweep may take
   * it over only after the rules-apply backoff of the recorded attempt count
   * (EO-168-G-1: it used to rewind claimedAt to the epoch, so the same message
   * was retried on EVERY sweep). Writing claimedAt = now - CLAIM_TTL_MS +
   * backoff keeps the claim looking live until now + backoff; the mailbox
   * still stops at this message and rulesAppliedAt is kept. Always stops the
   * mailbox at this message. Logs the message id only.
   */
  private async release(
    mb: MailboxAccount,
    key: string,
    ref: string,
    attempts: number,
  ): Promise<'stop'> {
    const backoff = rulesApplyBackoffMs(attempts);
    try {
      await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
        tx.inboundProcessedMessage.updateMany({
          where: { mailboxId: mb.id, messageKey: key, processedAt: null },
          data: { claimedAt: new Date(Date.now() - CLAIM_TTL_MS + backoff) },
        }),
      );
      this.logger.warn(
        `inbound retry parked message=${key} attempt=${attempts}/${MAX_ATTEMPTS} ` +
          `next try in ${Math.round(backoff / 60_000)} min`,
      );
    } catch (err) {
      // The claim stays live until CLAIM_TTL_MS; the message is retried then.
      this.logger.warn(`inbound claim release failed for ${ref}: ${(err as Error).message}`);
    }
    return 'stop';
  }
}
