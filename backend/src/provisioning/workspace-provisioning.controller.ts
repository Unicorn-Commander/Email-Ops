import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { plainToInstance, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
  validateSync,
} from 'class-validator';
import { OpsCenterServiceJwtGuard, ProvisioningEnabledGuard } from './workspace-provisioning.auth';
import { parseEventAt, parseOptionalEventAt } from './event-at';
import { MemberAddService, MemberAddView } from './member-add.service';
import { roleFromWire } from '../workspaces/workspaces.types';
import { MemberRemovalService } from './member-removal.service';
import {
  PatchProvisionedWorkspaceInput,
  ProvisionWorkspaceInput,
  WORKSPACE_ID_PATTERN,
  WORKSPACE_STATES,
  WorkspaceProvisioningService,
  WorkspaceState,
  WorkspaceStatus,
} from './workspace-provisioning.service';

const WORKSPACE_STATUSES: WorkspaceStatus[] = ['active', 'suspended', 'archived', 'deleting'];

/**
 * The control plane's owner. Validated so the body is accepted, then dropped:
 * owner.email is never stored or logged (membership arrives just in time at
 * sign-in from the entitlements the person's own bearer reads).
 */
class ProvisionOwnerDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  subject?: string;

  @IsOptional()
  @IsString()
  @MaxLength(320)
  email?: string;
}

class ProvisionWorkspaceDto {
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  org_id!: string;

  @IsOptional()
  @IsString()
  @Matches(WORKSPACE_ID_PATTERN)
  workspace_id?: string;

  /** Accepted aliases keep the wire adapter compatible with Ops-Center docs. */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(48)
  workspace_slug?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  workspace_name?: string;

  /** Contract field; a slug this app cannot use falls back to a derived one. */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  slug?: string;

  /** Contract field; trimmed to this app's 120 characters. */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  display_name?: string;

  @IsOptional()
  @IsIn(WORKSPACE_STATUSES)
  status?: WorkspaceStatus;

  // Contract fields accepted and not stored: this app has no plan, entitlement
  // or timezone column on the workspace mirror; entitlements are read per person.
  @IsOptional()
  @IsString()
  @MaxLength(64)
  plan_tier?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(128, { each: true })
  entitlements?: string[];

  @IsOptional()
  @ValidateNested()
  @Type(() => ProvisionOwnerDto)
  owner?: ProvisionOwnerDto;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  timezone?: string;
}

class ProvisionWorkspaceQuery {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  org_id?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  org_uuid?: string;
}

class PatchProvisionWorkspaceDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  org_id?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  org_uuid?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  workspace_id?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(48)
  workspace_slug?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  workspace_name?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(48)
  slug?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  display_name?: string;

  @IsOptional()
  @IsIn(WORKSPACE_STATUSES)
  status?: WorkspaceStatus;

  /** The contract's field name; same handler as `status`. */
  @IsOptional()
  @IsIn(WORKSPACE_STATES)
  state?: WorkspaceState;
}

/** PATCH /provisioning/workspaces/:workspaceId — the contract body. */
class SetWorkspaceStateDto {
  @IsIn(WORKSPACE_STATES)
  state!: WorkspaceState;
}

/**
 * The create body is read raw (an `Object` metatype, which the global
 * ValidationPipe passes through untouched) and validated here: the known
 * fields are checked exactly as before, and fields this app does not know are
 * dropped instead of refused, so a field the control plane adds later (for
 * example `template_set_version`) never turns a provisioning call into a 400.
 */
function parseProvisionBody(raw: unknown): ProvisionWorkspaceDto {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequestException('The request body must be a JSON object.');
  }
  const dto = plainToInstance(ProvisionWorkspaceDto, raw);
  const errors = validateSync(dto, { whitelist: true, forbidNonWhitelisted: false });
  if (errors.length > 0) {
    const flatten = (list: typeof errors): string[] =>
      list.flatMap((error) => [
        ...Object.values(error.constraints ?? {}),
        ...flatten(error.children ?? []),
      ]);
    throw new BadRequestException(flatten(errors));
  }
  return dto;
}

