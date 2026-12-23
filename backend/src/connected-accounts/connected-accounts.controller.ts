import {
  BadRequestException,
  Controller,
  Body,
  ForbiddenException,
  Get,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
} from 'class-validator';
import { User, WorkspaceRole } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { MembershipService } from '../common/workspace/membership.service';
import { RequireWorkspaceRole } from '../common/workspace/workspace-role-floor.decorator';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { ConnectedAccountsService } from './connected-accounts.service';
import {
  CleanupExecutionResult,
  CleanupMode,
  CleanupPlanResult,
  ConnectedProvider,
} from './connected-accounts.types';
import { checkCleanerEntitlement } from './entitlement';
import { resolveEffectiveEntitlements } from './entitlement-resolver';
import { HumanSessionOnly } from '../common/decorators/human-session-only.decorator';

class CleanupPlanBodyDto {
  @IsOptional()
  @IsObject()
  criteria?: Record<string, unknown>;
}

class CleanupExecuteBodyDto {
  @IsIn(['trash', 'delete', 'archive_purge'])
  mode!: CleanupMode;

  @IsObject()
  plan!: CleanupPlanResult;

  /**
   * When true, execute immediately instead of staging for approval. Permanent
   * delete also requires confirm_token === 'ARCHIVE'. Default is stage (MCP/chat parity).
   */
  @IsOptional()
  @IsBoolean()
  confirm?: boolean;

  /** Typed confirmation for permanent delete — must be exactly "ARCHIVE". */
  @IsOptional()
  @IsString()
  confirm_token?: string;
}

class CleanupOrganizeBodyDto {
  @IsOptional()
  @IsString()
  label?: string;

  @IsOptional()
  @IsBoolean()
  archive?: boolean;

  @IsOptional()
  @IsObject()
  criteria?: Record<string, unknown>;

  /** Explicit message ids selected in the UI. Empty = no-op. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  messageIds?: string[];
}

export class CleanupUnsubscribeBodyDto {
  /** EO-COST-2d: a sender group over 50 = 400 (the engine unsubscribe call scales with it). */
  @IsArray()
  @ArrayMaxSize(50)
  senderGroup!: string[];
}

class CleanupUndoBodyDto {
  @IsString()
  batchId!: string;
}

