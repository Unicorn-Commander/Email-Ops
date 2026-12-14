import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  AgentInboxState,
  AgentActionKind,
  CleanupBatchState,
  EmailMessageStatus,
  MailboxAccount,
  MembershipStatus,
  Prisma,
  ScheduledSend,
  ScheduledSendState,
  SnoozedThread,
  SnoozedThreadState,
} from '@prisma/client';
import { EmailService, NO_MAILBOX_TO_SEND_FROM } from '../email/email.service';
import {
  isWorkspaceInactiveError,
  WORKSPACE_INACTIVE_SEND_REASON,
} from '../common/workspace/membership.service';
import { ExternalImapProvider } from '../external-imap/external-imap.provider';
import { businessDayWindow } from '../common/business-time';
import { ComposeInput } from '../email/email.types';
import {
  SEND_EXCEEDS_CAP_CODE,
  isSendCapLockTimeoutError,
  isSendExceedsCapError,
  isWorkspaceSendCapError,
  sendCapDeferralMs,
} from '../email/workspace-send-cap';
import { composeCallerFromUser } from '../email/reserved-compose-source';
import { validateComposeAttachments } from '../email/compose-attachments';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { assertUnderWorkspaceCap } from '../common/workspace-cap-guard';
import { StalwartPort } from '../stalwart/stalwart.port';
import { ucUidOf } from '../common/workspace/workspace.util';
import { mayActThroughMailbox } from '../common/mailbox/mailbox-fence';
import { resolveMailboxScope } from '../common/mailbox/mailbox-scope';
import {
  ScheduleCreatorPrincipal,
  ScheduledSendPayload,
  ScheduledSendView,
  SchedulingUser,
  SnoozedThreadView,
  SnoozeThreadInput,
} from './scheduling.types';

const SCHEDULER_SOURCE = 'email-ops-client';
/** Not in the trusted compose set, so an agent replay cannot skip the send gate. */
const SCHEDULER_AGENT_SOURCE = 'scheduled-agent';

/**
 * EO-COST-2e: the workspace's default PENDING scheduled-send cap. The guard is
 * the SAME one the agent/mailbox creates use (race-free: advisory lock in the
 * same transaction as the insert); the dial is a code DEFAULT, not a policy
 * column, so this stays a hard backstop.
 */
export const DEFAULT_MAX_PENDING_SCHEDULED_SENDS = 50;

/**
 * EO-TWICE-N1: how old an approval claim (approvedByUcUid set, no result) must
 * be before the sweep treats it as a crashed approval and fails the batch.
 * Well above any legitimate engine round-trip so an in-flight cleanup is
 * never reaped.
 */
export const STUCK_APPROVED_CLEANUP_BATCH_MS = 30 * 60_000;

/** Env dial (whole minutes) overriding the sweep window; default 30. */
export const STUCK_APPROVED_CLEANUP_BATCH_MINUTES_ENV = 'CLEANUP_STUCK_CLAIM_MINUTES';

/** The sweep window in ms: env override in minutes, else the 30-minute default. */
export function stuckApprovedCleanupBatchMs(): number {
  const raw = Number.parseInt(process.env[STUCK_APPROVED_CLEANUP_BATCH_MINUTES_ENV] ?? '', 10);
  const defaultMinutes = STUCK_APPROVED_CLEANUP_BATCH_MS / 60_000;
  const minutes = Number.isFinite(raw) && raw > 0 ? raw : defaultMinutes;
  return minutes * 60_000;
}

/** The reason recorded on a batch the EO-TWICE-N1 sweep fails. */
export function stuckApprovedCleanupBatchReason(windowMs: number): string {
  const minutes = Math.round(windowMs / 60_000);
  return (
    `cleanup claimed but no result after ${minutes} minutes; ` +
    'nothing was executed after the claim, re-run the cleanup'
  );
}

/**
 * EO-STATUS-GUARD-1C (P3-a): the detail recorded on the audit line written
 * when a stuck CLEANUP inbox item is returned to PENDING.
 */
export function stuckApprovedCleanupItemReason(windowMs: number): string {
  const minutes = Math.round(windowMs / 60_000);
  return (
    `cleanup approval reclaimed after ${minutes} minutes: claimed ` +
    '(APPROVED, no review stamp) but never completed; item returned to PENDING for a retry'
  );
}

@Injectable()
export class SchedulingService {
  private readonly logger = new Logger(SchedulingService.name);
  // A claim older than this is treated as abandoned (worker died mid-send) and
  // is reclaimed on the next sweep. Well above the multi-second send window so a
  // legitimately in-flight send is never reaped; the 30s worker retries after.
  private static readonly CLAIM_TTL_MS = 5 * 60 * 1000;
  private static readonly MAX_SEND_ATTEMPTS = 3;
  private static readonly SEND_RETRY_DELAYS_MS = [60_000, 5 * 60_000];

  constructor(
    private readonly prisma: PrismaService,
    private readonly stalwart: StalwartPort,
    private readonly mailProvider: MailProviderPort,
    private readonly email: EmailService,
    @Optional() private readonly externalImap?: ExternalImapProvider,
  ) {}

  async reconcileAgentInboxClaims(now = new Date(), take = 50): Promise<number> {
    const cutoff = new Date(now.getTime() - 10 * 60_000);
    const rows = await this.prisma.systemClient.agentInboxItem.findMany({
      where: {
        kind: 'EMAIL',
        state: AgentInboxState.APPROVED,
        message: {
          is: {
            status: EmailMessageStatus.QUEUED,
            updatedAt: { lt: cutoff },
            providerMessageId: null,
          },
        },
      },
      select: {
        id: true,
        workspaceId: true,
        draftedBy: true,
        messageId: true,
        payload: true,
        message: {
          select: {
            outboundMessageId: true,
            mailboxAccountId: true,
            sendAt: true,
            sendAttempts: true,
          },
        },
      },
      take,
    });
    let recovered = 0;
    for (const row of rows) {
      if (!row.messageId || !row.message) continue;
      const claimed = await this.prisma.systemClient.emailMessage.updateMany({
        where: {
          id: row.messageId,
          status: EmailMessageStatus.QUEUED,
          updatedAt: { lt: cutoff },
          providerMessageId: null,
        },
        data: { updatedAt: now },
      });
      if (!claimed.count) continue;
      const mailbox = row.message.mailboxAccountId
        ? await this.prisma.systemClient.mailboxAccount.findFirst({
            where: { id: row.message.mailboxAccountId, workspaceId: row.workspaceId },
          })
        : null;
      let found: boolean | null = null;
      try {
        if (mailbox && row.message.outboundMessageId) {
          if (mailbox.provider === 'external_imap') {
            found = this.externalImap
              ? await this.externalImap.findSentByMessageId(mailbox, row.message.outboundMessageId)
              : null;
          } else if (!this.mailProvider.handles(mailbox) && this.stalwart.isConfigured()) {
            // The folder API searches free text, not the Message-ID header.
            // Inspect an exhaustive Sent page and compare the actual header.
            // A missing folder or a partial page cannot prove absence.
            const listed = await this.stalwart.listFolderThreads(mailbox.emailAddress, {
              folder: 'sent',
              query: '',
              limit: 100,
              offset: 0,
            });
            if (listed.total !== undefined && listed.total <= listed.threads.length) {
              found = false;
              for (const thread of listed.threads) {
                const detail = await this.stalwart.getThreadDetail(mailbox.emailAddress, thread.id);
                if (detail.length === 0) {
                  found = null;
                  break;
                }
                if (
                  detail.some(
                    (message) =>
                      message.messageIdHeader?.replace(/^<|>$/g, '') ===
                      row.message?.outboundMessageId?.replace(/^<|>$/g, ''),
                  )
                ) {
                  found = true;
                  break;
                }
              }
            }
          }
        }
      } catch {
        found = null;
      }
      await this.prisma.withWorkspace(row.workspaceId, null, async (tx) => {
        const status =
          found === true
            ? EmailMessageStatus.SENT
            : found === false
              ? row.message!.sendAt
                ? EmailMessageStatus.FAILED
                : EmailMessageStatus.PENDING_APPROVAL
              : EmailMessageStatus.UNKNOWN_OUTCOME;
        const retryAt =
          found === false && row.message!.sendAt && row.message!.sendAttempts < 3
            ? new Date(now.getTime() + 5 * 60_000)
            : null;
        const changed = await tx.emailMessage.updateMany({
          where: { id: row.messageId!, status: EmailMessageStatus.QUEUED },
          data: {
            status,
            sendFailureReason:
              found === true
                ? null
                : found === false
                  ? 'Recovered claim: not found in Sent'
                  : 'UNKNOWN_OUTCOME',
            ...(found === true ? { sentAt: now } : {}),
            ...(retryAt ? { sendAt: retryAt } : {}),
          },
        });
        if (!changed.count) return;
        if (retryAt) {
          const payload =
            row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
              ? (row.payload as Record<string, unknown>)
              : {};
          await tx.agentInboxItem.update({
            where: { id: row.id },
            data: {
              payload: { ...payload, sends_at: retryAt.toISOString() } as Prisma.InputJsonValue,
            },
          });
        }
        if (found === null || (found === false && (!retryAt || !row.message!.sendAt))) {
          await tx.agentInboxItem.update({
            where: { id: row.id },
            data: { state: AgentInboxState.PENDING },
          });
        }
        await tx.agentActionEvent.create({
          data: {
            workspaceId: row.workspaceId,
            kind: AgentActionKind.SEND_RECOVERED,
            agentKey: row.draftedBy,
            messageId: row.messageId,
            detail:
              found === true
                ? 'Found in Sent'
                : found === false
                  ? 'Not found in Sent; retryable'
                  : 'Sent lookup unavailable; outcome unknown',
          },
        });
      });
      recovered++;
    }
    return recovered;
  }

