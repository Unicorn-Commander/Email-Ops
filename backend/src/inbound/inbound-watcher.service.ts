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
   * and the header id are different namespaces, so they are namespaced too —
   * a collision between the two would silently suppress a real message.
   */
  private messageKey(msg: InboundMessageRef): string {
    if (msg.messageId) return `id:${msg.messageId}`;
    if (msg.messageIdHeader) return `mid:${msg.messageIdHeader}`;
    return `syn:${msg.receivedAt}@${msg.threadId}`;
  }

  /**
   * Claim this message for processing: insert the per-message record (UNIQUE
   * per mailbox+key) and return true only for the FIRST writer. A crash
   * mid-batch re-delivers the same message on the next sweep; the record
   * (written BEFORE classification) makes the re-run a no-op instead of a
   * re-draft + re-apply of rules.
   */
  private async claimMessage(mb: MailboxAccount, key: string): Promise<boolean> {
    try {
      await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
        tx.inboundProcessedMessage.create({
          data: { workspaceId: mb.workspaceId, mailboxId: mb.id, messageKey: key },
        }),
      );
      return true;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return false; // already processed (this or an earlier sweep)
      }
      // A record-store failure must not drop the message: process it and let
      // the next sweep's re-delivery be the one that gets deduped.
      this.logger.warn(`inbound dedupe record failed for ${mb.emailAddress}: ${(err as Error).message}`);
      return true;
    }
  }

  private async pollOne(mb: MailboxAccount, mailboxRules?: MailRuleRow[]): Promise<number> {
    // Route the delta-poll by mailbox kind: external (Gmail/M365) via the
    // provider port, sovereign via James. Both return the same InboundPollResult.
    const result: InboundPollResult | null = this.mailProvider.handles(mb)
      ? await this.mailProvider.pollInbound(mb, mb.inboundCursor)
      : await this.stalwart.pollInbound(mb.emailAddress, mb.inboundCursor);
    if (!result) return 0; // engine dormant / degrade-clean

    let processed = 0;
    for (const msg of result.newMessages) {
      // Per-message claim BEFORE any side effect (Kit F92): the cursor alone
      // only protects against re-delivery AFTER a clean batch; a crash mid-batch
      // re-delivers the tail, and only this record makes the re-run a no-op.
      if (!(await this.claimMessage(mb, this.messageKey(msg)))) continue;
      processed += 1;

      // The spam/sender-policy seam finally has a caller: ALLOW→INBOX, BLOCK→Spam,
      // else the (dormant-until-engine) SpamPort verdict; stamps the overlay + SoR.
      const classification = await this.triage.classifyInbound(mb.workspaceId, 'inbound-watcher', {
        threadId: msg.threadId,
        fromAddress: msg.fromAddress,
        subject: msg.subject,
      });
      if (mailboxRules?.length) {
        // The RULES ENGINE seam: applyInbound catches internally (degrade-clean),
        // and this guard is belt-and-braces — a rules failure must never block
        // triage of the remaining messages or the cursor advance below.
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
          this.logger.warn(`rules apply failed for ${mb.emailAddress}: ${(err as Error).message}`);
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
        // consumes this hand-off — it drafts a reply into the approval queue
        // (never auto-sends; dormant unless AGENT_REPLY_RUNTIME_ENABLED).
        this.logger.log(
          `inbound → AGENT ${mb.emailAddress} thread=${msg.threadId} from=${msg.fromAddress ?? '?'} (reply-routing seam)`,
        );
        // Fire-and-forget (same doctrine as the rules applicator above): the
        // service is degrade-clean internally, and this try/catch + .catch is
        // belt-and-braces — a draft failure (or a slow LLM turn) must NEVER
        // block triage of the remaining messages or the cursor advance below.
        try {
          void this.agentReply
            .draftReplyForInbound(
              mb.workspaceId,
              { id: mb.id, emailAddress: mb.emailAddress, workspaceId: mb.workspaceId },
              msg,
            )
            .catch((err) =>
              this.logger.warn(
                `agent-reply draft failed for ${mb.emailAddress}: ${(err as Error).message}`,
              ),
            );
        } catch (err) {
          this.logger.warn(
            `agent-reply hook failed for ${mb.emailAddress}: ${(err as Error).message}`,
          );
        }
      }
    }

    // Advance the persisted high-water mark (baseline included) — fenced write.
    if (result.cursor && result.cursor !== mb.inboundCursor) {
      await this.prisma.withWorkspace(mb.workspaceId, 'inbound-watcher', (tx) =>
        tx.mailboxAccount.update({ where: { id: mb.id }, data: { inboundCursor: result.cursor } }),
      );
    }
    return processed;
  }
}