@ApiTags('connected-accounts')
@ApiBearerAuth()
@Controller('connected-accounts')
@UseGuards(JwtAuthGuard)
export class ConnectedAccountsController {
  constructor(
    private readonly membership: MembershipService,
    private readonly connectedAccounts: ConnectedAccountsService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'List provider accounts linked through the Keycloak identity broker.',
  })
  @ApiResponse({ status: 200, description: 'Linked-account status by provider.' })
  async list(@CurrentUser() user: User) {
    await this.resolveWorkspace(user);
    return this.connectedAccounts.listConnectedAccounts(user);
  }

  @HumanSessionOnly()
  @Get(':provider/link-url')
  @ApiOperation({
    summary: 'Mint an in-app Keycloak account-link URL to connect this provider to the caller.',
  })
  @ApiResponse({ status: 200, description: 'A one-time Keycloak account-linking URL.' })
  async linkUrl(
    @CurrentUser() user: User,
    @Param('provider') providerParam: string,
    @Res({ passthrough: true }) res?: any,
  ) {
    const provider = this.provider(providerParam);
    await this.resolveWorkspace(user);
    return this.connectedAccounts.getProviderLinkUrl(user, provider, res);
  }

  @HumanSessionOnly()
  @Post(':provider/disconnect')
  @ApiOperation({
    summary:
      "Unlink this provider for the signed-in user and mark that user's mailbox record inactive.",
  })
  @ApiResponse({ status: 200, description: 'Broker link removed. No token values.' })
  @ApiResponse({
    status: 403,
    description: 'A personal access token cannot disconnect a mailbox.',
  })
  @ApiResponse({ status: 503, description: 'Broker unavailable. Nothing was changed.' })
  async disconnect(@CurrentUser() user: User, @Param('provider') providerParam: string) {
    this.assertHuman(user);
    const provider = this.provider(providerParam);
    await this.resolveWorkspace(user);
    return this.connectedAccounts.disconnectProvider(user, provider);
  }

  @Get(':provider/stats')
  @UseGuards(WorkspaceMembershipGuard)
  @ApiOperation({
    summary: 'Read aggregate inbox stats for a linked provider account.',
  })
  @ApiResponse({ status: 200, description: 'Stats, or a degrade-clean unavailable result.' })
  @ApiResponse({ status: 403, description: 'Caller lacks the email-ops cleaner SKU.' })
  async stats(
    @CurrentUser() user: User,
    @Param('provider') providerParam: string,
    @Req() req: Request & { workspaceId?: string },
  ) {
    const provider = this.provider(providerParam);
    // EO238 round W3: a read, so the membership guard alone (VIEWER is fine);
    // the guarded workspace honours X-Workspace-Id for the SKU check.
    const workspaceId = await this.resolveWorkspace(user, req);
    await this.requireCleanerEntitlement(user, workspaceId);
    return this.connectedAccounts.getInboxStats(user, provider);
  }

  @Post(':provider/analyze')
  @UseGuards(WorkspaceMembershipGuard)
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @ApiOperation({
    summary: 'Run a read-only inbox analysis for a linked provider account.',
  })
  @ApiResponse({ status: 200, description: 'Analysis, or a degrade-clean unavailable result.' })
  @ApiResponse({ status: 403, description: 'Caller lacks the email-ops cleaner SKU.' })
  @ApiResponse({ status: 403, description: 'Viewer or no membership: no analysis run.' })
  async analyze(
    @CurrentUser() user: User,
    @Param('provider') providerParam: string,
    @Req() req: Request & { workspaceId?: string },
  ) {
    const provider = this.provider(providerParam);
    const workspaceId = await this.resolveWorkspace(user, req);
    await this.requireCleanerEntitlement(user, workspaceId);
    return this.connectedAccounts.analyzeInbox(user, provider);
  }

  @Post(':provider/cleanup/plan')
  @UseGuards(WorkspaceMembershipGuard)
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @ApiOperation({
    summary: 'Build a dry-run cleanup plan with protected and safe rows separated.',
  })
  @ApiResponse({ status: 200, description: 'The cleanup plan.' })
  @ApiResponse({ status: 403, description: 'Caller lacks the email-ops cleaner SKU.' })
  @ApiResponse({ status: 403, description: 'Viewer or no membership: no plan compute.' })
  async plan(
    @CurrentUser() user: User,
    @Param('provider') providerParam: string,
    @Body() body: CleanupPlanBodyDto,
    @Req() req: Request & { workspaceId?: string },
  ) {
    const provider = this.provider(providerParam);
    // EO238 round W3: plan runs engine compute, so it takes the same MEMBER
    // floor as analyze, in the guarded workspace (X-Workspace-Id honoured).
    const workspaceId = await this.resolveWorkspace(user, req);
    await this.requireCleanerEntitlement(user, workspaceId);
    // EO-VIEWER-WRITE-FIX-1 send-back r2 (P2): pin the plan to the resolved
    // workspace so the service never re-resolves to the caller's default.
    return this.connectedAccounts.planCleanup(user, provider, body.criteria ?? {}, workspaceId);
  }

  @Post(':provider/cleanup/execute')
  @UseGuards(WorkspaceMembershipGuard)
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @ApiOperation({
    summary:
      'Stage (default) or execute a cleanup plan as trash or delete. Immediate execution requires confirm=true; permanent delete also requires confirm_token=ARCHIVE. Verified archive-before-purge is preserved on the execute path.',
  })
  @ApiResponse({ status: 200, description: 'The cleanup execution (or staged) result.' })
  @ApiResponse({ status: 403, description: 'Caller lacks the email-ops cleaner SKU.' })
  @ApiResponse({
    status: 403,
    description: 'Viewer or no membership: the engine write is never staged.',
  })
  async execute(
    @CurrentUser() user: User,
    @Param('provider') providerParam: string,
    @Body() body: CleanupExecuteBodyDto,
    @Req() req: Request & { workspaceId?: string },
  ): Promise<CleanupExecutionResult> {
    const provider = this.provider(providerParam);
    const workspaceId = await this.resolveWorkspace(user, req);
    await this.requireCleanerEntitlement(user, workspaceId);
    // EO-VIEWER-WRITE-FIX-1 send-back r2 (P2): the batch is written in the
    // GUARDED workspace (the one the MEMBER floor passed in), never in the
    // caller's default resolved by the service.
    return this.connectedAccounts.executeCleanup(
      user,
      provider,
      body.plan,
      body.mode,
      {
        confirm: body.confirm === true,
        confirmToken: body.confirm_token ?? null,
      },
      workspaceId,
    );
  }

  @Post(':provider/organize')
  @UseGuards(WorkspaceMembershipGuard)
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @ApiOperation({
    summary: 'Organize messages by label/archive semantics (degrade-clean audit batch).',
  })
  @ApiResponse({ status: 403, description: 'Viewer or no membership: no label/archive write.' })
  async organize(
    @CurrentUser() user: User,
    @Param('provider') providerParam: string,
    @Body() body: CleanupOrganizeBodyDto,
    @Req() req: Request & { workspaceId?: string },
  ) {
    const provider = this.provider(providerParam);
    const workspaceId = await this.resolveWorkspace(user, req);
    await this.requireCleanerEntitlement(user, workspaceId);
    const criteria = {
      ...(body.criteria ?? {
        label: body.label ?? '',
        archive: body.archive ?? true,
      }),
      // Surface-level messageIds wins when present so the UI selection is honoured.
      ...(Array.isArray(body.messageIds) ? { messageIds: body.messageIds } : {}),
    };
    // EO-VIEWER-WRITE-FIX-1 send-back r2 (P2): organize batch lands in the
    // guarded workspace, not the caller's default.
    return this.connectedAccounts.organize(user, provider, criteria, workspaceId);
  }

  @Post(':provider/unsubscribe')
  @UseGuards(WorkspaceMembershipGuard)
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @ApiOperation({
    summary: 'Unsubscribe from a sender group (audit batch; degrade-clean if no engine write).',
  })
  @ApiResponse({ status: 403, description: 'Viewer or no membership: no unsubscribe staged.' })
  async unsubscribe(
    @CurrentUser() user: User,
    @Param('provider') providerParam: string,
    @Body() body: CleanupUnsubscribeBodyDto,
    @Req() req: Request & { workspaceId?: string },
  ) {
    const provider = this.provider(providerParam);
    const workspaceId = await this.resolveWorkspace(user, req);
    await this.requireCleanerEntitlement(user, workspaceId);
    // EO238 round W1: an unsubscribe is outward-facing (mail or a third-party
    // POST on approve), so it takes the same MEMBER floor and workspace pin as
    // execute: the batch is staged in the guarded workspace.
    return this.connectedAccounts.unsubscribe(user, provider, body.senderGroup, workspaceId);
  }

  @Post(':provider/undo')
  @UseGuards(WorkspaceMembershipGuard)
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @ApiOperation({
    summary: 'Undo a cleanup batch (audit state update; best-effort revert semantics).',
  })
  @ApiResponse({ status: 403, description: 'Viewer or no membership: no batch undo.' })
  async undo(
    @CurrentUser() user: User,
    @Param('provider') providerParam: string,
    @Body() body: CleanupUndoBodyDto,
    @Req() req: Request & { workspaceId?: string },
  ) {
    const provider = this.provider(providerParam);
    const workspaceId = await this.resolveWorkspace(user, req);
    await this.requireCleanerEntitlement(user, workspaceId);
    // EO-VIEWER-WRITE-FIX-1 send-back r3 (P2): undo the batch in the guarded
    // workspace — a batch staged in A is not reachable (404) from B.
    return this.connectedAccounts.undoBatch(user, provider, body.batchId, workspaceId);
  }

  @Post(':provider/cleanup/:batchId/restore')
  @UseGuards(WorkspaceMembershipGuard)
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @ApiOperation({
    summary: 'Restore a cleanup batch from a live cloud archive.',
  })
  @ApiResponse({ status: 403, description: 'Viewer or no membership: no batch restore.' })
  async restore(
    @CurrentUser() user: User,
    @Param('provider') providerParam: string,
    @Param('batchId') batchId: string,
    @Req() req: Request & { workspaceId?: string },
  ) {
    const provider = this.provider(providerParam);
    const workspaceId = await this.resolveWorkspace(user, req);
    await this.requireCleanerEntitlement(user, workspaceId);
    // EO-VIEWER-WRITE-FIX-1 send-back r3 (P2): same guard + workspace pin as
    // undo — the restore runs in the workspace the floor passed in.
    return this.connectedAccounts.undoBatch(user, provider, batchId, workspaceId);
  }

  @Get(':provider/cleanup/:batchId/archive-download')
  @UseGuards(WorkspaceMembershipGuard)
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @ApiOperation({
    summary: 'Create a short-lived presigned archive download URL.',
  })
  @ApiResponse({ status: 403, description: 'Viewer or no membership: no presigned URL.' })
  async archiveDownload(
    @CurrentUser() user: User,
    @Param('provider') providerParam: string,
    @Param('batchId') batchId: string,
    @Req() req: Request & { workspaceId?: string },
  ) {
    const provider = this.provider(providerParam);
    const workspaceId = await this.resolveWorkspace(user, req);
    await this.requireCleanerEntitlement(user, workspaceId);
    // EO-VIEWER-WRITE-FIX-1 send-back r2 (P2): the presigned URL is minted
    // against the batch in the guarded workspace (a foreign batch id 404s).
    return this.connectedAccounts.getArchiveDownloadUrl(user, provider, batchId, workspaceId);
  }

  @Get(':provider/cleanup/activity')
  @UseGuards(WorkspaceMembershipGuard)
  @ApiOperation({
    summary: 'List recent cleanup activity batches for the provider.',
  })
  async activity(
    @CurrentUser() user: User,
    @Param('provider') providerParam: string,
    @Req() req: Request & { workspaceId?: string },
  ) {
    const provider = this.provider(providerParam);
    // Reads: the membership guard is enough (any member, VIEWER included, sees
    // only the batches they requested; the service applies the requester
    // fence); the workspace pin makes the X-Workspace-Id header decide which
    // workspace is listed.
    const workspaceId = await this.resolveWorkspace(user, req);
    await this.requireCleanerEntitlement(user, workspaceId);
    return { items: await this.connectedAccounts.listCleanupActivity(user, provider, workspaceId) };
  }

  private resolveWorkspace(user: User, req?: { workspaceId?: unknown }): Promise<string> {
    // EO-VIEWER-WRITE-FIX-1 (F-1/F-3): when the WorkspaceMembershipGuard
    // resolved the workspace (stashed on req.workspaceId), the handler must
    // run in the SAME workspace the role floor was checked in — otherwise a
    // request naming a second membership would floor-check workspace A and
    // write in workspace B. Routes without the guard keep the old behavior.
    const stashed = req?.workspaceId;
    const explicit = typeof stashed === 'string' && stashed.trim() ? stashed : null;
    return this.membership.resolveAndAuthorize(user, explicit);
  }

  private async requireCleanerEntitlement(user: User, workspaceId: string): Promise<void> {
    const effective = await resolveEffectiveEntitlements(user as WithWorkspaceClaim, workspaceId);
    const gate = checkCleanerEntitlement(effective.entitlements, workspaceId);
    if (!gate.allowed) {
      throw new ForbiddenException(gate.reason);
    }
  }

  private provider(value: string): ConnectedProvider {
    if (value === 'gmail' || value === 'microsoft') return value;
    throw new BadRequestException('provider must be one of: gmail, microsoft');
  }

  /** Agent seats authenticate with a human's PAT. Unlink stays on the signed-in session. */
  private assertHuman(user: User & { __patAuth?: unknown }) {
    if (user.__patAuth) {
      throw new ForbiddenException('Disconnect your mailbox from your signed-in session.');
    }
  }
}