  /**
   * EO-TWICE-N1: a cleanup batch whose approval was CLAIMED (approvedByUcUid
   * set, state still PENDING, no engine result) but whose process died before
   * the result write can never be approved again: the claim predicate
   * (approvedByUcUid IS NULL) now excludes it forever. This sweep fails such
   * batches once the claim is older than the sweep window (default 30 minutes,
   * env-overridable via CLEANUP_STUCK_CLAIM_MINUTES) and no result came back.
   * Existing status values and columns only; the reason is recorded in the
   * batch's own result JSON. One WARN is logged per failed batch.
   */
  async sweepStuckApprovedCleanupBatches(now = new Date(), take = 50): Promise<number> {
    const windowMs = stuckApprovedCleanupBatchMs();
    const cutoff = new Date(now.getTime() - windowMs);
    const reason = stuckApprovedCleanupBatchReason(windowMs);
    const rows = await this.prisma.systemClient.cleanupBatch.findMany({
      where: {
        state: CleanupBatchState.PENDING,
        approvedByUcUid: { not: null },
        result: { equals: Prisma.DbNull },
        updatedAt: { lt: cutoff },
      },
      select: { id: true, workspaceId: true, approvedByUcUid: true },
      take,
    });
    let failed = 0;
    for (const row of rows) {
      // Conditional re-check inside the tenant fence: only a STILL-stuck row
      // flips (same state, the SAME claim that was scanned, still no result),
      // so a result or a re-claim that landed between scan and write wins.
      const updated = await this.prisma.withWorkspace(row.workspaceId, 'scheduling-sweep', (tx) =>
        tx.cleanupBatch.updateMany({
          where: {
            id: row.id,
            workspaceId: row.workspaceId,
            state: CleanupBatchState.PENDING,
            approvedByUcUid: row.approvedByUcUid,
            result: { equals: Prisma.DbNull },
            updatedAt: { lt: cutoff },
          },
          data: {
            state: CleanupBatchState.FAILED,
            result: {
              completed: 0,
              failed: 0,
              bytes_freed: 0,
              total_attempted: 0,
              reason,
            } as Prisma.InputJsonValue,
          },
        }),
      );
      if (updated.count === 1) {
        failed += 1;
        this.logger.warn(
          `cleanup-batch sweep: batch=${row.id} workspace=${row.workspaceId}: ${reason}`,
        );
      }
    }
    // EO-STATUS-GUARD-1C (P3-a): the same sweep window also reclaims stuck
    // CLEANUP inbox items (see reclaimStuckApprovedCleanupItems), so a process
    // death during a native bulk move — or a failed final stamp/audit tx —
    // cannot strand an item APPROVED with reviewedAt null forever.
    const reclaimedItems = await this.reclaimStuckApprovedCleanupItems(now, take);
    return failed + reclaimedItems;
  }

  /**
   * EO-STATUS-GUARD-1C (P3-a): CLEANUP approve claims PENDING → APPROVED
   * before the external James moves run (#216 shape). A process death during
   * the bulk move, or a failed final stamp/audit transaction, therefore
   * leaves the item APPROVED with reviewedAt null — and the approve preamble
   * treats non-PENDING as already decided, so nothing ever retries it. This
   * sweep finds such items once the claim is older than the SAME window the
   * stuck-batch sweep uses (default 30 minutes, env-overridable via
   * CLEANUP_STUCK_CLAIM_MINUTES) and returns them to PENDING with an audit
   * line, workspace-scoped. The re-check is conditional on the exact row the
   * scan read (state, reviewedAt null, the same updatedAt), so a late
   * completion that stamps between scan and write wins. If the reclaimed
   * item's original approval was still alive and stamps after the reclaim,
   * its unconditional final write re-APPROVES with full attribution — the
   * truthful outcome (the work really ran). Existing status values only; the
   * audit row reuses SEND_RECOVERED, the log's established recovery kind
   * (a dedicated kind would need a migration, out of scope here).
   */
  async reclaimStuckApprovedCleanupItems(now = new Date(), take = 50): Promise<number> {
    // Defensive: some hermetic test doubles build a partial systemClient.
    const inbox = (
      this.prisma.systemClient as unknown as {
        agentInboxItem?: { findMany?: unknown };
      }
    ).agentInboxItem;
    if (!inbox || typeof inbox.findMany !== 'function') return 0;

    const windowMs = stuckApprovedCleanupBatchMs();
    const cutoff = new Date(now.getTime() - windowMs);
    const rows = await this.prisma.systemClient.agentInboxItem.findMany({
      where: {
        kind: 'CLEANUP',
        state: AgentInboxState.APPROVED,
        reviewedAt: null,
        updatedAt: { lt: cutoff },
      },
      select: { id: true, workspaceId: true, draftedBy: true, updatedAt: true },
      take,
    });
    let reclaimed = 0;
    for (const row of rows) {
      const reason = stuckApprovedCleanupItemReason(windowMs);
      const updated = await this.prisma.withWorkspace(
        row.workspaceId,
        'scheduling-sweep',
        async (tx) => {
          // Conditional re-check inside the tenant fence: only the STILL-stuck
          // row flips (same claim marker this scan read).
          const flipped = await tx.agentInboxItem.updateMany({
            where: {
              id: row.id,
              workspaceId: row.workspaceId,
              state: AgentInboxState.APPROVED,
              reviewedAt: null,
              updatedAt: row.updatedAt,
            },
            data: {
              state: AgentInboxState.PENDING,
              reviewedByUcUid: null,
              reviewNote: null,
            },
          });
          if (flipped.count === 1) {
            await tx.agentActionEvent.create({
              data: {
                workspaceId: row.workspaceId,
                kind: AgentActionKind.SEND_RECOVERED,
                agentKey: row.draftedBy,
                messageId: null,
                detail: reason,
              },
            });
          }
          return flipped.count;
        },
      );
      if (updated === 1) {
        reclaimed += 1;
        this.logger.warn(
          `cleanup-item sweep: item=${row.id} workspace=${row.workspaceId}: ${reason}`,
        );
      }
    }
    return reclaimed;
  }

