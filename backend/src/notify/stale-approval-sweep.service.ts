/**
 * StaleApprovalSweepService — the Wave-9 hourly ESCALATION sweep.
 *
 * Real-time pings (StableNotifierService.notifyApprovalPending) tell a human the
 * moment an approval is staged; this sweep is the safety net for the ones nobody
 * acted on. Every hour it finds PENDING agent-inbox items older than 24h whose
 * last reminder was itself >24h ago, groups them into ONE "N approvals waiting,
 * oldest …" message, posts it via the notifier, and stamps each item so it isn't
 * re-reminded for another 24h.
 *
 * Follows the inbound-watcher's cron shape (an app-wide ScheduleModule.forRoot()
 * discovers the @Cron; a `running` latch prevents overlap; cross-tenant
 * enumeration uses the sanctioned systemClient/BYPASSRLS while every per-row
 * mutation stays fenced through withWorkspace). DORMANT by default: it no-ops
 * unless EMAIL_OPS_NOTIFY_ENABLED is on AND the notifier is configured.
 *
 * The "reminded" stamp lives at payload.notify.lastRemindedAt and is MERGED into
 * the existing payload — payload.policy (the hold reasons the approval UI renders)
 * and every other key are preserved. The stamp is written only after Stable ACKed
 * the post (confirm-on-success), so a failed post is retried next hour instead of
 * silently suppressing the reminder.
 */

import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { AgentInboxState, Prisma } from '@prisma/client';
import { BUSINESS_TIME_ZONE } from '../common/business-time';
import { PrismaService } from '../prisma/prisma.service';
import { WORKER_HEARTBEAT_NAMES, WorkerHeartbeatRegistry } from '../health/worker-heartbeats';
import { notifySweepEnabled } from './notify.flags';
import { escapeStableMarkdown } from './stable-markdown';
import { AGENT_INBOX_DEEP_LINK, StableNotifierService } from './stable-notifier.service';

/** An item must be at least this old before it escalates. */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** EO-SILENT-F5: the escalation cron period (CronExpression.EVERY_HOUR). */
export const STALE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** …and it is re-reminded at most once per this interval. */
export const REMIND_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Bullet cap in the digest — the rest collapse to "…and N more". */
export const MAX_BULLETS = 8;

/** Upper bound on the per-sweep cross-tenant scan (never an unbounded read). */
const SWEEP_SCAN_LIMIT = 500;

/** The subset of an AgentInboxItem the sweep reads. */
interface SweepRow {
  id: string;
  workspaceId: string;
  kind: string | null;
  summary: string | null;
  draftedBy: string | null;
  createdAt: Date;
  payload: Prisma.JsonValue | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** The persisted last-reminder time (payload.notify.lastRemindedAt), or null. */
export function readLastReminded(payload: unknown): Date | null {
  if (!isRecord(payload)) return null;
  const notify = payload.notify;
  if (!isRecord(notify)) return null;
  const raw = notify.lastRemindedAt;
  if (typeof raw !== 'string' || !raw) return null;
  const d = new Date(raw);
  return isNaN(d.getTime()) ? null : d;
}

/** The stored notify.lastRemindedAt as Postgres `#>>` renders it (null = absent). */
export function rawLastReminded(payload: unknown): string | null {
  if (!isRecord(payload) || !isRecord(payload.notify)) return null;
  const raw = payload.notify.lastRemindedAt;
  if (raw === undefined || raw === null) return null;
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}

/**
 * Merge the reminder stamp into a payload WITHOUT clobbering payload.policy or any
 * other key: shallow-clones the payload + its notify sub-object and sets only
 * lastRemindedAt.
 */
export function mergeNotifyStamp(payload: unknown, at: Date): Record<string, unknown> {
  const base: Record<string, unknown> = isRecord(payload) ? { ...payload } : {};
  const notify: Record<string, unknown> = isRecord(base.notify) ? { ...base.notify } : {};
  notify.lastRemindedAt = at.toISOString();
  base.notify = notify;
  return base;
}

/** ms → the coarsest human unit ("12d" / "5h" / "30m" / "10s"). */
export function humanAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  if (d > 0) return `${d}d`;
  const h = Math.floor(s / 3600);
  if (h > 0) return `${h}h`;
  const m = Math.floor(s / 60);
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

@Injectable()
export class StaleApprovalSweepService {
  private readonly logger = new Logger(StaleApprovalSweepService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifier: StableNotifierService,
    // EO-SILENT-F5: optional (last) so the positional unit specs stay valid.
    @Optional() private readonly heartbeats?: WorkerHeartbeatRegistry,
  ) {
    // Declared even when the sweep is dormant, so /health lists it (stale).
    this.heartbeats?.register(WORKER_HEARTBEAT_NAMES.staleApprovalSweep, STALE_SWEEP_INTERVAL_MS);
  }

