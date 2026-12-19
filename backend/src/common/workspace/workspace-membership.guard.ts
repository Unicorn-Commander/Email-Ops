import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Membership, User, WorkspaceRole } from '@prisma/client';
import { MembershipService } from './membership.service';
import { defaultWorkspaceId, WithWorkspaceClaim } from './workspace.util';
import { NoWorkspaceAccessException } from '../../auth/no-workspace-access.exception';
import { roleAtLeast } from './role-rank';
import {
  WORKSPACE_ROLE_FLOOR_KEY,
  WORKSPACE_ROLE_FLOOR_MESSAGE,
} from './workspace-role-floor.decorator';

/**
 * Gate for workspace-scoped routes (SUITE-IDENTITY §D4/§D5).
 *
 * Addressing precedence for the requested workspace (D4):
 *   path param `workspaceId`/`workspace_id` → `X-Workspace-Id` header →
 *   `workspace_id` claim (surfaced as req.user.__workspaceClaim) →
 *   the caller's own default ACTIVE membership (EO-VIEWER-WRITE-FIX-1, F-0) →
 *   the configured bootstrap default.
 *
 * Behavior is gated by EMAIL_OPS_TENANCY_ENABLED (default OFF) inside
 * MembershipService.resolveAndAuthorize:
 *   - OFF: no-op (resolves to default; never throws) — today's behavior.
 *   - ON : 403 unless the user has an active Membership in the resolved
 *          workspace; the resolved id is stashed on `req.workspaceId` for
 *          handlers / the GUC chokepoint to consume.
 *
 * This guard is additive: it is NOT applied globally. Routes opt in via
 * `@UseGuards(WorkspaceMembershipGuard)`. Wiring it onto the workspace REST
 * surface is the Phase-2+ step that flips alongside the runtime role.
 */
@Injectable()
export class WorkspaceMembershipGuard implements CanActivate {
  constructor(
    private readonly membership: MembershipService,
    // EO-ROLE-FLOOR-1: reads the @RequireWorkspaceRole() floor off the handler.
    // Defaulted so the existing direct-construction specs stay unchanged.
    private readonly reflector: Reflector = new Reflector(),
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user: (User & Partial<WithWorkspaceClaim>) | undefined = req?.user;
    if (!user) {
      // No authenticated user — let the auth guard own this; don't mask a 401.
      throw new ForbiddenException('Authentication required.');
    }

    const { requested, memberships } = await this.resolveRequestedWorkspace(req, user);

    let resolved: Awaited<ReturnType<MembershipService['resolveWithRole']>>;
    try {
      // EO-GUARD-P3-2: hand the F-0 list (when this request loaded one) to the
      // resolve so the guarded request queries memberships once, not three.
      resolved = await this.membership.resolveWithRole(user, requested, memberships);
    } catch (error) {
      if (
        error instanceof ForbiddenException &&
        error.message === 'No workspace access for this user.'
      ) {
        throw new NoWorkspaceAccessException();
      }
      throw error;
    }
    const { workspaceId, role } = resolved;
    // EO-ROLE-FLOOR-1: a handler can declare a role floor with
    // @RequireWorkspaceRole(MEMBER) (e.g. every mutating mail route). The floor
    // is compared against the membership's REAL role (resolveWithRole already
    // fails closed to VIEWER when there is no active membership) and fires
    // BEFORE the handler runs, so a VIEWER never reaches a row write. This is
    // independent of EMAIL_OPS_TENANCY_ENABLED, same as assertWorkspaceActive
    // (EO-STATE r2-5): the role, not the flag, decides.
    const floor = this.readFloor(context);
    if (floor !== undefined && !roleAtLeast(role, floor)) {
      throw new ForbiddenException(WORKSPACE_ROLE_FLOOR_MESSAGE);
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(String(req?.method ?? '').toUpperCase())) {
      await this.membership.assertWorkspaceWritable(workspaceId);
    }
    // Stash for downstream handlers + the withWorkspace GUC chokepoint, and the
    // caller's role for the provisioning RBAC gates (@WorkspaceRole()).
    req.workspaceId = workspaceId;
    req.workspaceRole = role;
    return true;
  }

