import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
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
import { MailboxAccount, MessageDisposition } from '@prisma/client';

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
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { timeZone: BUSINESS_TIME_ZONE })
  async scheduledSweep(): Promise<void> {
    if (!inboundWatcherEnabled()) return; // inert until deliberately turned on
    if (this.running) return; // never overlap a slow sweep with the next tick
    this.running = true;
    try {
      const seen = await this.runSweep();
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
    const mailboxes = await this.prisma.systemClient.mailboxAccount.findMany({
      where: includeExternal ? { active: true } : { active: true, provider: 'stalwart' },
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
   * - `done`: an earlier sweep finished it (processedAt set): skip.
   * - `busy`: a live claim of another sweep: stop this mailbox here.
   *
   * A store error THROWS: the caller stops the mailbox's cursor at this message
   * and never skips it.
   */
  private async claimMessage(
    mb: MailboxAccount,
    key: string,
  ): Promise<{ state: 'claimed'; rulesDone: boolean } | { state: 'done' } | { state: 'busy' }> {
    return this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', async (tx) => {
      const now = new Date();
      const inserted = await tx.inboundProcessedMessage.createMany({
        data: [{ workspaceId: mb.workspaceId, mailboxId: mb.id, messageKey: key, claimedAt: now }],
        skipDuplicates: true,
      });
      if (inserted.count === 1) return { state: 'claimed', rulesDone: false } as const;
      const row = await tx.inboundProcessedMessage.findUnique({
        where: { mailboxId_messageKey: { mailboxId: mb.id, messageKey: key } },
      });
      if (!row) throw new Error('inbound claim row vanished');
      if (row.processedAt) return { state: 'done' } as const;
      if (now.getTime() - row.claimedAt.getTime() < CLAIM_TTL_MS) return { state: 'busy' } as const;
      // A stale, unfinished claim: take it over. Conditional on the claimedAt we
      // read, so two sweeps cannot both take over the same claim.
      const taken = await tx.inboundProcessedMessage.updateMany({
        where: { id: row.id, claimedAt: row.claimedAt, processedAt: null },
        data: { claimedAt: now },
      });
      return taken.count === 1
        ? ({ state: 'claimed', rulesDone: row.rulesAppliedAt != null } as const)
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
   * claim of another sweep, a failed rules apply, a failed or timed-out reply
   * draft); the cursor then advances only to the newest receivedAt strictly
   * older than that message, so the next poll re-delivers it (EO167-F-7).
   */
  private async pollOne(mb: MailboxAccount, mailboxRules?: MailRuleRow[]): Promise<number> {
    // Route the delta-poll by mailbox kind: external (Gmail/M365) via the
    // provider port, sovereign via James. Both return the same InboundPollResult.
    const result: InboundPollResult | null = this.mailProvider.handles(mb)
      ? await this.mailProvider.pollInbound(mb, mb.inboundCursor)
      : await this.stalwart.pollInbound(mb.emailAddress, mb.inboundCursor);
    if (!result) return 0; // engine dormant / degrade-clean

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
          return this.release(mb, key, ref);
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
        return this.release(mb, key, ref);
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
      // drafts a reply into the approval queue (never auto-sends; dormant
      // unless AGENT_REPLY_RUNTIME_ENABLED). Awaited and bounded: a failed or
      // timed-out draft (EO-SW-1, F-8) leaves the message unfinished so the
      // next sweep retries it; the draft is idempotent per inbound message.
      // EO168-R2-P3-3: on the timeout the draft is told to stop (no further
      // LLM attempt, no compose); an LLM call already in flight still runs
      // out (see draftReplyOutcome).
      let outcome: AgentReplyOutcome;
      const deadline = new AbortController();
      try {
        outcome = await withTimeout(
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
        outcome = { status: 'failed', reason: (err as Error).message };
      }
      if (outcome.status === 'failed') {
        this.logger.warn(`agent-reply draft FAILED for ${ref}: ${outcome.reason}; will retry`);
        return this.release(mb, key, ref);
      }
    }

    try {
      await this.markMessage(mb, key, 'processedAt');
    } catch (err) {
      // The work ran but is not recorded as done: hold the cursor. After the
      // claim TTL a later sweep retakes it (rules are not re-applied and the
      // draft is idempotent).
      this.logger.warn(`inbound finish failed for ${ref}: ${(err as Error).message}; cursor held`);
      return 'stop';
    }
    return 'processed';
  }

  /**
   * Hand an unfinished message back: expire the claim (claimedAt in the past)
   * so the next sweep takes it over at once, keeping rulesAppliedAt. Always
   * stops the mailbox at this message.
   */
  private async release(mb: MailboxAccount, key: string, ref: string): Promise<'stop'> {
    try {
      await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
        tx.inboundProcessedMessage.updateMany({
          where: { mailboxId: mb.id, messageKey: key, processedAt: null },
          data: { claimedAt: new Date(0) },
        }),
      );
    } catch (err) {
      // The claim stays live until CLAIM_TTL_MS; the message is retried then.
      this.logger.warn(`inbound claim release failed for ${ref}: ${(err as Error).message}`);
    }
    return 'stop';
  }
}
