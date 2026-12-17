/**
 * EmailHealthService — the email-steward's "how's email?" report.
 *
 * Workspace-scoped (via withWorkspace, so RLS scopes every read) aggregate of the
 * mail engine config, the deliverable mailboxes, the approval queue (backlog +
 * age), recent send failures, and the registered agent fleet. Pure reads; no
 * mutation. Both the REST endpoint (a human panel) and the MCP tool (a Mail-Ops
 * steward agent) return this same report.
 */

import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  AgentAutonomyLevel,
  AgentInboxState,
  AgentSendKitState,
  EmailMessageStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { FederationPrincipalCheck } from '../common/workspace/federation-principal.check';
import { agentVisibleWhere, resolveMailboxScope } from '../common/mailbox/mailbox-scope';
import { EmailHealthCheck, EmailHealthReport } from './email-health.types';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_PENDING_HOURS = 24;
/** EO-168-G-2: the failedAt window the report surfaces (counts only). */
const INBOUND_FAILED_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Message statuses that count as a failed send in the health report: every
 * non-delivered terminal outcome. UNKNOWN_OUTCOME is included on purpose: the
 * provider result was never confirmed (e.g. "submission returned no id"), so the
 * message may or may not have left, and it must not read as healthy. REJECTED
 * (a person declined the draft) and WITHDRAWN (the drafting app took it back)
 * are deliberate decisions, not send failures, and are excluded.
 */
/**
 * EO-OPERATOR-HINT-1: the health report renders on the customer dashboard, so an
 * operator env-setting name (EMAIL_OPS_*) must never appear in a detail a
 * customer reads. The operator audience is an explicit allow-list of account
 * emails (`EMAIL_OPS_OPERATOR_EMAILS`, comma-separated); everyone else gets
 * plain customer wording. Wording only — statuses and check logic are untouched.
 */
export function isHealthOperator(
  email: string | null | undefined,
  allowList: string | undefined = process.env.EMAIL_OPS_OPERATOR_EMAILS,
): boolean {
  if (!email || !allowList) return false;
  const who = email.trim().toLowerCase();
  return allowList
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .includes(who);
}

const FAILED_SEND_STATUSES: EmailMessageStatus[] = [
  EmailMessageStatus.FAILED,
  EmailMessageStatus.BOUNCED,
  EmailMessageStatus.UNKNOWN_OUTCOME,
];

@Injectable()
export class EmailHealthService {
  private readonly logger = new Logger(EmailHealthService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly stalwart: StalwartPort,
    private readonly federationPrincipals: FederationPrincipalCheck,
  ) {}

  /**
   * Federation-principal signal. A missing principal makes a whole federated
   * seam return 403s that the CALLING app degrades into an empty panel — i.e. it
   * looks like "no data" rather than a fault. This is the check that refuses to
   * let that be quiet.
   */
  private federationCheck(operatorView: boolean): EmailHealthCheck {
    const s = this.federationPrincipals.getStatus();
    if (!s.checked) {
      return {
        key: 'federation_principals',
        label: 'Federation principals',
        status: 'warn',
        detail: 'The startup check has not run yet — federation health is UNKNOWN.',
      };
    }
    if (s.error) {
      const ref = randomUUID().slice(0, 8);
      this.logger.warn(`federation principal startup check failed ref ${ref}: ${s.error}`);
      return {
        key: 'federation_principals',
        label: 'Federation principals',
        status: 'warn',
        detail: `The startup check could not run. Federation health is UNKNOWN. (ref ${ref})`,
      };
    }
    if (s.missingRequired.length > 0) {
      const who = s.missingRequired.map((f) => `${f.actor} -> ${f.workspaceSlug}`).join('; ');
      return {
        key: 'federation_principals',
        label: 'Federation principals',
        status: 'fail',
        detail:
          `${s.missingRequired.length} required principal(s) MISSING: ${who}. ` +
          `Federated calls from those actors 403 and the caller will show an empty panel, not an error.`,
      };
    }
    if (s.actors.length > 0 && s.requiredPairs.length === 0) {
      return {
        key: 'federation_principals',
        label: 'Federation principals',
        status: 'warn',
        // EO-OPERATOR-HINT-1: the env-setting hint is operator wording. A
        // customer reading this row gets the plain outcome; the status and the
        // check logic are identical for both audiences.
        detail: operatorView
          ? `Actors are allow-listed (${s.actors.join(', ')}) but no required (actor, workspace) pairs are ` +
            `declared, so a missing principal would still fail silently. Set EMAIL_OPS_FEDERATION_REQUIRED_WORKSPACES.`
          : 'Mail federation is not set up for this workspace yet.',
      };
    }
    if (s.unlistedActorRows.length > 0) {
      const who = s.unlistedActorRows.map((f) => `${f.actor}@${f.workspaceSlug}`).join('; ');
      return {
        key: 'federation_principals',
        label: 'Federation principals',
        status: 'warn',
        detail: `All ${s.requiredPairs.length} required principal(s) present, but rows exist for non-allow-listed actors: ${who}.`,
      };
    }
    return {
      key: 'federation_principals',
      label: 'Federation principals',
      status: 'ok',
      detail:
        s.requiredPairs.length > 0
          ? `All ${s.requiredPairs.length} required (actor, workspace) principal(s) present and ACTIVE.`
          : 'No federation actors are accepted — nothing to assert.',
    };
  }

