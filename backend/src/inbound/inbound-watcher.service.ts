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
import { AgentReplyService } from '../agent-reply/agent-reply.service';
import { MailboxAccount, MessageDisposition, Prisma } from '@prisma/client';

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

    const seenInSweep = new Set<string>();
    let total = 0;
    for (const mb of mailboxes) {
      try {
        total += await this.pollOne(mb, rulesByMailbox.get(mb.id), seenInSweep);
      } catch (err) {
        this.logger.warn(`inbound poll failed for ${mb.emailAddress}: ${(err as Error).message}`);
      }
    }
    return total;
  }

  /**
   * The per-message dedupe key (Kit F92): the engine message id when the poll
   * provides one, else the RFC Message-ID, else a synthetic key. The engine id
   * and the header id are different namespaces, so they are namespaced too —
   * a collision between the two would silently suppress a real message.
   */
  private messageKey(msg: InboundMessageRef): string {
    if (msg.messageId) return `id:${msg.messageId}`;
    if (msg.messageIdHeader) return `mid:${msg.messageIdHeader}`;
    return `syn:${msg.receivedAt}@${msg.threadId}`;
  }

  /**
   * Claim this message for processing: upsert the per-message record (UNIQUE
   * per mailbox+key) and report whether THIS sweep wrote it. A crash mid-batch
   * re-delivers the same message on the next sweep; the record (written BEFORE
   * classification) makes the re-run a no-op instead of a re-draft + re-apply
   * of rules. The upsert also stamps claimedAt on every (re)claim so a sweep
   * that dies BEFORE the claim is written can be told apart from one that died
   * AFTER it (that one keeps its claim and is not re-drafted).
   */
  private async claimMessage(
    mb: MailboxAccount,
    key: string,
  ): Promise<{ claimed: boolean; alreadyProcessed: boolean }> {
    try {
      const existing = await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
        tx.inboundProcessedMessage.findUnique({
          where: { mailboxId_messageKey: { mailboxId: mb.id, messageKey: key } },
          select: { id: true },
        }),
      );
      if (existing) return { claimed: true, alreadyProcessed: true };
      await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
        tx.inboundProcessedMessage.create({
          data: { workspaceId: mb.workspaceId, mailboxId: mb.id, messageKey: key },
        }),
      );
      return { claimed: true, alreadyProcessed: false };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return { claimed: true, alreadyProcessed: true }; // a concurrent writer won
      }
      // A record-store failure must not drop the message: process it and let
      // the next sweep's re-delivery be the one that gets deduped.
      this.logger.warn(`inbound dedupe record failed for ${mb.emailAddress}: ${(err as Error).message}`);
      return { claimed: false, alreadyProcessed: false };
    }
  }

  /** The sweep's in-memory dedupe set: a message key this sweep already
   *  claimed. Protects only WITHIN a sweep (the durable record protects
   *  ACROSS sweeps); a synthetic-key collision (two no-id messages in the
   *  same millisecond + thread) must not be mistaken for a re-delivery. */
  private async pollOne(mb: MailboxAccount, mailboxRules?: MailRuleRow[], seenInSweep?: Set<string>): Promise<number> {
    // Route the delta-poll by mailbox kind: external (Gmail/M365) via the
    // provider port, sovereign via James. Both return the same InboundPollResult.
    const result: InboundPollResult | null = this.mailProvider.handles(mb)
      ? await this.mailProvider.pollInbound(mb, mb.inboundCursor)
      : await this.stalwart.pollInbound(mb.emailAddress, mb.inboundCursor);
    if (!result) return 0; // engine dormant / degrade-clean

    let processed = 0;
    let failed = false;
    let lastClaimedAt: string | null = null;
    for (const msg of result.newMessages) {
      // Per-message claim BEFORE any side effect (Kit F92): the cursor alone
      // only protects against re-delivery AFTER a clean batch; a crash mid-batch
      // re-delivers the tail, and only this record makes the re-run a no-op.
      // The claim is the UPDERT: it reports whether the record already existed
      // (this sweep or an earlier one), so a crashed mid-batch re-run skips the
      // message instead of re-drafting + re-applying rules.
      const key = this.messageKey(msg);
      if (seenInSweep?.has(key)) continue; // same message delivered twice in one poll
      const { claimed, alreadyProcessed } = await this.claimMessage(mb, key);
      if (!claimed) continue; // store down: process anyway, dedupe on the next sweep
      if (alreadyProcessed) continue;
      seenInSweep?.add(key);
      processed += 1;

      // The spam/sender-policy seam finally has a caller: ALLOW→INBOX, BLOCK→Spam,
      // else the (dormant-until-engine) SpamPort verdict; stamps the overlay + SoR.
      const classification = await this.triage.classifyInbound(mb.workspaceId, 'inbound-watcher', {
        threadId: msg.threadId,
        fromAddress: msg.fromAddress,
        subject: msg.subject,
      });
      let rulesOk = true;
      if (mailboxRules?.length) {
        // The RULES ENGINE seam: a rules failure must never block triage of
        // the remaining messages, so a FAILED apply releases the claim (the
        // next sweep re-applies) and stops the cursor at the last PROCESSED
        // message. applyInbound's own catch keeps the common case inside;
        // this guard is the belt-and-braces net.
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
          rulesOk = false;
          this.logger.warn(`rules apply failed for ${mb.emailAddress}: ${(err as Error).message}`);
        }
        if (!rulesOk) {
          await this.releaseMessage(mb, key);
          processed -= 1;
          failed = true;
          break;
        }
      }
      lastClaimedAt = msg.receivedAt;
      // Public-contact mail must be classified BEFORE it reaches an agent. A
      // spam result is retained in the mailbox's Spam disposition for review,
      // but is never allowed to consume an agent/LLM turn or create a reply
      // draft. This is the actual routing boundary; the reply service's own
      // per-mailbox cap remains a second line of defence for mail classified
      // clean or when the spam engine is dormant.
      let draftOk = true;
      if (mb.ownerKind === 'AGENT' && classification.disposition !== MessageDisposition.SPAM) {
        // Reply-routing seam: an agent received mail. The AGENT-REPLY RUNTIME
        // consumes this hand-off — it drafts a reply into the approval queue
        // (never auto-sends; dormant unless AGENT_REPLY_RUNTIME_ENABLED).
        this.logger.log(
          `inbound → AGENT ${mb.emailAddress} thread=${msg.threadId} from=${msg.fromAddress ?? '?'} (reply-routing seam)`,
        );
        // Awaited here (no longer fire-and-forget): a FAILED draft (a THROW)
        // must not advance the cursor past its message (EO-SW-1) — the claim
        // is rolled back so the next sweep re-drafts it, and the message id
        // is in the log line. Triage of the remaining messages still proceeds.
        // A NULL result is NOT a failure: it means the runtime is dormant,
        // gated off, or the mail is self-addressed/no-sender, all of which
        // are terminal decisions, not lost work.
        try {
          await this.agentReply.draftReplyForInbound(
            mb.workspaceId,
            { id: mb.id, emailAddress: mb.emailAddress, workspaceId: mb.workspaceId },
            msg,
          );
        } catch (err) {
          draftOk = false;
          this.logger.warn(
            `agent-reply draft FAILED for ${mb.emailAddress} thread=${msg.threadId} ` +
              `message=${msg.messageId ?? msg.messageIdHeader ?? msg.receivedAt}: ${(err as Error).message}`,
          );
        }
      }
      if (!draftOk) {
        // Undo the claim: the message is NOT processed, so the next sweep
        // re-delivers it and re-drafts the reply. The messages already
        // processed before this one keep their claims (idempotent).
        await this.releaseMessage(mb, key);
        processed -= 1;
        failed = true;
        break;
      }
    }

    // Advance the persisted high-water mark (baseline included) — fenced
    // write. Stops at the last PROCESSED message: a failed draft or rules
    // apply rolls its own claim back, so the cursor never covers an
    // unprocessed message. The cursor is a timestamp fence, not a message
    // list: advancing it to the newest PROCESSED message's receivedAt keeps
    // the next poll window small without re-delivering the failed tail.
    const cursor = failed
      ? null
      : lastClaimedAt && lastClaimedAt >= (mb.inboundCursor ?? '')
        ? lastClaimedAt
        : result.cursor;
    if (cursor && cursor !== mb.inboundCursor) {
      await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
        tx.mailboxAccount.update({ where: { id: mb.id }, data: { inboundCursor: cursor } }),
      );
    }
    return processed;
  }

  /** Roll a per-message claim back so the next sweep re-processes the message. */
  private async releaseMessage(mb: MailboxAccount, key: string): Promise<void> {
    try {
      await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
        tx.inboundProcessedMessage.deleteMany({
          where: { mailboxId: mb.id, messageKey: key },
        }),
      );
    } catch (err) {
      // The message stays claimed; the next sweep skips it (dedupe) but the
      // reply was already attempted. A rare, bounded loss; log for the sweep.
      this.logger.warn(`inbound dedupe release failed for ${mb.emailAddress}: ${(err as Error).message}`);
    }
  }
}