  @Cron(CronExpression.EVERY_HOUR, { timeZone: BUSINESS_TIME_ZONE })
  async scheduledSweep(): Promise<void> {
    if (!notifySweepEnabled()) return; // dormant until deliberately turned on
    if (this.notifier.isDormant()) return; // no room wired → nothing to post
    if (this.running) return; // never overlap a slow sweep with the next tick
    this.running = true;
    try {
      const reminded = await this.runSweep();
      // EO-SILENT-F5: a completed sweep is the heartbeat.
      this.heartbeats?.markOk(WORKER_HEARTBEAT_NAMES.staleApprovalSweep);
      if (reminded > 0)
        this.logger.log(`stale-approval sweep: reminded on ${reminded} pending item(s)`);
    } catch (err) {
      this.logger.warn(`stale-approval sweep failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * One sweep pass: find due PENDING items, post ONE grouped reminder, stamp each.
   * Returns how many items were reminded (0 = nothing due / post failed). `now` is
   * injectable for deterministic tests.
   */
  async runSweep(now: Date = new Date()): Promise<number> {
    const staleBefore = new Date(now.getTime() - STALE_AFTER_MS);
    // Cross-tenant enumeration via the sanctioned systemClient (BYPASSRLS), bounded
    // and oldest-first so the digest's "oldest …" and the bullet order are stable.
    const rows: SweepRow[] = await this.prisma.systemClient.agentInboxItem.findMany({
      where: { state: AgentInboxState.PENDING, createdAt: { lt: staleBefore } },
      orderBy: { createdAt: 'asc' },
      take: SWEEP_SCAN_LIMIT,
      select: {
        id: true,
        workspaceId: true,
        kind: true,
        summary: true,
        draftedBy: true,
        createdAt: true,
        payload: true,
      },
    });

    // Due = never reminded, or last reminded > REMIND_INTERVAL_MS ago (JSON-field
    // predicate done in JS — cheaper + clearer than a Prisma JSON filter).
    const due = rows.filter((r) => {
      const last = readLastReminded(r.payload);
      return !last || now.getTime() - last.getTime() > REMIND_INTERVAL_MS;
    });
    if (due.length === 0) return 0;

    // CLAIM the reminder slot FIRST (Kit F92, dormant by default): the per-item
    // conditional update (state still PENDING, lastRemindedAt still null/stale)
    // is the cross-instance fence. A second concurrent sweep claims ZERO items
    // (the first one already stamped them) and posts nothing: two sweeps can
    // never post two reminders for the same items. The stamp IS the claim, so
    // a failed post leaves the items un-claimed and they re-remind next sweep.
    const claimed: SweepRow[] = [];
    for (const r of due) {
      try {
        if (await this.claimReminder(r, now)) claimed.push(r);
      } catch (err) {
        // Degrade-clean: a claim failure just means this item may re-remind next
        // sweep, never fatal to the rest.
        this.logger.warn(`stale-approval claim failed for item ${r.id}: ${(err as Error).message}`);
      }
    }
    if (claimed.length === 0) return 0;

    // ONE grouped message for the CLAIMED items. A failed post (false, or a
    // throw: EO168-R2-P3-5) releases the claims so the items re-remind next
    // sweep.
    let delivered = false;
    try {
      delivered = await this.notifier.notifyText(this.formatDigest(claimed, now));
    } catch (err) {
      this.logger.warn(`stale-approval reminder post failed: ${(err as Error).message}`);
    }
    if (!delivered) {
      for (const r of claimed) {
        try {
          await this.releaseReminder(r, now);
        } catch (err) {
          this.logger.warn(
            `stale-approval release failed for item ${r.id}: ${(err as Error).message}`,
          );
        }
      }
      return 0;
    }
    return claimed.length;
  }

  /**
   * Claim one item's reminder slot: stamp notify.lastRemindedAt = now only if
   * the item is still PENDING and the stamp is still the one this sweep read
   * (absent counts as null). SQL, not a Prisma JSON path filter: `equals:
   * JsonNull` does not match a MISSING path, so a never-reminded item (no
   * `notify` key) could never be claimed (EO167-F-9). Only that one key is
   * written; the rest of the payload is left as stored.
   */
  async claimReminder(r: SweepRow, now: Date): Promise<boolean> {
    const seen = rawLastReminded(r.payload);
    const count = await this.prisma.withWorkspace(
      r.workspaceId,
      'notify-sweep',
      (tx) =>
        tx.$executeRaw`
        UPDATE "agent_inbox_items"
        SET "payload" = jsonb_set(
          CASE WHEN jsonb_typeof("payload") = 'object' THEN "payload" ELSE '{}'::jsonb END,
          '{notify}',
          CASE WHEN jsonb_typeof("payload"->'notify') = 'object' THEN "payload"->'notify' ELSE '{}'::jsonb END
            || jsonb_build_object('lastRemindedAt', ${now.toISOString()}::text)
        )
        WHERE "id" = ${r.id}
          AND "workspaceId" = ${r.workspaceId}
          AND "state" = 'PENDING'
          AND ("payload" #>> '{notify,lastRemindedAt}') IS NOT DISTINCT FROM ${seen}::text`,
    );
    return count === 1;
  }

  /**
   * Undo this sweep's claim after a failed post: put back the stamp it replaced
   * (or drop the key when there was none). Touches only notify.lastRemindedAt,
   * and only while it is still this sweep's stamp (EO167-F-10).
   */
  async releaseReminder(r: SweepRow, now: Date): Promise<void> {
    const seen = rawLastReminded(r.payload);
    await this.prisma.withWorkspace(
      r.workspaceId,
      'notify-sweep',
      (tx) =>
        tx.$executeRaw`
        UPDATE "agent_inbox_items"
        SET "payload" = CASE
          WHEN ${seen}::text IS NULL THEN "payload" #- '{notify,lastRemindedAt}'
          ELSE jsonb_set("payload", '{notify,lastRemindedAt}', to_jsonb(${seen}::text))
        END
        WHERE "id" = ${r.id}
          AND "workspaceId" = ${r.workspaceId}
          AND "state" = 'PENDING'
          AND ("payload" #>> '{notify,lastRemindedAt}') = ${now.toISOString()}::text`,
    );
  }

  /** The grouped reminder: header + up to MAX_BULLETS lines + overflow + deep link. */
  formatDigest(due: SweepRow[], now: Date): string {
    const n = due.length;
    const oldestAge = humanAge(now.getTime() - due[0].createdAt.getTime());
    const header = `⏳ ${n} approval${n === 1 ? '' : 's'} waiting, oldest ${oldestAge}:`;

    const shown = due.slice(0, MAX_BULLETS);
    const bullets = shown.map((r) => `• ${this.bulletLine(r, now)}`);
    const remaining = n - shown.length;
    if (remaining > 0) bullets.push(`• …and ${remaining} more`);

    return [header, ...bullets, AGENT_INBOX_DEEP_LINK].join('\n');
  }

  /** One item's bullet: its summary (or a kind fallback) + its own age. */
  private bulletLine(r: SweepRow, now: Date): string {
    const age = humanAge(now.getTime() - r.createdAt.getTime());
    // EO-XSS-STABLE-MD-1: summary/kind/draftedBy are outside-controlled.
    const summary = escapeStableMarkdown((r.summary ?? '').trim());
    const kind = escapeStableMarkdown((r.kind ?? 'item').toLowerCase());
    const by = escapeStableMarkdown((r.draftedBy ?? '').trim()) || 'an agent';
    const label = summary || `${kind} from ${by}`;
    return `${label} (${age})`;
  }
}
