import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import {
  AgentInboxState,
  MembershipStatus,
  ScheduledSendState,
  WorkspaceRole,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { resolveMailboxScope } from '../common/mailbox/mailbox-scope';

export interface HomeSummaryMetric {
  label: string;
  value: number | string;
  href: string | null;
}

export interface HomeSummaryItem {
  title: string;
  subtitle: string | null;
  href: string | null;
  at: string | null;
  kind: string;
}

export interface HomeSummaryResponse {
  state: 'ok' | 'empty' | 'not_member';
  updatedAt: string;
  metrics: HomeSummaryMetric[];
  items: HomeSummaryItem[];
}

interface ComputeResult {
  response: HomeSummaryResponse;
  workspaceId: string | null;
  state: HomeSummaryResponse['state'];
}

/**
 * Read-only Home summary for the ops-center-home caller (HOME SUMMARY CONTRACT
 * v1 + v1.1 role scope, DESKO-128 (2) / GATE-DESKO-135 (3)).
 *
 * It reuses the app's OWN scoped queries (resolveMailboxScope + the same
 * agent-inbox scope predicate the approval queue uses) so the numbers never
 * exceed what the person can already see in the app UI for that workspace. It
 * reads ONLY the app's database — never the mail engine, James or Postmark —
 * so it has no side effects and cannot leak a message body.
 *
 * Role scope (v1.1): OWNER/ADMIN see workspace totals; MEMBER sees only their
 * own scoped mailboxes; VIEWER gets what the app already allows, which for this
 * app is nothing (no rings).
 */
@Injectable()
export class HomeSummaryService {
  private readonly logger = new Logger(HomeSummaryService.name);
  // Self-contained DB client: the route is mounted without the full PrismaModule
  // graph (the caller guard resolves no user), so it owns its connection.
  private readonly prisma = new PrismaService();

  constructor(private readonly config: ConfigService) {}

  async summary(params: {
    workspace?: string;
    email?: string;
    callerAzp: string;
  }): Promise<HomeSummaryResponse> {
    const started = Date.now();
    const workspaceParam = (params.workspace ?? '').trim();
    const emailParam = (params.email ?? '').trim();
    // The service token ALONE never sees data: the answer is always for one
    // named person in one named workspace.
    if (!workspaceParam || !emailParam) {
      throw new BadRequestException('workspace and email are required');
    }

    const emailHash = createHash('sha256')
      .update(emailParam.toLowerCase())
      .digest('hex')
      .slice(0, 12);
    const result = await this.compute(workspaceParam, emailParam);
    this.audit(
      params.callerAzp,
      result.workspaceId ?? workspaceParam,
      emailHash,
      result.state,
      Date.now() - started,
    );
    return result.response;
  }

  private async compute(workspaceParam: string, emailParam: string): Promise<ComputeResult> {
    // 1. Resolve the workspace by workspaces.id OR this app's Ops-Center org
    //    column (opsCenterOrgId). Exactly one must match, else not_member.
    const wsRows = await this.prisma.workspace.findMany({
      where: { OR: [{ id: workspaceParam }, { opsCenterOrgId: workspaceParam }] },
      select: { id: true },
      take: 2,
    });
    if (wsRows.length !== 1) return this.notMember(workspaceParam);
    const workspaceId = wsRows[0].id;

    // 2. Resolve the person: EXACTLY ONE active user, case-insensitive + trimmed.
    //    Zero or more than one match (or a deactivated user) -> not_member.
    const users = await this.prisma.user.findMany({
      where: { isActive: true, email: { equals: emailParam, mode: 'insensitive' } },
      select: { id: true, keycloakId: true },
      take: 2,
    });
    if (users.length !== 1) return this.notMember(workspaceId);
    const user = users[0];
    const userKey = user.keycloakId ?? user.id;

    // 3. The person must be an ACTIVE member of that workspace; take their role.
    const membership = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey, workspaceId } },
      select: { role: true, status: true },
    });
    if (!membership || membership.status !== MembershipStatus.ACTIVE) {
      return this.notMember(workspaceId);
    }

    // 4. VIEWER: the app shows a viewer no Home rings -> empty with nothing.
    if (membership.role === WorkspaceRole.VIEWER) {
      return {
        workspaceId,
        state: 'empty',
        response: { state: 'empty', updatedAt: new Date().toISOString(), metrics: [], items: [] },
      };
    }

    // 5. OWNER/ADMIN/MEMBER: compute the rings with the person's own scope.
    return this.prisma.withWorkspace(workspaceId, userKey, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, userKey);

      // 'Drafts waiting your approval': PENDING agent-inbox items the person may
      // approve, using the SAME mailbox-scope predicate the approval queue uses
      // (email.service.ts agentInboxScopeWhere). Cleanup/SMS items (no message)
      // stay visible to the workspace queue; an OWNED member does not see an
      // email draft staged on a foreign mailbox or staged without one.
      const draftsWhere = {
        workspaceId,
        state: AgentInboxState.PENDING,
        ...(scope.governed
          ? {
              OR: [
                { messageId: null },
                { message: { is: { mailboxAccountId: { in: scope.ids } } } },
                ...(scope.unrestricted ? [{ message: { is: { mailboxAccountId: null } } }] : []),
              ],
            }
          : {}),
      };

      // 'Scheduled sends': PENDING scheduled sends on mailboxes in scope.
      const [drafts, scheduled] = await Promise.all([
        tx.agentInboxItem.count({ where: draftsWhere }),
        tx.scheduledSend.count({
          where: { workspaceId, state: ScheduledSendState.PENDING, mailboxId: { in: scope.ids } },
        }),
      ]);

      const metrics: HomeSummaryMetric[] = [
        { label: 'Drafts waiting your approval', value: drafts, href: this.uiUrl('/agent-inbox') },
        { label: 'Scheduled sends', value: scheduled, href: this.uiUrl('/agent-inbox') },
      ];
      const hasAnything = drafts > 0 || scheduled > 0;
      const state: HomeSummaryResponse['state'] = hasAnything ? 'ok' : 'empty';
      return {
        workspaceId,
        state,
        response: {
          state,
          updatedAt: new Date().toISOString(),
          metrics,
          // 'Unread conversations' + unread-thread items require the mail engine
          // (Stalwart read flags), which this route must NOT call. Per the task
          // NOTES we return the DB-only rings and no items. See PR body.
          items: [],
        },
      };
    });
  }

  private notMember(workspaceId: string | null): ComputeResult {
    return {
      workspaceId,
      state: 'not_member',
      response: {
        state: 'not_member',
        updatedAt: new Date().toISOString(),
        metrics: [],
        items: [],
      },
    };
  }

  /** Absolute URL into this app's own UI for a ring (never localhost). */
  private uiUrl(path: string): string {
    const base = (this.config.get<string>('FRONTEND_URL') || '').replace(/\/+$/, '');
    return `${base}${path}`;
  }

  /** One INFO line per call: azp, workspace, sha256(email)[:12], state, ms. */
  private audit(
    azp: string,
    workspaceId: string,
    emailHash: string,
    state: string,
    ms: number,
  ): void {
    this.logger.log(
      `home_summary caller=${azp} workspace=${workspaceId} email=${emailHash} state=${state} ms=${ms}`,
    );
  }
}