@ApiTags('provisioning')
@ApiBearerAuth()
@Controller('provisioning/workspaces')
@UseGuards(ProvisioningEnabledGuard, OpsCenterServiceJwtGuard)
export class WorkspaceProvisioningController {
  constructor(
    private readonly provisioning: WorkspaceProvisioningService,
    private readonly removal: MemberRemovalService,
    private readonly memberAdd: MemberAddService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Provision or retrieve the Email-Ops workspace for an Ops-Center org.' })
  @ApiResponse({ status: 201, description: 'The idempotent workspace mirror.' })
  @ApiResponse({ status: 401, description: 'Invalid, expired, or wrongly-audienced service JWT.' })
  async create(@Body() raw: Record<string, unknown>) {
    const body = parseProvisionBody(raw);
    const input: ProvisionWorkspaceInput = {
      orgId: body.org_id,
      workspaceId: body.workspace_id,
      slug: body.slug ?? body.workspace_slug,
      displayName: body.display_name ?? body.workspace_name,
      status: body.status,
    };
    return this.provisioning.createOrGet(input);
  }

  @Get()
  @ApiOperation({ summary: 'Read the provisioned Email-Ops workspace for an org_id.' })
  @ApiResponse({ status: 200, description: 'The requested workspace.' })
  @ApiResponse({ status: 401, description: 'Invalid, expired, or wrongly-audienced service JWT.' })
  @ApiResponse({ status: 404, description: 'No org_id, or no workspace for it.' })
  async get(@Query() query: ProvisionWorkspaceQuery) {
    const orgId = query.org_id ?? query.org_uuid;
    // No caller documents a list of every workspace; one org's token reads one org.
    if (!orgId)
      throw new NotFoundException('No provisioned workspace exists for this organization.');
    return this.provisioning.get(orgId);
  }

  @Get(':workspaceId')
  @ApiOperation({ summary: 'Read a provisioned workspace by its id.' })
  @ApiResponse({ status: 200, description: '{workspace_id, status}.' })
  @ApiResponse({ status: 404, description: 'Unknown workspace.' })
  async getById(@Param('workspaceId') workspaceId: string) {
    return this.provisioning.getById(workspaceId);
  }

  @Patch()
  @ApiOperation({ summary: 'Patch the Ops-Center workspace mirror.' })
  @ApiResponse({ status: 200, description: 'The updated workspace mirror.' })
  @ApiResponse({ status: 401, description: 'Invalid, expired, or wrongly-audienced service JWT.' })
  @ApiResponse({
    status: 403,
    description: 'Workspace metadata writes are disabled while inactive.',
  })
  async patch(@Body() body: PatchProvisionWorkspaceDto) {
    const input: PatchProvisionedWorkspaceInput = {
      orgId: body.org_id ?? body.org_uuid ?? body.workspace_id ?? '',
      slug: body.slug ?? body.workspace_slug,
      displayName: body.display_name ?? body.workspace_name,
      status: body.state ?? body.status,
    };
    return this.provisioning.patch(input);
  }

  @Patch(':workspaceId')
  @ApiOperation({ summary: 'Set the lifecycle state of a provisioned workspace.' })
  @ApiResponse({ status: 200, description: 'The workspace with its current state.' })
  @ApiResponse({ status: 404, description: 'Unknown workspace.' })
  async setState(@Param('workspaceId') workspaceId: string, @Body() body: SetWorkspaceStateDto) {
    const view = await this.provisioning.setStateById(workspaceId, body.state);
    return { ...view, state: view.status };
  }

  @Post(':workspaceId/members')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Add a person to a workspace (idempotent). Never undoes a removal made in the app.',
  })
  @ApiResponse({ status: 200, description: '{workspace_id, subject, role, status}.' })
  @ApiResponse({
    status: 400,
    description:
      'subject, role or eventAt missing or malformed, or eventAt more than 5 seconds ahead.',
  })
  @ApiResponse({ status: 404, description: 'Unknown workspace.' })
  @ApiResponse({
    status: 409,
    description:
      'code workspace_removed: the person was removed here and stays removed. ' +
      'code stale_membership_event: the removal is at or after eventAt. Nothing was written.',
  })
  async addMember(
    @Param('workspaceId') workspaceId: string,
    @Body() body?: Record<string, unknown>,
  ): Promise<MemberAddView> {
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const subject = typeof fields.subject === 'string' ? fields.subject.trim() : '';
    if (!subject || subject.length > 255) {
      throw new BadRequestException('subject is required (1 to 255 characters).');
    }
    const roleWire = typeof fields.role === 'string' ? fields.role.trim().toLowerCase() : '';
    if (!['viewer', 'member', 'manager', 'admin', 'owner'].includes(roleWire)) {
      throw new BadRequestException('role must be one of viewer, member, manager, admin, owner.');
    }
    const eventAt = parseEventAt(fields.eventAt);
    const workspace = await this.provisioning.findMappedById(workspaceId);
    return this.memberAdd.add(
      workspace.id,
      subject,
      roleFromWire(roleWire as Parameters<typeof roleFromWire>[0]),
      eventAt,
    );
  }

  @Delete(':workspaceId/members/:subject')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Remove a person and revoke the credentials bound to this workspace.',
  })
  @ApiResponse({
    status: 204,
    description:
      'Removed, or was not a member. The person stays REVOKED here; a repeat moves that moment forward.',
  })
  @ApiResponse({ status: 400, description: 'eventAt is malformed or more than 5 seconds ahead.' })
  @ApiResponse({ status: 404, description: 'Unknown workspace.' })
  @ApiResponse({
    status: 409,
    description: 'The subject is the last active owner: code LAST_ADMIN, and nothing was removed.',
  })
  @ApiResponse({ status: 502, description: 'Davis could not confirm a device-key revoke.' })
  async removeMember(
    @Param('workspaceId') workspaceId: string,
    @Param('subject') subject: string,
    // Read raw, like the create body: optional, and unknown fields are dropped.
    @Body() body?: Record<string, unknown>,
  ): Promise<void> {
    // EOREM-3: an optional `eventAt` (when the control plane decided). The
    // row is stamped with the LATER of it and the database clock.
    const eventAt = parseOptionalEventAt(body);
    const workspace = await this.provisioning.findMappedById(workspaceId);
    const key = subject?.trim();
    if (!key || key.length > 255) return;
    // C11: removing the last active owner is a 409 whose body carries code
    // LAST_ADMIN; a workspace is never orphaned.
    await this.removal.remove(workspace.id, key, {
      eventAt,
      lastOwnerConflict409: true,
      controlPlane: true,
    });
  }
}