  async snoozeThread(
    user: SchedulingUser,
    input: SnoozeThreadInput,
  ): Promise<{ snoozed: boolean; item: SnoozedThreadView | null }> {
    const ucUid = ucUidOf(user);
    // Reject an invalid `until` BEFORE the (committed, external) archive move, so a
    // bad time never strands the thread out of Inbox with no SnoozedThread row.
    // REST validates via @IsISO8601; this covers the MCP + any other caller.
    if (!Number.isFinite(input.until.getTime())) return { snoozed: false, item: null };
    const mailbox = await this.resolveSovereignMailboxForCaller(
      input.workspaceId,
      ucUid,
      input.mailboxId,
    );
    if (!mailbox || !this.stalwart.isConfigured()) return { snoozed: false, item: null };

    // Capture the subject for the Snoozed view BEFORE the archive move (the thread
    // is still in Inbox and definitely locatable). Best-effort + degrade-clean.
    const subject = await this.resolveSnoozeSubject(input, mailbox.emailAddress);

    const hidden = await this.stalwart.moveThreadToFolder(
      mailbox.emailAddress,
      input.threadId,
      'archive',
    );
    if (!hidden) return { snoozed: false, item: null };

    const row = await this.prisma.withWorkspace(input.workspaceId, ucUid, async (tx) =>
      tx.snoozedThread.create({
        data: {
          workspaceId: input.workspaceId,
          mailboxId: input.mailboxId,
          threadId: input.threadId,
          snoozeUntil: input.until,
          subject,
          createdBy: ucUid || null,
        },
      }),
    );
    return { snoozed: true, item: this.snoozedView(row) };
  }

  async unsnooze(
    user: SchedulingUser,
    workspaceId: string,
    id: string,
  ): Promise<{ unsnoozed: boolean }> {
    const ucUid = ucUidOf(user);
    const row = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.snoozedThread.findFirst({ where: { id, workspaceId, state: SnoozedThreadState.ACTIVE } }),
    );
    if (!row) return { unsnoozed: false };

    const mailbox = await this.resolveSovereignMailboxForCaller(workspaceId, ucUid, row.mailboxId);
    if (!mailbox || !this.stalwart.isConfigured()) return { unsnoozed: false };