  async getReport(
    workspaceId: string,
    ucUid: string | null,
    opts: { operatorView?: boolean } = {},
  ): Promise<EmailHealthReport> {
    const operatorView = opts.operatorView === true;
    const engineConfigured = this.stalwart.isConfigured();
    const since = new Date(Date.now() - SEVEN_DAYS_MS);
    const inboundSince = new Date(Date.now() - INBOUND_FAILED_WINDOW_MS);

    const {
      mailboxes,
      agents,
      pending,
      proposedKits,
      failed7d,
      unknown7d,
      oldestUnknown,
      inboundFailed24h,
    } = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const mailboxes = await tx.mailboxAccount.findMany({
        where: {
          workspaceId,
          active: true,
          ...(scope.governed ? { id: { in: scope.ids } } : {}),
        },
        select: { id: true, emailAddress: true, isDefault: true },
      });
      const visibleMailboxIds = scope.ids;
      const visibleAddresses = mailboxes.map((mailbox) => mailbox.emailAddress);
      const mailboxMessageScope = scope.governed
        ? { mailboxAccountId: { in: visibleMailboxIds } }
        : {};
      const inboxItemScope = scope.governed
        ? { message: { is: { mailboxAccountId: { in: visibleMailboxIds } } } }
        : {};
      // EO-VIS-1: the agent rows counted are the caller's granted agents.
      const agentScope = agentVisibleWhere(scope);
      const kitScope = scope.governed ? { fromAddress: { in: visibleAddresses } } : {};
      const inboundScope = scope.governed ? { mailboxId: { in: visibleMailboxIds } } : {};
      const [agents, pending, proposedKits, failed7d, unknown7d, oldestUnknown, inboundFailed24h] =
        await Promise.all([
          tx.agent.findMany({
            where: {
              workspaceId,
              active: true,
              ...agentScope,
            },
            select: { autonomyLevel: true, mailboxAccountId: true },
          }),
          tx.agentInboxItem.findMany({
            where: { workspaceId, state: AgentInboxState.PENDING, ...inboxItemScope },
            select: { createdAt: true },
            orderBy: { createdAt: 'asc' },
          }),
          tx.agentSendKit?.findMany
            ? tx.agentSendKit.findMany({
                where: { workspaceId, state: AgentSendKitState.PROPOSED, ...kitScope },
                select: { proposedAt: true },
              })
            : Promise.resolve([]),
          tx.emailMessage.count({
            where: {
              workspaceId,
              status: { in: FAILED_SEND_STATUSES },
              createdAt: { gte: since },
              ...mailboxMessageScope,
            },
          }),
          tx.emailMessage.count({
            where: {
              workspaceId,
              status: EmailMessageStatus.UNKNOWN_OUTCOME,
              createdAt: { gte: since },
              ...mailboxMessageScope,
            },
          }),
          tx.emailMessage.findFirst({
            where: {
              workspaceId,
              status: EmailMessageStatus.UNKNOWN_OUTCOME,
              createdAt: { gte: since },
              ...mailboxMessageScope,
            },
            select: { createdAt: true },
            orderBy: { createdAt: 'asc' },
          }),
          // EO-168-G-2: failedAt was written by the inbound watcher's give-up
          // path and read by nothing; surface the count (and only the count)
          // so a poison message that stopped a mailbox is visible here.
          tx.inboundProcessedMessage.count({
            where: {
              workspaceId,
              failedAt: { gte: inboundSince },
              ...inboundScope,
            },
          }),
        ]);
      return {
        mailboxes,
        agents,
        pending,
        proposedKits,
        failed7d,
        unknown7d,
        oldestUnknown,
        inboundFailed24h,
      };
    });

    const defaultMailbox = mailboxes.find((m) => m.isDefault)?.emailAddress ?? null;
    const autonomousAgents = agents.filter(
      (a) => a.autonomyLevel === AgentAutonomyLevel.L2_AUTONOMOUS_AUDIT,
    ).length;
    const agentsWithoutMailbox = agents.filter((a) => !a.mailboxAccountId).length;
    const pendingDates = [
      ...pending.map((row) => row.createdAt),
      ...proposedKits
        .map((row) => row.proposedAt)
        .filter((date): date is Date => date instanceof Date),
    ].sort((a, b) => a.getTime() - b.getTime());
    const pendingApprovals = pending.length + proposedKits.length;
    const oldestPendingAgeHours = pendingDates.length
      ? Math.round(((Date.now() - pendingDates[0].getTime()) / 3_600_000) * 10) / 10
      : null;
    const oldestUnknownOutcomeAgeHours =
      oldestUnknown?.createdAt instanceof Date
        ? Math.round(((Date.now() - oldestUnknown.createdAt.getTime()) / 3_600_000) * 10) / 10
        : null;

    const checks: EmailHealthCheck[] = [];

    checks.push(
      engineConfigured
        ? {
            key: 'engine',
            label: 'Mail engine',
            status: 'ok',
            detail: 'Configured — sends route to the engine.',
          }
        : {
            key: 'engine',
            label: 'Mail engine',
            status: 'fail',
            detail:
              'Not configured — sends record FAILED (degrade-clean) until the engine is wired.',
          },
    );

    if (defaultMailbox) {
      checks.push({
        key: 'default_mailbox',
        label: 'Default mailbox',
        status: 'ok',
        detail: `Outbound mail is sent as ${defaultMailbox}.`,
      });
    } else {
      checks.push({
        key: 'default_mailbox',
        label: 'Default mailbox',
        status: mailboxes.length ? 'warn' : 'fail',
        detail: mailboxes.length
          ? 'No mailbox is flagged default — the From identity is ambiguous.'
          : 'No mailbox accounts configured — nothing can send.',
      });
    }

    if (pendingApprovals === 0) {
      checks.push({
        key: 'pending_queue',
        label: 'Approval queue',
        status: 'ok',
        detail: 'No drafts awaiting approval.',
      });
    } else {
      const stale = (oldestPendingAgeHours ?? 0) >= STALE_PENDING_HOURS;
      checks.push({
        key: 'pending_queue',
        label: 'Approval queue',
        status: stale ? 'warn' : 'ok',
        detail: `${pendingApprovals} awaiting approval${
          stale ? `, oldest ${formatAge(oldestPendingAgeHours)} old` : ''
        }.`,
      });
    }

    if (failed7d === 0) {
      checks.push({
        key: 'failed_sends',
        label: 'Recent sends',
        status: 'ok',
        detail: 'No failed sends in the last 7 days.',
      });
    } else {
      const unknownNote =
        unknown7d > 0
          ? ` ${unknown7d} of them unknown outcome (provider result never confirmed), oldest ${formatAge(oldestUnknownOutcomeAgeHours)} old.`
          : '';
      checks.push({
        key: 'failed_sends',
        label: 'Recent sends',
        status: 'warn',
        detail: `${failed7d} send${failed7d === 1 ? '' : 's'} failed (FAILED, BOUNCED or unknown outcome) in the last 7 days.${unknownNote}`,
      });
    }

    // EO-168-G-2: inbound messages the watcher gave up on (failedAt) in the
    // last 24 h. Counts only - the message stays in the mailbox, but a nonzero
    // count means a rules/reply failure stopped processing somewhere.
    if (inboundFailed24h === 0) {
      checks.push({
        key: 'inbound_failures',
        label: 'Inbound failures',
        status: 'ok',
        detail: 'No inbound messages finished as failed in the last 24 hours.',
      });
    } else {
      checks.push({
        key: 'inbound_failures',
        label: 'Inbound failures',
        status: 'warn',
        detail: `${inboundFailed24h} inbound message${inboundFailed24h === 1 ? '' : 's'} finished as failed in the last 24 hours (the watcher's retries gave up; the mail itself stays in the mailbox).`,
      });
    }

    if (agentsWithoutMailbox > 0) {
      checks.push({
        key: 'agents_without_mailbox',
        label: 'Agent mailboxes',
        status: 'warn',
        detail: `${agentsWithoutMailbox} active agent${agentsWithoutMailbox === 1 ? ' has' : 's have'} no mailbox assigned (falls back to the default).`,
      });
    } else if (agents.length > 0) {
      checks.push({
        key: 'agents_without_mailbox',
        label: 'Agent mailboxes',
        status: 'ok',
        detail: 'Every active agent has a sending mailbox.',
      });
    }

    // Federation principals: process-wide (not workspace-scoped), but reported
    // here because this is the surface a steward actually reads.
    checks.push(this.federationCheck(operatorView));

    const status: EmailHealthReport['status'] = checks.some((c) => c.status === 'fail')
      ? 'degraded'
      : checks.some((c) => c.status === 'warn')
        ? 'attention'
        : 'ok';

    return {
      status,
      checks,
      setup: {
        engine_configured: engineConfigured,
        default_mailbox: defaultMailbox,
        mailbox_count: mailboxes.length,
        agent_count: agents.length,
        autonomous_agents: autonomousAgents,
      },
      queue: {
        pending_approvals: pendingApprovals,
        oldest_pending_age_hours: oldestPendingAgeHours,
        failed_sends_7d: failed7d,
        unknown_outcome_7d: unknown7d,
        oldest_unknown_outcome_age_hours: oldestUnknownOutcomeAgeHours,
        inbound_failed_24h: inboundFailed24h,
      },
      generated_at: new Date().toISOString(),
    };
  }
}

function formatAge(hours: number | null): string {
  if (hours == null) return 'n/a';
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  if (hours < 48) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}
