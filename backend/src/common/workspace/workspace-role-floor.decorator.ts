import { SetMetadata } from '@nestjs/common';
import { WorkspaceRole } from '@prisma/client';

/**
 * EO-ROLE-FLOOR-1: a reusable role floor for workspace-scoped routes.
 *
 * Same decorator + guard-check pattern as HumanSessionOnly() (common/
 * decorators/human-session-only.decorator.ts): the decorator only stamps
 * handler metadata; WorkspaceMembershipGuard reads it (after it has resolved
 * the caller's role) and refuses BELOW the floor with a fixed 403 BEFORE the
 * handler runs, so a VIEWER never reaches a row write. The floor compares on
 * the SUITE-IDENTITY §7 ladder via roleAtLeast(), exactly like the inline
 * checks in agent-controls.controller.ts:60 and the provisioning gates.
 *
 *   @RequireWorkspaceRole(WorkspaceRole.MEMBER)
 *   @Post('compose')  // VIEWER -> 403; MEMBER and above unchanged
 */
export const WORKSPACE_ROLE_FLOOR_KEY = 'workspaceRoleFloor';

export const RequireWorkspaceRole = (min: WorkspaceRole): MethodDecorator =>
  SetMetadata(WORKSPACE_ROLE_FLOOR_KEY, min);

/** The fixed refusal every role-floor gate answers with (no dynamic content). */
export const WORKSPACE_ROLE_FLOOR_MESSAGE =
  'This action requires an active MEMBER or higher workspace role.';
