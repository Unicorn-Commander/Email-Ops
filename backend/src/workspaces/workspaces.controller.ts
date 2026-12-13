/**
 * The multi-org tenancy REST surface (the org switcher + members/invite panel).
 *
 *   POST   workspaces                                  (CreateOrgDto)  — create org
 *   GET    workspaces                                                  — my orgs (alias of /auth/me/workspaces)
 *   PATCH  workspaces/:workspaceId                     (RenameOrgDto)  — rename org        [ADMIN+]
 *   GET    workspaces/:workspaceId/members                            — roster            [member]
 *   PATCH  workspaces/:workspaceId/members/:userKey    (UpdateMemberDto) — role/status    [ADMIN+]
 *          status `revoked` is the removal; `active` on a removed member is the re-add (409 if stale)
 *   GET    workspaces/:workspaceId/members/:userKey/grants              : mailbox/agent grants [ADMIN+]
 *   PUT    workspaces/:workspaceId/members/:userKey/grants (GrantsDto)  : replace grants   [ADMIN+]
 *   DELETE workspaces/:workspaceId/members/:userKey                   — remove / leave    [ADMIN+ | self]
 *   GET    workspaces/:workspaceId/invites                            — pending invites   [ADMIN+]
 *   POST   workspaces/:workspaceId/invites             (InviteDto)     — invite by email  [ADMIN+]
 *   POST   workspaces/:workspaceId/invites/:id/reissue                — rotate link      [ADMIN+]
 *   DELETE workspaces/:workspaceId/invites/:id                        — revoke            [ADMIN+]
 *
 * The class is JWT-guarded; create + list need only that (no workspace context).
 * The :workspaceId methods add the WorkspaceMembershipGuard. RBAC itself is
 * enforced in WorkspacesService against the caller's ACTUAL membership role, so
 * it holds regardless of the EMAIL_OPS_TENANCY_ENABLED flag.
 */

import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiResponse } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  Matches,
  MinLength,
} from 'class-validator';
import { User } from '@prisma/client';
import { InvitationSessionGuard } from '../auth/guards/invitation-session.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ResolvedWorkspace } from '../common/workspace/resolved-workspace.decorator';
import { MembershipService } from '../common/workspace/membership.service';
import { listMyWorkspaces } from '../common/workspace/list-my-workspaces';
import { CALENDAR_BACKEND_VALUES, CalendarBackend, WorkspacesService } from './workspaces.service';
import {
  MembershipStatusWire,
  MailboxScopeWire,
  UpdateMemberInput,
  WorkspaceRoleWire,
  mailboxScopeFromWire,
  roleFromWire,
  statusFromWire,
} from './workspaces.types';
import { HumanSessionOnly } from '../common/decorators/human-session-only.decorator';

const ROLE_VALUES: WorkspaceRoleWire[] = ['viewer', 'member', 'manager', 'admin', 'owner'];
const STATUS_VALUES: MembershipStatusWire[] = ['active', 'suspended', 'revoked'];
const MAILBOX_SCOPE_VALUES: MailboxScopeWire[] = ['all', 'owned'];

/** Body for PUT workspaces/:id/members/:userKey/grants (EO-VIS-1, REPLACE semantics). */
class GrantsDto {
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  mailbox_ids!: string[];

  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  agent_ids!: string[];
}

/** Body for POST workspaces (create org). */
class CreateOrgDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  display_name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(48)
  @Matches(/^[a-z0-9-]+$/, {
    message: 'slug may contain only lowercase letters, digits, and hyphens.',
  })
  slug?: string;
}

/** Body for PATCH workspaces/:id (rename). */
class RenameOrgDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  display_name!: string;
}

/** Body for PATCH workspaces/:id/settings. */
class UpdateWorkspaceSettingsDto {
  @IsIn(CALENDAR_BACKEND_VALUES)
  calendar_backend!: CalendarBackend;
}

/** Body for PATCH a member (role and/or status). */
class UpdateMemberDto {
  @IsOptional()
  @IsIn(ROLE_VALUES)
  role?: WorkspaceRoleWire;

  @IsOptional()
  @IsIn(STATUS_VALUES)
  status?: MembershipStatusWire;

  @IsOptional()
  @IsIn(MAILBOX_SCOPE_VALUES)
  mailbox_scope?: MailboxScopeWire;
}

/** Body for inviting an email into the org. */
class InviteDto {
  @IsEmail()
  @MaxLength(200)
  email!: string;

  @IsOptional()
  @IsIn(ROLE_VALUES)
  role?: WorkspaceRoleWire;
}

@ApiTags('workspaces')
@ApiBearerAuth()
@Controller('workspaces')
@UseGuards(JwtAuthGuard)
export class WorkspacesController {
  constructor(
    private readonly workspaces: WorkspacesService,
    private readonly membership: MembershipService,
  ) {}