  /**
   * The workspace a request addresses (D4 precedence). The first three tiers
   * are explicit addressing and are unchanged. The fourth tier — EO-VIEWER-
   * WRITE-FIX-1 (F-0), found on dogfood (EO-CUT-F412) — is for routes that
   * address NO workspace: POST /assistant/chat (the cockpit's buffered
   * fallback, frontend/components/mail/AgentChat.tsx:205-215, which sends no
   * X-Workspace-Id) used to fall through to the BOOTSTRAP default, 403-ing a
   * customer whose membership is in their own workspace ("Not a member of the
   * requested workspace."). It now resolves the caller's own default ACTIVE
   * membership — the isDefault one else the oldest active, the same choice the
   * cockpit makes (ActiveWorkspaceProvider.tsx: stored id ?? is_default ??
   * first) and resolveAndAuthorize already makes for a no-target request
   * (membership.service.ts:229-231). It fires only when no param, header or
   * claim is present. It changes only the guarded routes that carry NO
   * :workspaceId path param: POST /assistant/chat and the connected-accounts
   * provider routes (stats, analyze, cleanup plan/execute, organize,
   * unsubscribe, undo, restore, archive-download, cleanup activity). Every
   * other guarded route carries the param (mail, calendar, calendar-devices,
   * spaces, workspaces/:workspaceId/* and the rest), so their resolution is
   * unchanged. With tenancy off, a header-less request to such a route now
   * resolves the caller's own default membership before the bootstrap
   * workspace (a non-bootstrap target stays membership-checked, as before).
   * A caller with no active membership at all keeps the bootstrap fallback,
   * which the MEMBER-floored routes refuse before the handler or engine runs.
   *
   * Also returns the ACTIVE membership list this call loaded (EO-GUARD-P3-2):
   * the F-0 tier loads one via ownDefaultWorkspace, and canActivate hands it
   * to resolveWithRole so the resolve does not load the same list again.
   * `memberships` is null when an explicit tier (param/header/claim) or the
   * PAT-bound short-circuit answered first and no list was loaded.
   */
  private async resolveRequestedWorkspace(
    req: { params?: Record<string, unknown>; headers?: Record<string, unknown> },
    user: User & Partial<WithWorkspaceClaim>,
  ): Promise<{ requested: string; memberships: Membership[] | null }> {
    const explicit =
      req?.params?.workspaceId ?? req?.params?.workspace_id ?? req?.headers?.['x-workspace-id'];
    if (typeof explicit === 'string' && explicit.trim()) {
      return { requested: explicit.trim(), memberships: null };
    }
    const claim = user?.__workspaceClaim;
    if (typeof claim === 'string' && claim.trim()) {
      return { requested: claim.trim(), memberships: null };
    }
    const own = await this.membership.ownDefaultWorkspace(user);
    return { requested: own.workspaceId ?? defaultWorkspaceId(), memberships: own.memberships };
  }

  /** The @RequireWorkspaceRole floor declared on the handler (or its class). */
  private readFloor(context: ExecutionContext): WorkspaceRole | undefined {
    // getHandler/getClass are absent on the hand-rolled ExecutionContext fakes
    // the direct-guard specs pass; no metadata means no floor.
    const targets = [
      context.getHandler?.(),
      (context as unknown as { getClass?: () => unknown }).getClass?.(),
    ].filter((t) => typeof t === 'function');
    if (targets.length === 0) return undefined;
    return this.reflector.getAllAndOverride<WorkspaceRole | undefined>(
      WORKSPACE_ROLE_FLOOR_KEY,
      // Nest's signature wants (Function | Type)[]; the filter above is exactly that.
      targets as unknown as (new (...args: never[]) => unknown)[],
    );
  }
}
