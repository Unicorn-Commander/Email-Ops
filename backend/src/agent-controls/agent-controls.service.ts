/**
 * AgentControlsService — the workspace kill switch + the activity/audit feed.
 *
 * The kill switch is `Workspace.agentsPaused` (read by EmailService.composeEmail
 * to refuse agent compose while paused). Toggling it records a PAUSED/RESUMED row
 * in the agent-mail action log, which is also the source of the activity feed.
 * Workspace-scoped via withWorkspace (RLS scopes the event reads/writes).
 */

import { Injectable, Logger } from '@nestjs/common';
import { AgentActionKind, AgentInboxState, AgentSendKitState, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { resolveMailboxScope } from '../common/mailbox/mailbox-scope';
import { PERSON_ERASURE_LEDGER_PREFIX } from '../ops/person-erasure.ledger';
import { AgentActivityView, AgentControlsView, AgentMetricsView } from './agent-controls.types';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
/** A scoped member's feed scans at most this many newest events to fill a page. */
const SCOPED_SCAN_PAGES = 5;
/** Upper bound on rows read to compute a scoped member's windowed counts. */
const SCOPED_COUNT_CAP = 10_000;

/** Metrics window bounds (days). Default a week; clamp so a hostile query can't scan forever. */
const DEFAULT_WINDOW_DAYS = 7;
const MIN_WINDOW_DAYS = 1;
const MAX_WINDOW_DAYS = 90;

/** Agent-action kinds that represent a real SEND (autonomous or approved-then-sent). */
const SENT_KINDS: AgentActionKind[] = [AgentActionKind.AUTONOMOUS_SEND, AgentActionKind.APPROVED];

/**
 * Parse the `?window=` query (e.g. "7d", "30d", or a bare number of days) into a
 * clamped day count. Anything unparseable falls back to the default.
 */
export function parseWindowDays(raw?: string): number {
  if (!raw) return DEFAULT_WINDOW_DAYS;
  const m = /^(\d+)\s*d?$/i.exec(raw.trim());
  const n = m ? Number.parseInt(m[1], 10) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_WINDOW_DAYS;
  return Math.min(Math.max(Math.trunc(n), MIN_WINDOW_DAYS), MAX_WINDOW_DAYS);
}

@Injectable()
export class AgentControlsService {
  private readonly logger = new Logger(AgentControlsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Read the kill switch. */
  async getControls(workspaceId: string, ucUid: string | null): Promise<AgentControlsView> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const ws = await tx.workspace.findUnique({
        where: { id: workspaceId },
        select: { agentsPaused: true },
      });
      return { agents_paused: ws?.agentsPaused ?? false };
    });
  }

  /** Set the kill switch; records a PAUSED/RESUMED event when the value changes. */
  async setControls(
    workspaceId: string,
    ucUid: string | null,
    agentsPaused: boolean,
  ): Promise<AgentControlsView> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const before = await tx.workspace.findUnique({
        where: { id: workspaceId },
        select: { agentsPaused: true },
      });
      const wasPaused = before?.agentsPaused ?? false;
      if (wasPaused !== agentsPaused) {
        // EO-STATUS-GUARD-1 (S6): claim the transition from the observed prior
        // value (agentsPaused = wasPaused → agentsPaused). Two concurrent
        // toggles read the same prior and would otherwise both flip the row and
        // both audit — the loser's claim matches 0 rows and records nothing.
        const claimed = await tx.workspace.updateMany({
          where: { id: workspaceId, agentsPaused: wasPaused },
          data: { agentsPaused },
        });
        if (claimed.count === 0) {
          // Lost the race: report the ACTUAL current value, not the requested
          // one, so the UI reflects the state another toggle just committed.
          const current = await tx.workspace.findUnique({
            where: { id: workspaceId },
            select: { agentsPaused: true },
          });
          return { agents_paused: current?.agentsPaused ?? agentsPaused };
        }
        await tx.agentActionEvent.create({
          data: {
            workspaceId,
            kind: agentsPaused ? AgentActionKind.PAUSED : AgentActionKind.RESUMED,
            actorUcUid: ucUid,
            detail: agentsPaused ? 'All agents paused' : 'Agents resumed',
          },
        });
      }
      return { agents_paused: agentsPaused };
    });
  }

  /**
   * Recent agent-mail activity (the audit feed), newest-first.
   *
   * The feed carries message subjects (AUTONOMOUS_SEND detail) and SMS
   * recipient numbers, so it follows the caller's mailbox scope like
   * listAutoSentFeed: a member whose scope is restricted (mailbox_scope=OWNED,
   * or a PAT allowlist) sees only events whose email message was sent through
   * a mailbox in scope. Events with no email message behind them (SMS sends,
   * pause/resume, mailbox admin) are workspace-level and shown only to
   * ADMIN/OWNER/ALL-scope callers.
   */
  async listActivity(
    workspaceId: string,
    ucUid: string | null,
    limit = DEFAULT_LIMIT,
  ): Promise<AgentActivityView[]> {
    const take = Math.min(Math.max(Math.trunc(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const restricted = scope.governed && !scope.unrestricted;
      // Restricted callers scan in full pages so a small `limit` still finds
      // their events behind newer foreign ones.
      const pageSize = restricted ? MAX_LIMIT : take;
      const readPage = (skip: number) =>
        tx.agentActionEvent.findMany({
          // O1: the person-erasure ledger reuses MAILBOX_ACCESS_REVOKED; it is
          // operator evidence (hash, counts, hold reference), not activity.
          where: { workspaceId, NOT: { id: { startsWith: PERSON_ERASURE_LEDGER_PREFIX } } },
          orderBy: { createdAt: 'desc' },
          take: pageSize,
          ...(skip ? { skip } : {}),
        });
      let rows = await readPage(0);
      if (restricted) {
        // messageId is a soft reference (no FK), so the fence is applied here:
        // scan newest-first in bounded pages and keep only in-scope events.
        const visible: typeof rows = [];
        let page = rows;
        for (let scanned = 1; page.length > 0; scanned++) {
          const ids = [...new Set(page.map((e) => e.messageId).filter((v): v is string => !!v))];
          const inScope =
            ids.length && scope.ids.length
              ? await tx.emailMessage.findMany({
                  where: { workspaceId, id: { in: ids }, mailboxAccountId: { in: scope.ids } },
                  select: { id: true },
                })
              : [];
          const allowed = new Set(inScope.map((m) => m.id));
          // EO-VIS-1: an event with no message (pause, mailbox admin) is shown
          // only for an agent granted to the caller.
          const grantedAgents = new Set(scope.agentKeys ?? []);
          visible.push(
            ...page.filter((e) =>
              e.messageId
                ? allowed.has(e.messageId)
                : !!e.agentKey && grantedAgents.has(e.agentKey),
            ),
          );
          if (visible.length >= take || page.length < pageSize || scanned >= SCOPED_SCAN_PAGES) {
            break;
          }
          page = await readPage(scanned * pageSize);
        }
        rows = visible.slice(0, take);
      }
      return rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        agent_key: r.agentKey,
        message_id: r.messageId,
        actor_uc_uid: r.actorUcUid,
        detail: r.detail,
        created_at: r.createdAt?.toISOString() ?? null,
      }));
    });
  }

  /**
   * Real, server-side rail metrics — the honest replacement for the client-side
   * "Triaged" proxy that used to guess from activity-feed volume. Each field is a
   * genuine count over the RLS-fenced, workspace-scoped tables:
   *
   *   triaged  — distinct threads an AGENT filed (ThreadDisposition.setByAgentKey
   *              non-null) whose disposition was set/updated within the window.
   *              (workspaceId + threadId is unique, so the count is distinct
   *              threads. Human-only triage — setByAgentKey null — is excluded.)
   *   sent     — AgentActionEvent rows of AUTONOMOUS_SEND (L2 self-send) or
   *              APPROVED (a staged draft a human approved → sent) in the window.
   *   awaiting — CURRENT pending agent-inbox items (not windowed): the same value
   *              the nav badge reads. "How many drafts still need a human?"
   *
   * Mailbox scope: a restricted caller (mailbox_scope=OWNED or a PAT allowlist)
   * gets counts for their own mailboxes only, like home-summary and
   * email-health. `sent` counts events whose email message is in scope;
   * `awaiting` uses the email-health predicates; `triaged` counts agent-filed
   * threads that have a stored message in an in-scope mailbox (a disposition
   * has no mailbox column, so a thread with no stored message is not counted
   * for a restricted caller: undercount, never a leak).
   *
   * Every predicate carries an explicit `workspaceId` (defense-in-depth: RLS is
   * inert under the owner role today, so the predicate is the real tenant fence —
     * the command-center hardening lesson). Degrade-clean: any failure logs and
    * returns zeros with `available: false` (EO-SWALLOWED-EMPTY-FIX-1 F4), so a
    * DB outage never renders as real zero counters; this endpoint NEVER 500s.
    */
  async getMetrics(
    workspaceId: string,
    ucUid: string | null,
    windowDays: number = DEFAULT_WINDOW_DAYS,
  ): Promise<AgentMetricsView> {
    const window = Math.min(
      Math.max(Math.trunc(windowDays) || DEFAULT_WINDOW_DAYS, MIN_WINDOW_DAYS),
      MAX_WINDOW_DAYS,
    );
    const since = new Date(Date.now() - window * 24 * 60 * 60 * 1000);
    try {
      return await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
        const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
        if (scope.governed && !scope.unrestricted) {
          return this.scopedMetrics(tx, workspaceId, scope.ids, since, window);
        }
        const [triaged, sent, awaiting, proposedKits] = await Promise.all([
          tx.threadDisposition.count({
            where: {
              workspaceId,
              setByAgentKey: { not: null },
              updatedAt: { gte: since },
            },
          }),
          tx.agentActionEvent.count({
            where: {
              workspaceId,
              kind: { in: SENT_KINDS },
              createdAt: { gte: since },
            },
          }),
          tx.agentInboxItem.count({
            where: { workspaceId, state: AgentInboxState.PENDING },
          }),
          tx.agentSendKit?.count
            ? tx.agentSendKit.count({ where: { workspaceId, state: AgentSendKitState.PROPOSED } })
            : Promise.resolve(0),
        ]);
        return { triaged, sent, awaiting: awaiting + proposedKits, window_days: window };
      });
    } catch (err) {
      // Never surface a 500 for a metrics widget — degrade to zeros, log for ops.
      // EO-SWALLOWED-EMPTY-FIX-1 (F4): the zeros carry available:false so the
      // rail can say "could not load" instead of rendering an outage as truth.
      this.logger.warn(
        `agent-metrics failed for workspace=${workspaceId}: ${(err as Error).message}`,
      );
      return { triaged: 0, sent: 0, awaiting: 0, window_days: window, available: false };
    }
  }

  /** getMetrics for a caller restricted to `mailboxIds` (see getMetrics doc). */
  private async scopedMetrics(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    mailboxIds: string[],
    since: Date,
    window: number,
  ): Promise<AgentMetricsView> {
    if (mailboxIds.length === 0) return { triaged: 0, sent: 0, awaiting: 0, window_days: window };
    const inScope = { mailboxAccountId: { in: mailboxIds } };
    const [dispositions, sentEvents, mailboxes, awaiting] = await Promise.all([
      tx.threadDisposition.findMany({
        where: { workspaceId, setByAgentKey: { not: null }, updatedAt: { gte: since } },
        select: { threadId: true },
        orderBy: { updatedAt: 'desc' },
        take: SCOPED_COUNT_CAP,
      }),
      tx.agentActionEvent.findMany({
        where: {
          workspaceId,
          kind: { in: SENT_KINDS },
          createdAt: { gte: since },
          messageId: { not: null },
        },
        select: { messageId: true },
        orderBy: { createdAt: 'desc' },
        take: SCOPED_COUNT_CAP,
      }),
      tx.mailboxAccount.findMany({
        where: { workspaceId, id: { in: mailboxIds } },
        select: { emailAddress: true },
      }),
      tx.agentInboxItem.count({
        where: { workspaceId, state: AgentInboxState.PENDING, message: { is: inScope } },
      }),
    ]);
    const threadIds = dispositions.map((d) => d.threadId);
    const messageIds = [...new Set(sentEvents.map((e) => e.messageId as string))];
    const [threads, messages, proposedKits] = await Promise.all([
      threadIds.length
        ? tx.emailMessage.findMany({
            where: { workspaceId, threadId: { in: threadIds }, ...inScope },
            select: { threadId: true },
            distinct: ['threadId'],
          })
        : Promise.resolve([]),
      messageIds.length
        ? tx.emailMessage.findMany({
            where: { workspaceId, id: { in: messageIds }, ...inScope },
            select: { id: true },
          })
        : Promise.resolve([]),
      tx.agentSendKit.count({
        where: {
          workspaceId,
          state: AgentSendKitState.PROPOSED,
          fromAddress: { in: mailboxes.map((m) => m.emailAddress) },
        },
      }),
    ]);
    const visible = new Set(messages.map((m) => m.id));
    return {
      triaged: threads.length,
      sent: sentEvents.filter((e) => visible.has(e.messageId as string)).length,
      awaiting: awaiting + proposedKits,
      window_days: window,
    };
  }
}