  @HumanSessionOnly()
  @Post()
  @ApiOperation({ summary: 'Create a new organization (the caller becomes its owner).' })
  @ApiResponse({ status: 201, description: 'The created organization.' })
  async create(@CurrentUser() user: User, @Body() body: CreateOrgDto) {
    return this.workspaces.createOrg(user, { displayName: body.display_name, slug: body.slug });
  }

  @Get()
  @ApiOperation({ summary: 'List the organizations the caller belongs to.' })
  @ApiResponse({ status: 200, description: 'The caller’s organizations.' })
  async list(@CurrentUser() user: User) {
    return { workspaces: await listMyWorkspaces(this.membership, user) };
  }

  @HumanSessionOnly()
  @Patch(':workspaceId')
  @UseGuards(WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'Rename an organization.' })
  @ApiResponse({ status: 200, description: 'The updated organization.' })
  @ApiResponse({ status: 403, description: 'Requires the admin role or higher.' })
  async rename(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body() body: RenameOrgDto,
  ) {
    return this.workspaces.renameOrg(workspaceId, user, body.display_name);
  }

  @Get(':workspaceId/settings')
  @UseGuards(WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'Read workspace settings.' })
  @ApiResponse({ status: 200, description: 'The workspace settings.' })
  @ApiResponse({ status: 403, description: 'Not a member of this organization.' })
  async settings(@ResolvedWorkspace() workspaceId: string, @CurrentUser() user: User) {
    return this.workspaces.getWorkspaceSettings(workspaceId, user);
  }

  @HumanSessionOnly()
  @Patch(':workspaceId/settings')
  @UseGuards(WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'Update workspace settings.' })
  @ApiResponse({ status: 200, description: 'The updated workspace settings.' })
  @ApiResponse({ status: 400, description: 'The setting is invalid.' })
  @ApiResponse({
    status: 403,
    description: 'Operator switch disabled or caller is not the workspace owner.',
  })
  async updateSettings(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body() body: UpdateWorkspaceSettingsDto,
  ) {
    return this.workspaces.updateWorkspaceSettings(workspaceId, user, {
      calendarBackend: body.calendar_backend,
    });
  }

  @Get(':workspaceId/members')
  @UseGuards(WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'List the organization’s members.' })
  @ApiResponse({ status: 200, description: 'The members + count.' })
  @ApiResponse({ status: 403, description: 'Not a member of this organization.' })
  async members(@ResolvedWorkspace() workspaceId: string, @CurrentUser() user: User) {
    const members = await this.workspaces.listMembers(workspaceId, user);
    return { members, count: members.length };
  }

  @HumanSessionOnly()
  @Patch(':workspaceId/members/:userKey')
  @UseGuards(WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'Change a member’s role or status.' })
  @ApiResponse({ status: 200, description: 'The updated member.' })
  @ApiResponse({ status: 400, description: 'Would leave the org without an active owner.' })
  @ApiResponse({ status: 403, description: 'Insufficient role for this change.' })
  @ApiResponse({ status: 404, description: 'No such member in this organization.' })
  @ApiResponse({
    status: 409,
    description:
      'The member changed meanwhile (code membership_status_changed), or a re-add is not later ' +
      'than the removal on record (code stale_membership_event).',
  })
  async updateMember(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('userKey') userKey: string,
    @Body() body: UpdateMemberDto,
  ) {
    const patch: UpdateMemberInput = {};
    if (body.role !== undefined) patch.role = roleFromWire(body.role);
    if (body.status !== undefined) patch.status = statusFromWire(body.status);
    if (body.mailbox_scope !== undefined)
      patch.mailboxScope = mailboxScopeFromWire(body.mailbox_scope);
    const updated = await this.workspaces.updateMember(workspaceId, user, userKey, patch);
    if (!updated) throw new NotFoundException('No such member in this organization.');
    return updated;
  }

  // Grants change who reads what: a signed-in session only, never a PAT.
  @HumanSessionOnly()
  @Get(':workspaceId/members/:userKey/grants')
  @UseGuards(WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'A member’s mailbox and agent grants (EO-VIS-1).' })
  @ApiResponse({ status: 200, description: 'The grants + the grantable mailboxes and agents.' })
  @ApiResponse({ status: 403, description: 'Requires the admin role.' })
  @ApiResponse({ status: 404, description: 'No such member in this organization.' })
  async memberGrants(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('userKey') userKey: string,
  ) {
    const view = await this.workspaces.getMemberGrants(workspaceId, user, userKey);
    if (!view) throw new NotFoundException('No such member in this organization.');
    return view;
  }

  // Grants change who reads what: a signed-in session only, never a PAT.
  @HumanSessionOnly()
  @Put(':workspaceId/members/:userKey/grants')
  @UseGuards(WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'Replace a member’s mailbox and agent grants (EO-VIS-1).' })
  @ApiResponse({ status: 200, description: 'The member’s grants after the change.' })
  @ApiResponse({ status: 400, description: 'A HUMAN mailbox or an id outside this organization.' })
  @ApiResponse({ status: 403, description: 'Requires the admin role.' })
  @ApiResponse({ status: 404, description: 'No such member in this organization.' })
  async setMemberGrants(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('userKey') userKey: string,
    @Body() body: GrantsDto,
  ) {
    const view = await this.workspaces.setMemberGrants(workspaceId, user, userKey, {
      mailboxIds: body.mailbox_ids,
      agentIds: body.agent_ids,
    });
    if (!view) throw new NotFoundException('No such member in this organization.');
    return view;
  }

  @Get(':workspaceId/members/:userKey/removal')
  @UseGuards(WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'What removing this member would revoke (counts only).' })
  @ApiResponse({
    status: 200,
    description: '{ member, calendar_device_keys, approval_sessions, personal_access_tokens }.',
  })
  @ApiResponse({ status: 403, description: 'Requires the owner role.' })
  @ApiResponse({ status: 404, description: 'No such member in this organization.' })
  async removalPlan(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('userKey') userKey: string,
  ) {
    const plan = await this.workspaces.removalPlan(workspaceId, user, userKey);
    if (!plan) throw new NotFoundException('No such member in this organization.');
    return plan;
  }

  @HumanSessionOnly()
  @Delete(':workspaceId/members/:userKey')
  @UseGuards(WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'Remove a member (or leave the organization).' })
  @ApiResponse({ status: 200, description: 'Removed.' })
  @ApiResponse({ status: 400, description: 'Would remove the last active owner.' })
  @ApiResponse({ status: 403, description: 'Insufficient role.' })
  @ApiResponse({ status: 404, description: 'No such member in this organization.' })
  async removeMember(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('userKey') userKey: string,
  ) {
    const removed = await this.workspaces.removeMember(workspaceId, user, userKey);
    if (!removed) throw new NotFoundException('No such member in this organization.');
    return { removed: true };
  }

  @Get(':workspaceId/invites')
  @UseGuards(InvitationSessionGuard, WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'List the organization’s pending invitations.' })
  @ApiResponse({ status: 200, description: 'The pending invitations + count.' })
  @ApiResponse({ status: 403, description: 'Requires the admin role or higher.' })
  async invites(@ResolvedWorkspace() workspaceId: string, @CurrentUser() user: User) {
    const invites = await this.workspaces.listInvites(workspaceId, user);
    return { invites, count: invites.length };
  }

  @Post(':workspaceId/invites')
  @UseGuards(InvitationSessionGuard, WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'Invite an email address into the organization.' })
  @ApiResponse({ status: 201, description: 'The created invitation.' })
  @ApiResponse({ status: 400, description: 'Already a member, or invalid email.' })
  @ApiResponse({ status: 403, description: 'Requires the admin role or higher.' })
  async invite(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body() body: InviteDto,
  ) {
    return this.workspaces.invite(workspaceId, user, {
      email: body.email,
      role: body.role ? roleFromWire(body.role) : undefined,
    });
  }

  @Post(':workspaceId/invites/:inviteId/reissue')
  @UseGuards(InvitationSessionGuard, WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'Re-issue a pending invitation link.' })
  @ApiResponse({
    status: 201,
    description: 'The rotated invitation; the raw token is returned once.',
  })
  @ApiResponse({ status: 403, description: 'Requires the admin role or higher.' })
  @ApiResponse({ status: 404, description: 'No pending invitation in this organization.' })
  async reissueInvite(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('inviteId') inviteId: string,
  ) {
    const invite = await this.workspaces.reissueInvite(workspaceId, user, inviteId);
    if (!invite) throw new NotFoundException('No pending invitation in this organization.');
    return invite;
  }

  @Delete(':workspaceId/invites/:id')
  @UseGuards(InvitationSessionGuard, WorkspaceMembershipGuard)
  @ApiOperation({ summary: 'Revoke a pending invitation.' })
  @ApiResponse({ status: 200, description: 'Revoked.' })
  @ApiResponse({ status: 403, description: 'Requires the admin role or higher.' })
  @ApiResponse({ status: 404, description: 'No such invitation in this organization.' })
  @ApiResponse({
    status: 409,
    description: 'The invitation is no longer pending (e.g. it was accepted).',
  })
  async revokeInvite(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
  ) {
    const revoked = await this.workspaces.revokeInvite(workspaceId, user, id);
    if (!revoked) throw new NotFoundException('No such invitation in this organization.');
    return { revoked: true };
  }
}
