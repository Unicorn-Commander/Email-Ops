import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { User, WorkspaceRole } from '@prisma/client';
import { MembershipService } from './membership.service';
import { WorkspaceMembershipGuard } from './workspace-membership.guard';
import {
  RequireWorkspaceRole,
  WORKSPACE_ROLE_FLOOR_MESSAGE,
} from './workspace-role-floor.decorator';

/**
 * EO-ROLE-FLOOR-1 (guard half): @RequireWorkspaceRole(MEMBER) + the
 * WorkspaceMembershipGuard are the whole floor. A caller whose resolved
 * membership role is below the floor gets the FIXED 403 before the handler
 * (so before any row write); at/above the floor the guard behaves exactly as
 * before (stashes req.workspaceId / req.workspaceRole).
 *
 * The floor is decided by the membership's role, NOT by
 * EMAIL_OPS_TENANCY_ENABLED — resolveWithRole is already flag-independent
 * (EO171-R2-3) and the guard never consults the flag. Pure unit: fake
 * MembershipService, hand-rolled ExecutionContext; no DB, no network.
 */

class FixtureController {
  async compose(): Promise<string> {
    return 'handler-ran';
  }
  async composeGuarded(): Promise<string> {
    return 'handler-ran';
  }
  async readThreads(): Promise<string> {
    return 'handler-ran';
  }
}
// The REAL decorator, applied the way Nest would at class load.
RequireWorkspaceRole(WorkspaceRole.MEMBER)(
  FixtureController.prototype,
  'composeGuarded',
  Object.getOwnPropertyDescriptor(FixtureController.prototype, 'composeGuarded')!,
);

function setup(role: WorkspaceRole, handlerName: keyof FixtureController, method = 'POST') {
  const membership = {
    resolveWithRole: jest.fn().mockResolvedValue({ workspaceId: 'ws-1', role }),
    assertWorkspaceWritable: jest.fn().mockResolvedValue(undefined),
    // EO-VIEWER-WRITE-FIX-1 (F-0): unaddressed-request fallback tier; these
    // cases pass no workspace param/header/claim, so the guard DOES consult
    // it. The null workspace keeps the bootstrap fallback for them; the empty
    // list mirrors a caller with no active membership (EO-GUARD-P3-2 hands
    // that list on to resolveWithRole).
    ownDefaultWorkspace: jest.fn().mockResolvedValue({ workspaceId: null, memberships: [] }),
  };
  const req: any = { user: { id: 'u-1' } as User, method, headers: {}, params: {} };
  const context = {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => (FixtureController.prototype as any)[handlerName],
    getClass: () => FixtureController,
  };
  return { guard: new WorkspaceMembershipGuard(membership as never), req, membership, context };
}

describe('EO-ROLE-FLOOR-1 WorkspaceMembershipGuard role floor', () => {
  it('a VIEWER on a MEMBER-floored handler is refused with the fixed 403 before the handler', async () => {
    const { guard, membership, context } = setup(WorkspaceRole.VIEWER, 'composeGuarded');
    await expect(guard.canActivate(context as never)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(context as never)).rejects.toThrow(WORKSPACE_ROLE_FLOOR_MESSAGE);
    // The refusal is role-based, and it fired with the handler never reached
    // (the guard's contract: throw before returning true).
    expect(membership.resolveWithRole).toHaveBeenCalled();
  });

  it.each([WorkspaceRole.MEMBER, WorkspaceRole.MANAGER, WorkspaceRole.ADMIN, WorkspaceRole.OWNER])(
    '%s (at or above the floor) passes and stashes the role',
    async (role) => {
      const { guard, req, context } = setup(role, 'composeGuarded');
      await expect(guard.canActivate(context as never)).resolves.toBe(true);
      expect(req.workspaceRole).toBe(role);
      expect(req.workspaceId).toBe('ws-1');
    },
  );

  it('an undecorated handler (the GET surface stays open to VIEWER) is unaffected', async () => {
    const { guard, context } = setup(WorkspaceRole.VIEWER, 'readThreads', 'GET');
    await expect(guard.canActivate(context as never)).resolves.toBe(true);
  });

  it('an undecorated POST is unaffected too (the floor is opt-in per handler)', async () => {
    const { guard, context } = setup(WorkspaceRole.VIEWER, 'compose', 'POST');
    await expect(guard.canActivate(context as never)).resolves.toBe(true);
  });

  it('no membership means VIEWER (fail closed): the floor refuses the same way', async () => {
    // resolveWithRole already maps a missing/inactive membership to VIEWER, so
    // the measured ACTIVE-VIEWER incident and a membership-less caller are
    // refused identically.
    const { guard, context } = setup(WorkspaceRole.VIEWER, 'composeGuarded', 'DELETE');
    await expect(guard.canActivate(context as never)).rejects.toThrow(WORKSPACE_ROLE_FLOOR_MESSAGE);
  });
});