    // EO-STATUS-GUARD-1 (S5): claim ACTIVE → CANCELLED BEFORE the external James
    // move so two racing unsnoozes of the same row move it exactly once (the
    // loser's claim matches 0 rows). The claim stamps surfacingAt as its
    // claimed-at marker: a row stranded CANCELLED with the marker still set is
    // a crash between claim and confirm, and surfaceDueSnoozes re-claims it
    // after the claim TTL (moves are idempotent). Every failure path releases
    // the claim back to ACTIVE (guarded on the marker, so it can never
    // resurrect a legitimate CANCELLED) — the same net state as the old "move
    // first, flip on success" order. A hard move error still surfaces to the
    // caller, after the release.
    const claimedAt = new Date();
    const claimed = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.snoozedThread.updateMany({
        where: { id, workspaceId, state: SnoozedThreadState.ACTIVE },
        data: { state: SnoozedThreadState.CANCELLED, surfacingAt: claimedAt },
      }),
    );
    if (claimed.count === 0) return { unsnoozed: false };

    let restored: boolean;
    try {
      restored = await this.stalwart.moveThreadToFolder(
        mailbox.emailAddress,
        row.threadId,
        'inbox',
      );
    } catch (error) {
      await this.releaseUnsnoozeClaim(workspaceId, ucUid, id, claimedAt);
      throw error;
    }
    if (!restored) {
      await this.releaseUnsnoozeClaim(workspaceId, ucUid, id, claimedAt);
      return { unsnoozed: false };
    }
    // Confirm the move: clear the claimed-at marker so this row is a
    // legitimate terminal CANCELLED, not a crash-recovery candidate. If this
    // write fails, the stale-marker path in surfaceDueSnoozes re-moves the
    // thread (idempotent) and the row ends SURFACED — never lost.
    await this.prisma
      .withWorkspace(workspaceId, ucUid, (tx) =>
        tx.snoozedThread.updateMany({
          where: { id, workspaceId, state: SnoozedThreadState.CANCELLED, surfacingAt: claimedAt },
          data: { surfacingAt: null },
        }),
      )
      .catch((error: unknown) =>
        this.logger.warn(`unsnooze confirm failed for ${id}: ${(error as Error).message}`),
      );
    return { unsnoozed: true };
  }

  /** Release an unsnooze claim back to ACTIVE. Guarded on the claimed-at
   *  marker so a late failure can never resurrect a legitimate CANCELLED (or
   *  another worker's claim) on the same row. A failed release leaves the
   *  stale marker in place — surfaceDueSnoozes retries it after the TTL. */
  private async releaseUnsnoozeClaim(
    workspaceId: string,
    ucUid: string | null,
    id: string,
    claimedAt: Date,
  ): Promise<void> {
    await this.prisma
      .withWorkspace(workspaceId, ucUid, (tx) =>
        tx.snoozedThread.updateMany({
          where: { id, workspaceId, state: SnoozedThreadState.CANCELLED, surfacingAt: claimedAt },
          data: { state: SnoozedThreadState.ACTIVE, surfacingAt: null },
        }),
      )
      .catch((error: unknown) =>
        this.logger.warn(`unsnooze claim release failed for ${id}: ${(error as Error).message}`),
      );
  }

  async unsnoozeThread(
    user: SchedulingUser,
    input: { workspaceId: string; mailboxId: string; threadId: string },
  ): Promise<{ unsnoozed: boolean }> {
    const ucUid = ucUidOf(user);
    const row = await this.prisma.withWorkspace(input.workspaceId, ucUid, (tx) =>
      tx.snoozedThread.findFirst({
        where: {
          workspaceId: input.workspaceId,
          mailboxId: input.mailboxId,
          threadId: input.threadId,
          state: SnoozedThreadState.ACTIVE,
        },
        orderBy: { createdAt: 'desc' },
      }),
    );
    if (!row) return { unsnoozed: false };
    return this.unsnooze(user, input.workspaceId, row.id);
  }

  async listSnoozed(
    user: SchedulingUser,
    workspaceId: string,
    mailboxId: string,
  ): Promise<SnoozedThreadView[]> {
    const ucUid = ucUidOf(user);
    const mailbox = await this.resolveSovereignMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox || !this.stalwart.isConfigured()) return [];
    const rows = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.snoozedThread.findMany({
        where: { workspaceId, mailboxId, state: SnoozedThreadState.ACTIVE },
        orderBy: { snoozeUntil: 'asc' },
      }),
    );
    return rows.map((row) => this.snoozedView(row));
  }

  async scheduleSend(
    user: SchedulingUser,
    input: {
      workspaceId: string;
      mailboxId: string;
      payload: ScheduledSendPayload;
      sendAt: Date;
    },
  ): Promise<{ scheduled: boolean; item: ScheduledSendView | null }> {
    const ucUid = ucUidOf(user);
    // Reject an invalid or past sendAt before any write (REST validates via
    // @IsISO8601; this covers the MCP + any other caller too).
    if (!Number.isFinite(input.sendAt.getTime()) || input.sendAt.getTime() <= Date.now()) {
      return { scheduled: false, item: null };
    }
    const mailbox = await this.resolveSovereignMailboxForCaller(
      input.workspaceId,
      ucUid,
      input.mailboxId,
    );
    if (!mailbox || !this.stalwart.isConfigured()) return { scheduled: false, item: null };

    const caller = composeCallerFromUser(user);
    const payload = this.normalizePayload({
      ...input.payload,
      creatorPrincipal:
        caller.kind === 'federation'
          ? 'federation'
          : caller.kind === 'agent'
            ? 'agent'
            : 'human-web',
      creatorActor: caller.kind === 'federation' ? caller.actor : null,
    });
    if (!payload) return { scheduled: false, item: null };
    const attachmentBytes = (payload.attachments ?? []).reduce(
      (sum, a) => sum + (a.content_base64 ? Buffer.from(a.content_base64, 'base64').length : 0),
      0,
    );
    if ((payload.attachments?.length ?? 0) > 5 || attachmentBytes > 10 * 1024 * 1024)
      return { scheduled: false, item: null };
    try {
      validateComposeAttachments(payload.attachments);
    } catch (error) {
      const ref = randomUUID().slice(0, 8);
      this.logger.warn(
        `scheduled attachment validation failed ref ${ref}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new BadRequestException(`Invalid attachment. (ref ${ref})`);
    }

    const row = await this.prisma.withWorkspace(input.workspaceId, ucUid, (tx) => {
      // EO-COST-2e: a workspace that stacks PENDING scheduled sends past the cap
      // is refused (409, before the insert) — the worker fires them in order, so
      // an unbounded pile is both a queue-DoS and a cost sink.
      return this.createPendingScheduledSend(tx, input, payload, ucUid);
    });
    return { scheduled: true, item: this.scheduledView(row) };
  }

  async cancelScheduledSend(
    user: SchedulingUser,
    workspaceId: string,
    id: string,
  ): Promise<{ cancelled: boolean }> {
    const ucUid = ucUidOf(user);
    const row = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.scheduledSend.findFirst({ where: { id, workspaceId, state: ScheduledSendState.PENDING } }),
    );
    if (!row) return { cancelled: false };
    // Same sovereign-owner gate as unsnooze: a workspace member must be able to
    // act through the owning mailbox to cancel its pending send.
    const mailbox = await this.resolveSovereignMailboxForCaller(workspaceId, ucUid, row.mailboxId);
    if (!mailbox) return { cancelled: false };

    const updated = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.scheduledSend.updateMany({
        where: { id, workspaceId, state: ScheduledSendState.PENDING },
        data: { state: ScheduledSendState.CANCELLED },
      }),
    );
    return { cancelled: updated.count === 1 };
  }

  /**
   * The mailbox's scheduled sends: PENDING + CLAIMED + FAILED (EO-SILENT-F2b:
   * a FAILED send must stay visible with its state, never vanish). Read-only
   * listing; SENT/CANCELLED stay hidden (getScheduledSend answers those).
   */
  async listScheduledSends(
    user: SchedulingUser,
    workspaceId: string,
    mailboxId: string,
  ): Promise<ScheduledSendView[]> {
    const ucUid = ucUidOf(user);
    const mailbox = await this.resolveSovereignMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox || !this.stalwart.isConfigured()) return [];
    // EO-SILENT-F2b: FAILED rows are LISTED (with their state) - a send that
    // went FAILED must not vanish from the schedule; the user has to be able
    // to see it did not go out. SENT/CANCELLED stay hidden (they are answered
    // outcomes; the undo-send bar polls getScheduledSend for those verdicts).
    // UNKNOWN_OUTCOME is an EmailMessageStatus; a scheduled send with an
    // uncertain outcome stays FAILED with failureReason send_outcome_unknown.
    const rows = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.scheduledSend.findMany({
        where: {
          workspaceId,
          mailboxId,
          state: {
            in: [ScheduledSendState.PENDING, ScheduledSendState.CLAIMED, ScheduledSendState.FAILED],
          },
        },
        orderBy: { sendAt: 'asc' },
      }),
    );
    return rows.map((row) => this.scheduledView(row));
  }

  /** Fetch ONE scheduled send in ANY state (the list hides SENT/CANCELLED). The
   *  undo-send bar polls this after its window closes for a truthful SENT/FAILED
   *  verdict instead of guessing from absence. Null = missing/foreign/dormant. */
  async getScheduledSend(
    user: SchedulingUser,
    workspaceId: string,
    mailboxId: string,
    id: string,
  ): Promise<ScheduledSendView | null> {
    const ucUid = ucUidOf(user);
    const mailbox = await this.resolveSovereignMailboxForCaller(workspaceId, ucUid, mailboxId);
    if (!mailbox || !this.stalwart.isConfigured()) return null;
    const row = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      // Scoped by workspaceId AND mailboxId: a foreign id resolves to null, never
      // to another tenant's payload (same explicit fence as the list).
      tx.scheduledSend.findFirst({ where: { id, workspaceId, mailboxId } }),
    );
    return row ? this.scheduledView(row) : null;
  }

  async surfaceDueSnoozes(now = new Date(), take = 100): Promise<number> {
    // EO168-R2-P2-2: a SURFACED row whose surfacingAt is still set never had
    // its move confirmed (the process died between the claim and the move, or
    // before the confirm write). After the claim TTL it is re-claimed and moved
    // again: moves are idempotent, and a double move beats a lost wake.
    // The same holds for an unsnooze claim stranded CANCELLED with its marker
    // (a process death between the ACTIVE → CANCELLED claim and the James move,
    // which no in-process release can undo): after the TTL it is re-claimed and
    // moved once more. A legitimate CANCELLED has its marker cleared, so it is
    // never touched here.
    const staleSurfacingBefore = new Date(now.getTime() - SchedulingService.CLAIM_TTL_MS);
    const rows = await this.prisma.systemClient.snoozedThread.findMany({
      where: {
        OR: [
          { state: SnoozedThreadState.ACTIVE, snoozeUntil: { lte: now } },
          { state: SnoozedThreadState.SURFACED, surfacingAt: { lte: staleSurfacingBefore } },
          { state: SnoozedThreadState.CANCELLED, surfacingAt: { lte: staleSurfacingBefore } },
        ],
      },
      take,
      orderBy: { snoozeUntil: 'asc' },
    });

    let surfaced = 0;
    for (const row of rows) {
      // CLAIM the snooze row FIRST (Kit F92): the conditional update is the
      // cross-instance fence. A second concurrent sweep claims ZERO rows and
      // does not move the thread a second time. The claim stamps surfacingAt;
      // a stale re-claim is conditional on the surfacingAt it read.
      const claimedAt = new Date();
      let claimed: { count: number };
      try {
        claimed = await this.prisma.systemClient.snoozedThread.updateMany({
          where:
            row.state === SnoozedThreadState.SURFACED
              ? { id: row.id, state: SnoozedThreadState.SURFACED, surfacingAt: row.surfacingAt }
              : row.state === SnoozedThreadState.CANCELLED
                ? { id: row.id, state: SnoozedThreadState.CANCELLED, surfacingAt: row.surfacingAt }
                : { id: row.id, state: SnoozedThreadState.ACTIVE },
          data: { state: SnoozedThreadState.SURFACED, surfacingAt: claimedAt },
        });
      } catch (err) {
        this.logger.warn(`snooze wake claim failed row=${row.id}: ${(err as Error).message}`);
        continue;
      }
      if (claimed.count !== 1) continue;

      let restored = false;
      try {
        const mailbox = await this.prisma.systemClient.mailboxAccount.findFirst({
          where: {
            id: row.mailboxId,
            workspaceId: row.workspaceId,
            provider: 'stalwart',
            active: true,
          },
          select: { emailAddress: true },
        });
        if (mailbox && this.stalwart.isConfigured()) {
          restored = await this.stalwart.moveThreadToFolder(
            mailbox.emailAddress,
            row.threadId,
            'inbox',
          );
        }
      } catch (err) {
        this.logger.warn(`snooze wake failed row=${row.id}: ${(err as Error).message}`);
      }
      if (restored) {
        surfaced += 1;
        // Confirm the move. If this write fails the row is re-claimed after
        // the TTL and moved once more (idempotent), never lost.
        try {
          await this.prisma.systemClient.snoozedThread.updateMany({
            where: { id: row.id, state: SnoozedThreadState.SURFACED, surfacingAt: claimedAt },
            data: { surfacingAt: null },
          });
        } catch (err) {
          this.logger.warn(`snooze wake confirm failed row=${row.id}: ${(err as Error).message}`);
        }
        continue;
      }
      // EO167-F-11: the thread did not move (no mailbox, engine off, move
      // refused or threw). Release the claim so the next sweep retries it;
      // never leave a SURFACED row whose thread is still snoozed. If the
      // release itself fails, the stale-surfacingAt path above retries it.
      try {
        await this.prisma.systemClient.snoozedThread.updateMany({
          where: { id: row.id, state: SnoozedThreadState.SURFACED, surfacingAt: claimedAt },
          data: { state: SnoozedThreadState.ACTIVE, surfacingAt: null },
        });
      } catch (err) {
        this.logger.warn(`snooze wake release failed row=${row.id}: ${(err as Error).message}`);
      }
    }
    return surfaced;
  }

  async fireDueScheduledSends(now = new Date(), take = 50): Promise<number> {
    // A CLAIMED row whose claim is older than the TTL means the worker died
    // between claim and terminal transition — reclaim and retry it. composeEmail
    // is idempotent on externalRef (scheduled-send:<id>), so a half-finished send
    // is deduped, never doubled; without this the row would be stranded forever.
    const staleClaimBefore = new Date(now.getTime() - SchedulingService.CLAIM_TTL_MS);
    const rows = await this.prisma.systemClient.scheduledSend.findMany({
      where: {
        OR: [
          { state: ScheduledSendState.PENDING, sendAt: { lte: now } },
          { state: ScheduledSendState.CLAIMED, claimedAt: { lte: staleClaimBefore } },
        ],
      },
      take,
      orderBy: { sendAt: 'asc' },
    });

    let sent = 0;
    // EO-ABUSE-1-F6: workspaces already held by the send cap this tick.
    const capped = new Set<string>();
    // Workspaces whose send-cap lock timed out this tick: skip them, no deferral.
    const lockBusy = new Set<string>();
    for (const row of rows) {
      if (lockBusy.has(row.workspaceId)) {
        // Skip path: we hold no claim, so never touch a row another worker has CLAIMED.
        await this.nudgeScheduledSend(row, now, [ScheduledSendState.PENDING]);
        continue;
      }
      if (capped.has(row.workspaceId)) {
        // A stale claim may already have reached the provider. Keep it CLAIMED
        // so the next sweep replays its original attempt and externalRef.
        if (row.state === ScheduledSendState.PENDING) {
          await this.deferScheduledSendForCap(row, now).catch(() => undefined);
        }
        continue;
      }
      try {
        // Claim (PENDING) or reclaim (stale CLAIMED) atomically — guard on the
        // exact state+claimedAt we read so only one worker wins the race.
        const claimed = await this.prisma.systemClient.scheduledSend.updateMany({
          where:
            row.state === ScheduledSendState.CLAIMED
              ? { id: row.id, state: ScheduledSendState.CLAIMED, claimedAt: row.claimedAt }
              : {
                  id: row.id,
                  state: ScheduledSendState.PENDING,
                  sendAt: row.sendAt,
                  attemptCount: row.attemptCount,
                },
          data: {
            state: ScheduledSendState.CLAIMED,
            claimedAt: now,
            // A stale claim reuses the same idempotency key and attempt number.
            ...(row.state === ScheduledSendState.PENDING ? { attemptCount: { increment: 1 } } : {}),
          },
        });
        if (claimed.count !== 1) continue;
        // Every later transition must still own this exact claim. A stale
        // worker must not release a newer worker's claim or open a retry key.
        row.claimedAt = now;

        const payload = this.normalizePayload(row.payload);
        if (!payload) {
          await this.markScheduledSend(row, ScheduledSendState.FAILED);
          continue;
        }
        const mailbox = await this.prisma.systemClient.mailboxAccount.findFirst({
          where: {
            id: row.mailboxId,
            workspaceId: row.workspaceId,
            provider: 'stalwart',
            active: true,
          },
          select: { id: true },
        });
        if (!mailbox || !this.stalwart.isConfigured()) {
          await this.markScheduledSend(row, ScheduledSendState.FAILED);
          continue;
        }

        const attempt =
          row.state === ScheduledSendState.CLAIMED
            ? row.attemptCount || 1
            : (row.attemptCount || 0) + 1;
        const compose = this.replayInput(row, payload, attempt);
        if (!compose) {
          await this.markScheduledSend(row, ScheduledSendState.FAILED);
          continue;
        }
        // EOREM-6: a person who was removed from (or paused in) the workspace
        // after scheduling this sends nothing from it. Cancelled, not failed:
        // nothing went wrong, the sender is no longer a member.
        if (await this.creatorNoLongerMember(row)) {
          this.logger.warn(
            `scheduled send cancelled row=${row.id}: its creator is no longer an active member of the workspace`,
          );
          await this.markScheduledSend(row, ScheduledSendState.CANCELLED);
          continue;
        }
        const result = await this.email.composeEmail(row.workspaceId, row.createdBy, compose);
        // A hold (pending_approval / draft) is not delivery. Only a real send
        // marks the row SENT; an explicit failed result can be retried.
        const delivered = result.status === 'sent' || result.status === 'delivered';
        if (delivered) {
          await this.markScheduledSend(row, ScheduledSendState.SENT, new Date());
          sent += 1;
          continue;
        }
        // Only an explicit FAILED result is a confirmed non-delivery. Its next
        // attempt uses a new externalRef; UNKNOWN_OUTCOME is never replayed.
        if (result.status === 'failed' && attempt < SchedulingService.MAX_SEND_ATTEMPTS) {
          await this.retryScheduledSend(row, now, attempt);
          continue;
        }
        await this.markScheduledSend(
          row,
          ScheduledSendState.FAILED,
          null,
          result.status === 'unknown_outcome' || result.status === 'queued'
            ? 'send_outcome_unknown'
            : null,
        );
      } catch (err) {
        if (isSendCapLockTimeoutError(err)) {
          // Lock wait timed out: nothing was sent or counted. Release the claim and
          // move sendAt one tick on (NEW4), so a busy workspace's rows do not hold
          // the head of the due queue; the deferral count is not touched.
          lockBusy.add(row.workspaceId);
          this.logger.warn(`scheduled send lock wait timed out row=${row.id}; retry next tick`);
          await this.nudgeScheduledSend(
            row,
            now,
            [ScheduledSendState.CLAIMED],
            row.state === ScheduledSendState.PENDING || row.attemptCount > 0,
          );
          continue;
        }
        if (isWorkspaceSendCapError(err)) {
          // Held by the workspace send cap: nothing was sent, so keep the row
          // and retry in a later window instead of dropping the user's send.
          capped.add(row.workspaceId);
          this.logger.warn(`scheduled send deferred by workspace send cap row=${row.id}`);
          await this.deferScheduledSendForCap(
            row,
            now,
            row.state === ScheduledSendState.PENDING || row.attemptCount > 0,
          ).catch(() => undefined);
          continue;
        }
        // EO-STATE r2-2: a locked workspace keeps its reason on the row, so the
        // schedule view can say "Not sent: this workspace is locked". FAILED is
        // terminal (out of the due query), so there is no retry storm.
        const lockedReason = isWorkspaceInactiveError(err) ? WORKSPACE_INACTIVE_SEND_REASON : null;
        // A thrown error may have happened after handoff. Unless the mail
        // service explicitly returned FAILED, retrying could duplicate mail.
        const reason = lockedReason ?? 'send_outcome_unknown';
        this.logger.warn(`scheduled send failed row=${row.id}: ${(err as Error).message}`);
        await this.markScheduledSend(row, ScheduledSendState.FAILED, null, reason).catch(
          () => undefined,
        );
      }
    }
    return sent;
  }

  /**
   * Send deferred agent drafts whose staged message is due.
   *
   * Compose stores sendAt and payload.sends_at while the item is still PENDING.
   * Bulk approval moves the item to APPROVED, rewrites that pair, and leaves the
   * message PENDING_APPROVAL. The due set is the message clock: the oldest inbox
   * rows have no schedule, and a createdAt window never reaches today's sends.
   * payload.sends_at is checked again below so a sendAt without a payload
   * schedule is not fired. Rejection drops the item out of this state set.
   */
  async fireDueAgentInboxSends(now = new Date(), take = 50): Promise<number> {
    const rows = await this.prisma.systemClient.agentInboxItem.findMany({
      where: {
        // PENDING: compose deferred the draft. APPROVED: bulk approval paced it
        // and the message has not been handed to the engine yet.
        state: { in: [AgentInboxState.APPROVED, AgentInboxState.PENDING] },
        message: {
          is: {
            status: { in: [EmailMessageStatus.PENDING_APPROVAL, EmailMessageStatus.FAILED] },
            sendAt: { lte: now },
            OR: [
              { status: EmailMessageStatus.PENDING_APPROVAL },
              { status: EmailMessageStatus.FAILED, sendAttempts: { lt: 3 } },
            ],
          },
        },
      },
      orderBy: { message: { sendAt: 'asc' } },
      take,
      select: {
        id: true,
        workspaceId: true,
        reviewedByUcUid: true,
        payload: true,
        message: {
          select: {
            id: true,
            mailboxAccountId: true,
            sendAt: true,
            status: true,
            fromAddress: true,
            kitId: true,
            sendAttempts: true,
          },
        },
      },
    });
    let sent = 0;
    // EO-ABUSE-1-F5: workspaces already held by the send cap this tick.
    const capped = new Set<string>();
    // Workspaces whose send-cap lock timed out this tick: skip them, no deferral.
    const lockBusy = new Set<string>();
    for (const row of rows) {
      const payload = row.payload;
      const payloadObject =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : {};
      const raw = payloadObject.sends_at;
      if (
        typeof raw !== 'string' ||
        !Number.isFinite(new Date(raw).getTime()) ||
        new Date(raw) > now
      ) {
        continue;
      }
      if (row.message?.status === EmailMessageStatus.FAILED && row.message.sendAttempts >= 3)
        continue;
      const sender = row.message?.fromAddress;
      if (sender) {
        // Per-sender pacing (240 s) + kit capPerDay. The pacing read, the
        // cap count (messages of this sender with sentAt in today's business
        // window) and the conditional PENDING_APPROVAL/FAILED -> deferral
        // write run in ONE transaction. Two ticks never race here: the whole
        // sweep runs under the scheduler's cross-process advisory xact lock
        // (SchedulingWorker, EO167-F-1), so only one tick counts and approves
        // at a time; this transaction keeps the count and the deferral write
        // consistent with each other, it is not itself a cross-instance fence.
        const defer = await this.prisma.withWorkspace(row.workspaceId, null, async (tx) => {
          const prior = await tx.emailMessage.findFirst({
            where: {
              workspaceId: row.workspaceId,
              fromAddress: sender,
              sentAt: { gte: new Date(now.getTime() - 240_000), lte: now },
            },
            orderBy: { sentAt: 'desc' },
            select: { sentAt: true },
          });
          let next = prior?.sentAt ? new Date(prior.sentAt.getTime() + 240_000) : null;
          if (row.message?.kitId) {
            const kit = await tx.agentSendKit.findFirst({
              where: { workspaceId: row.workspaceId, kitId: row.message.kitId },
              select: { capPerDay: true },
            });
            if (kit?.capPerDay) {
              const day = businessDayWindow(now);
              const sentToday = await tx.emailMessage.count({
                where: {
                  workspaceId: row.workspaceId,
                  fromAddress: sender,
                  sentAt: { gte: day.start, lt: day.end },
                },
              });
              if (sentToday >= kit.capPerDay && (!next || day.end > next)) next = day.end;
            }
          }
          if (!next || next <= now) return false;
          const claimed = await tx.emailMessage.updateMany({
            where: {
              id: row.message!.id,
              status: { in: [EmailMessageStatus.PENDING_APPROVAL, EmailMessageStatus.FAILED] },
            },
            data: { sendAt: next },
          });
          if (claimed.count === 1) {
            await tx.agentInboxItem.update({
              where: { id: row.id },
              data: {
                payload: {
                  ...payloadObject,
                  sends_at: next.toISOString(),
                } as Prisma.InputJsonValue,
              },
            });
          }
          return claimed.count === 1;
        });
        if (defer) continue;
      }
      if (lockBusy.has(row.workspaceId)) {
        await this.nudgeAgentSend(row, payloadObject, now).catch(() => undefined);
        continue;
      }
      if (capped.has(row.workspaceId)) {
        await this.deferAgentSendForCap(row, payloadObject, now).catch(() => undefined);
        continue;
      }
      try {
        const result = await this.email.approveAgentInboxItem(
          row.workspaceId,
          row.reviewedByUcUid,
          row.id,
          {
            note: 'scheduled send',
            trustRecipients: false,
            agentPrincipal: payloadObject.agent_principal !== false,
          },
        );
        if (result) {
          sent += 1;
          const sendAt =
            row.message?.sendAt instanceof Date ? row.message.sendAt.toISOString() : raw;
          const mailboxId = row.message?.mailboxAccountId ?? 'none';
          this.logger.log(
            `deferred agent send fired item=${row.id} mailbox=${mailboxId} ` +
              `sendAt=${sendAt} status=${result.message?.status ?? 'none'}`,
          );
        }
      } catch (err) {
        if (isSendCapLockTimeoutError(err)) {
          // Nothing was sent or counted: no deferral, the next tick retries.
          lockBusy.add(row.workspaceId);
          this.logger.warn(
            `deferred agent send lock wait timed out row=${row.id}; retry next tick`,
          );
          await this.nudgeAgentSend(row, payloadObject, now).catch(() => undefined);
          continue;
        }
        if (isWorkspaceSendCapError(err)) {
          // Nothing was sent or claimed: push the draft to a later window (with
          // backoff) so it leaves the due set and cannot starve other tenants.
          capped.add(row.workspaceId);
          this.logger.warn(`deferred agent send held by workspace send cap row=${row.id}`);
          await this.deferAgentSendForCap(row, payloadObject, now).catch(() => undefined);
          continue;
        }
        this.logger.warn(`deferred agent send failed row=${row.id}: ${(err as Error).message}`);
        const permanentReason =
          (err as Error).message === NO_MAILBOX_TO_SEND_FROM
            ? NO_MAILBOX_TO_SEND_FROM
            : isSendExceedsCapError(err)
              ? SEND_EXCEEDS_CAP_CODE
              : isWorkspaceInactiveError(err)
                ? WORKSPACE_INACTIVE_SEND_REASON
                : null;
        if (row.message?.id && permanentReason) {
          // Permanent: a mailbox-less draft, or one larger than the whole daily
          // cap, never becomes sendable by retrying. Park it as FAILED with a
          // stable reason and exhausted attempts so the due-set query stops
          // returning it every tick.
          await this.prisma.systemClient.emailMessage
            .updateMany({
              where: { id: row.message.id, status: { not: EmailMessageStatus.SENT } },
              data: {
                status: EmailMessageStatus.FAILED,
                sendAttempts: 3,
                sendFailureReason: permanentReason,
              },
            })
            .catch((e) =>
              this.logger.error(
                `parking deferred agent send failed row=${row.id} reason=${permanentReason}: ${e}`,
              ),
            );
        }
      }
      if (sent >= take) break;
    }
    return sent;
  }

  /** One scheduler tick: how far a lock-busy row moves out of the due window (NEW4). */
  private lockBusyNudgeMs(): number {
    const n = Number.parseInt(process.env.SCHEDULING_WORKER_INTERVAL_MS ?? '30000', 10);
    return Number.isFinite(n) && n > 0 ? n : 30000;
  }

  private async nudgeScheduledSend(
    row: Pick<ScheduledSend, 'id' | 'claimedAt' | 'sendAt' | 'attemptCount'>,
    now: Date,
    states: ScheduledSendState[] = [ScheduledSendState.PENDING, ScheduledSendState.CLAIMED],
    refundAttempt = false,
  ): Promise<void> {
    await this.prisma.systemClient.scheduledSend
      .updateMany({
        where: {
          id: row.id,
          state: { in: states },
          ...(states.includes(ScheduledSendState.CLAIMED)
            ? { claimedAt: row.claimedAt }
            : { sendAt: row.sendAt, attemptCount: row.attemptCount }),
        },
        data: {
          state: ScheduledSendState.PENDING,
          claimedAt: null,
          sendAt: new Date(now.getTime() + this.lockBusyNudgeMs()),
          ...(refundAttempt ? { attemptCount: { decrement: 1 } } : {}),
        },
      })
      .catch((e) => this.logger.error(`scheduled send nudge failed row=${row.id}: ${e}`));
  }

  /** Like deferAgentSendForCap but one tick and no deferral-count bump. */
  private async nudgeAgentSend(
    row: { id: string; workspaceId: string; message: { id: string } | null },
    payloadObject: Record<string, unknown>,
    now: Date,
  ): Promise<void> {
    if (!row.message) return;
    const next = new Date(now.getTime() + this.lockBusyNudgeMs());
    const messageId = row.message.id;
    await this.prisma.withWorkspace(row.workspaceId, null, async (tx) => {
      const moved = await tx.emailMessage.updateMany({
        where: {
          id: messageId,
          status: { in: [EmailMessageStatus.PENDING_APPROVAL, EmailMessageStatus.FAILED] },
        },
        data: { sendAt: next },
      });
      if (moved.count === 1) {
        await tx.agentInboxItem.update({
          where: { id: row.id },
          data: {
            payload: { ...payloadObject, sends_at: next.toISOString() } as Prisma.InputJsonValue,
          },
        });
      }
    });
  }

  private async deferScheduledSendForCap(
    row: Pick<ScheduledSend, 'id' | 'payload' | 'state' | 'claimedAt' | 'sendAt' | 'attemptCount'>,
    now: Date,
    refundAttempt = false,
  ): Promise<void> {
    const base =
      row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
        ? (row.payload as Record<string, unknown>)
        : {};
    const n = typeof base.sendCapDeferrals === 'number' ? base.sendCapDeferrals : 0;
    await this.prisma.systemClient.scheduledSend.updateMany({
      // EO-ABUSE-1-N1: also PENDING, so a row never claimed this tick (its
      // workspace was already capped) still leaves the due window.
      where: {
        id: row.id,
        state:
          refundAttempt || row.state === ScheduledSendState.CLAIMED
            ? ScheduledSendState.CLAIMED
            : ScheduledSendState.PENDING,
        ...(refundAttempt || row.state === ScheduledSendState.CLAIMED
          ? { claimedAt: row.claimedAt }
          : { sendAt: row.sendAt, attemptCount: row.attemptCount }),
      },
      data: {
        state: ScheduledSendState.PENDING,
        claimedAt: null,
        sendAt: new Date(now.getTime() + sendCapDeferralMs(n)),
        ...(refundAttempt ? { attemptCount: { decrement: 1 } } : {}),
        payload: { ...base, sendCapDeferrals: n + 1 } as Prisma.InputJsonValue,
      },
    });
  }

  private async deferAgentSendForCap(
    row: { id: string; workspaceId: string; message: { id: string } | null },
    payloadObject: Record<string, unknown>,
    now: Date,
  ): Promise<void> {
    if (!row.message) return;
    const n =
      typeof payloadObject.send_cap_deferrals === 'number' ? payloadObject.send_cap_deferrals : 0;
    const next = new Date(now.getTime() + sendCapDeferralMs(n));
    const messageId = row.message.id;
    await this.prisma.withWorkspace(row.workspaceId, null, async (tx) => {
      const moved = await tx.emailMessage.updateMany({
        where: {
          id: messageId,
          status: { in: [EmailMessageStatus.PENDING_APPROVAL, EmailMessageStatus.FAILED] },
        },
        data: { sendAt: next },
      });
      if (moved.count === 1) {
        await tx.agentInboxItem.update({
          where: { id: row.id },
          data: {
            payload: {
              ...payloadObject,
              sends_at: next.toISOString(),
              send_cap_deferrals: n + 1,
            } as Prisma.InputJsonValue,
          },
        });
      }
    });
  }

  /**
   * True when the person who scheduled the send has a membership row in the
   * workspace (under any key they are known by) and none of them is ACTIVE.
   * A creator with no row at all (an agent key, a system source, a workspace
   * that never used memberships) is not judged here: compose applies the
   * agent's own grant and the mailbox scope as before.
   */
  private async creatorNoLongerMember(
    row: Pick<ScheduledSend, 'workspaceId' | 'createdBy'>,
  ): Promise<boolean> {
    if (!row.createdBy) return false;
    const system = this.prisma.systemClient;
    const people = await system.user.findMany({
      where: { OR: [{ keycloakId: row.createdBy }, { id: row.createdBy }] },
      select: { id: true, keycloakId: true },
    });
    const keys = [
      ...new Set([row.createdBy, ...people.flatMap((u) => [u.id, u.keycloakId ?? ''])]),
    ].filter(Boolean);
    const rows = await system.membership.findMany({
      where: { workspaceId: row.workspaceId, userKey: { in: keys } },
      select: { status: true },
    });
    return rows.length > 0 && !rows.some((r) => r.status === MembershipStatus.ACTIVE);
  }

  private async markScheduledSend(
    row: Pick<ScheduledSend, 'id' | 'claimedAt'>,
    state: ScheduledSendState,
    sentAt: Date | null = null,
    failureReason: string | null = null,
  ): Promise<void> {
    // EO-STATE r2-2: a terminal FAILED row carries its stable reason (today
    // 'workspace_inactive'); every other transition clears it (NULL), so a
    // reason never outlives the failure it explains.
    await this.prisma.systemClient.scheduledSend.updateMany({
      where: { id: row.id, state: ScheduledSendState.CLAIMED, claimedAt: row.claimedAt },
      data: { state, sentAt, failureReason },
    });
  }

  private async retryScheduledSend(
    row: Pick<ScheduledSend, 'id' | 'claimedAt'>,
    now: Date,
    attempt: number,
  ): Promise<void> {
    await this.prisma.systemClient.scheduledSend.updateMany({
      where: { id: row.id, state: ScheduledSendState.CLAIMED, claimedAt: row.claimedAt },
      data: {
        state: ScheduledSendState.PENDING,
        claimedAt: null,
        sendAt: new Date(now.getTime() + SchedulingService.SEND_RETRY_DELAYS_MS[attempt - 1]),
        failureReason: null,
      },
    });
  }

  /**
   * Human-web and legacy rows keep today's trusted client replay (no caller).
   * An agent or PAT row is an unregistered send under a non-reserved source, so
   * compose applies the same fail-safe draft as an immediate unregistered send.
   * A federation row replays as that verified actor.
   */
  private replayInput(
    row: ScheduledSend,
    payload: ScheduledSendPayload,
    attempt = 1,
  ): ComposeInput | null {
    const base = this.composeInput(row, payload, attempt);
    const principal = payload.creatorPrincipal ?? 'human-web';
    if (principal === 'human-web') return base;
    if (principal === 'agent') {
      return {
        ...base,
        externalSource: SCHEDULER_AGENT_SOURCE,
        draftedBy: null,
        composeCaller: { kind: 'agent' },
      };
    }
    if (!payload.creatorActor) return null;
    return {
      ...base,
      externalSource: payload.creatorActor,
      draftedBy: payload.creatorActor,
      composeCaller: { kind: 'federation', actor: payload.creatorActor },
    };
  }

  private composeInput(
    row: ScheduledSend,
    payload: ScheduledSendPayload,
    attempt = 1,
  ): ComposeInput {
    return {
      contactId: null,
      toAddress: payload.toAddress,
      toAddresses: payload.toAddresses,
      subject: payload.subject,
      body: payload.body,
      bodyHtml: payload.bodyHtml ?? null,
      mode: 'send',
      inReplyToThreadId: payload.inReplyToThreadId ?? null,
      externalSource: SCHEDULER_SOURCE,
      externalRef: `scheduled-send:${row.id}${attempt > 1 ? `:retry:${attempt}` : ''}`,
      draftedBy: null,
      fromMailboxAccountId: row.mailboxId,
      cc: payload.cc,
      bcc: payload.bcc,
      attachments: payload.attachments?.map((a) => ({
        blob_id: a.blob_id,
        name: a.name ?? a.filename ?? 'attachment',
        type: a.type ?? a.content_type ?? 'application/octet-stream',
        filename: a.filename,
        content_type: a.content_type,
        content_base64: a.content_base64,
      })),
      inReplyToMessageId: payload.inReplyToMessageId ?? null,
      references: payload.references,
      draftId: payload.draftId ?? null,
    };
  }

  private async resolveSovereignMailboxForCaller(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
  ): Promise<MailboxAccount | null> {
    const mailbox = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const found = await tx.mailboxAccount.findFirst({
        where: { id: mailboxId, workspaceId, active: true },
      });
      if (!found) return null;
      if (scope.governed && !scope.ids.includes(found.id))
        throw new NotFoundException('Mailbox not found.');
      if (!(await this.mayActThroughMailbox(tx, found, ucUid))) return null;
      return found;
    });
    if (!mailbox || this.mailProvider.handles(mailbox)) return null;
    return mailbox;
  }

  private async createPendingScheduledSend(
    tx: WorkspaceTxClient,
    input: { workspaceId: string; mailboxId: string; sendAt: Date },
    payload: ScheduledSendPayload,
    ucUid: string | null,
  ): Promise<ScheduledSend> {
    await assertUnderWorkspaceCap(
      tx,
      'scheduled_send',
      input.workspaceId,
      DEFAULT_MAX_PENDING_SCHEDULED_SENDS,
      () =>
        tx.scheduledSend.count({
          where: { workspaceId: input.workspaceId, state: ScheduledSendState.PENDING },
        }),
    );
    return tx.scheduledSend.create({
      data: {
        workspaceId: input.workspaceId,
        mailboxId: input.mailboxId,
        payload: payload as unknown as Prisma.InputJsonValue,
        sendAt: input.sendAt,
        createdBy: ucUid || null,
      },
    });
  }

  private async mayActThroughMailbox(
    tx: WorkspaceTxClient,
    mailbox: { ownerKind: string; ownerKey: string | null },
    ucUid: string | null,
  ): Promise<boolean> {
    return mayActThroughMailbox(tx, mailbox, ucUid);
  }

  private normalizePayload(raw: unknown): ScheduledSendPayload | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const toAddress = typeof obj.toAddress === 'string' ? obj.toAddress.trim() : '';
    if (!toAddress) return null;
    return {
      toAddress,
      toAddresses: this.stringArray(obj.toAddresses),
      subject: typeof obj.subject === 'string' ? obj.subject : '',
      body: typeof obj.body === 'string' ? obj.body : '',
      bodyHtml: typeof obj.bodyHtml === 'string' ? obj.bodyHtml : null,
      cc: this.stringArray(obj.cc),
      bcc: this.stringArray(obj.bcc),
      attachments: this.attachments(obj.attachments),
      inReplyToThreadId: typeof obj.inReplyToThreadId === 'string' ? obj.inReplyToThreadId : null,
      inReplyToMessageId:
        typeof obj.inReplyToMessageId === 'string' ? obj.inReplyToMessageId : null,
      references: this.stringArray(obj.references),
      draftId: typeof obj.draftId === 'string' ? obj.draftId : null,
      ...this.creatorStamp(obj),
    };
  }

  private creatorStamp(
    obj: Record<string, unknown>,
  ): Pick<ScheduledSendPayload, 'creatorPrincipal' | 'creatorActor'> {
    const principal = obj.creatorPrincipal;
    const creatorPrincipal: ScheduleCreatorPrincipal | undefined =
      principal === 'human-web' || principal === 'agent' || principal === 'federation'
        ? principal
        : undefined;
    const creatorActor =
      typeof obj.creatorActor === 'string' && obj.creatorActor.trim()
        ? obj.creatorActor.trim()
        : null;
    return {
      ...(creatorPrincipal ? { creatorPrincipal } : {}),
      creatorActor: creatorPrincipal ? creatorActor : null,
    };
  }

  private stringArray(raw: unknown): string[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out = raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    return out.length ? out : undefined;
  }

  private attachments(raw: unknown): ScheduledSendPayload['attachments'] {
    if (!Array.isArray(raw)) return undefined;
    const out = raw
      .filter(
        (v): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v),
      )
      .map((a) => ({
        ...(typeof a.blob_id === 'string' && a.blob_id ? { blob_id: a.blob_id } : {}),
        name:
          typeof a.name === 'string' && a.name.trim()
            ? a.name
            : typeof a.filename === 'string'
              ? a.filename
              : 'attachment',
        type:
          typeof a.type === 'string' && a.type.trim()
            ? a.type
            : typeof a.content_type === 'string'
              ? a.content_type
              : 'application/octet-stream',
        ...(typeof a.filename === 'string' ? { filename: a.filename } : {}),
        ...(typeof a.content_type === 'string' ? { content_type: a.content_type } : {}),
        ...(typeof a.content_base64 === 'string' ? { content_base64: a.content_base64 } : {}),
      }))
      .filter((a) => !!a.blob_id || !!a.content_base64);
    return out.length ? out : undefined;
  }

  /**
   * The subject stored on a new snooze row. Prefer the caller-supplied subject
   * (the webmail reader has it), else resolve it best-effort from the engine so
   * an agent-initiated snooze (no subject in hand) still renders a human row.
   * Degrade-clean: returns null when the engine is dormant/unknown/fails — the
   * Snoozed view falls back to a neutral label. Never throws.
   */
  private async resolveSnoozeSubject(
    input: SnoozeThreadInput,
    mailboxAddress: string,
  ): Promise<string | null> {
    const provided = (input.subject ?? '').trim();
    if (provided) return provided.slice(0, 300);
    try {
      const detail = await this.stalwart.getThreadDetail(mailboxAddress, input.threadId);
      // The most recent non-empty subject (matches what the reader shows).
      for (let i = detail.length - 1; i >= 0; i--) {
        const s = detail[i].subject?.trim();
        if (s) return s.slice(0, 300);
      }
      return null;
    } catch {
      return null;
    }
  }

  private snoozedView(row: SnoozedThread): SnoozedThreadView {
    return {
      id: row.id,
      mailbox_id: row.mailboxId,
      thread_id: row.threadId,
      subject: row.subject ?? null,
      snooze_until: row.snoozeUntil.toISOString(),
      state: row.state.toLowerCase(),
      created_by: row.createdBy,
      created_at: row.createdAt.toISOString(),
    };
  }

  private scheduledView(row: ScheduledSend): ScheduledSendView {
    return {
      id: row.id,
      mailbox_id: row.mailboxId,
      payload: this.normalizePayload(row.payload) ?? {
        toAddress: '',
        subject: '',
        body: '',
      },
      send_at: row.sendAt.toISOString(),
      state: row.state.toLowerCase(),
      created_by: row.createdBy,
      created_at: row.createdAt.toISOString(),
      sent_at: row.sentAt?.toISOString() ?? null,
      // EO-STATE r2-2: the stable reason a terminal FAILED row carries
      // ('workspace_inactive' for a locked workspace), NULL otherwise.
      failure_reason: row.failureReason ?? null,
    };
  }
}
