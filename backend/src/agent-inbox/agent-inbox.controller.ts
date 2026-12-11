import { externalImapSendEnabled, isHumanMailSession } from '../external-imap/smtp-connection';
/**
 * The agent-inbox REST surface (Phase 2, Part B).
 *
 * Path: workspaces/:workspaceId/agent-inbox — workspace-scoped (SUITE-IDENTITY
 * §D4: the path is the workspace addressing). Under the user-JWT (JwtAuthGuard)
 * + workspace-membership (WorkspaceMembershipGuard) guards, mirroring the auth
 * pattern of the other authed surfaces.
 *
 *   GET    workspaces/:workspaceId/agent-inbox?state=pending|approved|rejected|withdrawn
 *   POST   workspaces/:workspaceId/agent-inbox/:id/approve   (body: { note? })
 *   POST   workspaces/:workspaceId/agent-inbox/:id/reject    (body: { note? })
 *
 * Every action DELEGATES to the EXISTING EmailService methods (listAgentInbox /
 * approveAgentInboxItem / rejectAgentInboxItem) — the SAME implementation the MCP
 * tools call, so the approval logic + the RLS write path are not duplicated. The
 * controller's only added responsibility over the MCP tool is being the HTTP
 * front door: it resolves the acting user + the guard-authorized workspace, and
 * (for approve) re-derives the entitlement gate server-side BY ITEM KIND exactly
 * like the MCP approve tool: an EMAIL approval SENDS outbound mail (dual-SKU
 * compose gate), a CLEANUP approval merely runs a cleaner batch (cleaner SKU).
 */

import {
  Body,
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  Query,
  ForbiddenException,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiResponse } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  Validate,
} from 'class-validator';
import { Throttle } from '@nestjs/throttler';
import { AgentInboxKind, AgentInboxState, User, WorkspaceRole } from '@prisma/client';
import { ExplicitCredentialGuard } from '../auth/guards/explicit-credential.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { MembershipService } from '../common/workspace/membership.service';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ResolvedWorkspace } from '../common/workspace/resolved-workspace.decorator';
import { WorkspaceRoleParam } from '../common/workspace/workspace-role.decorator';
import { RequireWorkspaceRole } from '../common/workspace/workspace-role-floor.decorator';
import { ucUidOf, WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { EmailService, type ApproveAgentInboxItemOptions } from '../email/email.service';
import { checkComposeEntitlement } from '../email/entitlement';
import { checkCleanerEntitlement } from '../connected-accounts/entitlement';
import {
  resolveComposeEntitlements,
  resolveEffectiveEntitlements,
} from '../connected-accounts/entitlement-resolver';
import { scopeSatisfies } from '../auth/pat-scope';
import { PlaceholderRulesSizeConstraint } from '../approvals/standing-approvals.controller';
import { assertPersonSignedIn, isAgentPrincipal } from '../approvals/human-approval';
import type { Request, Response } from 'express';

// EO-PATH-4: text/plain and text/csv are deliberately NOT inline-able. They
// ride as attachments (octet-stream): a staged message's own body text served
// inline from the API origin is a sniffing/downgrade surface the preview UI
// already covers client-side.
const SAFE_INLINE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
]);

function safeFilename(value: string | null): string {
  return (
    (value ?? 'attachment')
      .split(/[\\/]/)
      .pop()!
      .replace(/[\x00-\x1f\x7f]/g, '')
      .trim() || 'attachment'
  );
}

/** Optional reviewer note carried on an approve/reject. */
class ReviewBodyDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;
  /**
   * Wave 7 approve-path learning: default TRUE — approving an EMAIL draft
   * trusts its external recipients (upserts trusted_correspondents). Pass
   * false to approve this one send without learning.
   */
  @IsOptional()
  @IsBoolean()
  trustRecipients?: boolean;
}

/** Optional human feedback on an email approval. Omission remains unknown. */
class ApproveBodyDto extends ReviewBodyDto {
  @IsOptional()
  @IsBoolean()
  confirmUnknownOutcome?: boolean;
  @IsOptional()
  @IsString()
  @MaxLength(100000)
  body?: string;

  @IsOptional()
  @IsBoolean()
  factual_correction?: boolean;

  @IsOptional()
  @IsISO8601()
  send_at?: string;
}

/** The state filter for the queue list (defaults to pending in the service). */
class InboxQueryDto {
  @IsOptional()
  @IsIn(['pending', 'approved', 'rejected', 'withdrawn'])
  state?: 'pending' | 'approved' | 'rejected' | 'withdrawn';
}

class ApproveSendKitDto {
  @IsString() @MaxLength(200) kit_id!: string;
  @IsString() @Matches(/^[0-9a-f]{64}$/i) template_sha256!: string;
  @IsOptional() @IsString() @MaxLength(100000) body_template?: string;
  @IsOptional() @IsObject() @Validate(PlaceholderRulesSizeConstraint) placeholder_rules?: Record<
    string,
    string
  >;
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Min(0, { each: true })
  @ArrayMaxSize(100)
  optional_lines?: number[];
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  subjects?: string[];
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  @MaxLength(320, { each: true })
  recipients?: string[];
  @IsOptional() @IsString() @MaxLength(320) from_address?: string;
  @IsOptional() @IsInt() @Min(0) cap_per_day?: number;
  @IsOptional() @IsISO8601() expires_at?: string;
}

class ProposeSendKitDto {
  @IsString() @MaxLength(200) kit_id!: string;
  @IsString() @MaxLength(200) title!: string;
  @IsString() @MaxLength(100000) body_template!: string;
  @IsOptional() @IsObject() @Validate(PlaceholderRulesSizeConstraint) placeholder_rules?: Record<
    string,
    string
  >;
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Min(0, { each: true })
  @ArrayMaxSize(100)
  optional_lines?: number[];
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  subjects!: string[];
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  @MaxLength(320, { each: true })
  recipients!: string[];
  @IsString() @MaxLength(320) from_address!: string;
  @IsInt() @Min(0) cap_per_day!: number;
  @IsISO8601() expires_at!: string;
  @IsOptional() @IsString() @MaxLength(2000) note?: string;
}

class SendKitQueryDto {
  @IsOptional()
  @IsIn(['PROPOSED', 'APPROVED', 'REJECTED'])
  state?: 'PROPOSED' | 'APPROVED' | 'REJECTED';
}

class ApproveSendKitHashDto {
  @IsString() @Matches(/^[0-9a-f]{64}$/i) template_sha256!: string;
}

class RejectSendKitDto {
  @IsOptional() @IsString() @MaxLength(2000) note?: string;
}

class BulkApproveDto extends ApproveBodyDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  item_ids!: string[];
}

/**
 * Approve / reject: a PAT or federation actor keeps its existing scoped,
 * agentPrincipal path; every OTHER credential (a client-credentials token, an
 * azp-only token, anything unmarked) needs positive human evidence.
 */
/**
 * Same agent-principal rule as MCP approve: a PAT, federation actor, or OAuth
 * client is an agent even when external IMAP send is off. The IMAP flag only
 * adds that lane for a non-human mail session that is not already an agent.
 */
function restAgentPrincipal(user: User, workspaceId: string): boolean {
  return (
    isAgentPrincipal(user) || (externalImapSendEnabled(workspaceId) && !isHumanMailSession(user))
  );
}

function requireApproverEvidence(user: User): void {
  const id = user as any;
  const plainPat = id.__patAuth && !id.__isFederationActor && !id.__isFederationAuth;
  if (plainPat) {
    // Same rule MCP applies: a PAT must hold agent-inbox:approve.
    if (!scopeSatisfies(id.__patAuth.scopes ?? [], 'agent-inbox:approve')) {
      throw new ForbiddenException('this token cannot approve');
    }
    return;
  }
  if (id.__patAuth || id.__isFederationActor || id.__isFederationAuth) return;
  assertPersonSignedIn(user);
}

@ApiTags('agent-inbox')
@ApiBearerAuth()
@Controller('workspaces/:workspaceId/agent-inbox')
@UseGuards(JwtAuthGuard, WorkspaceMembershipGuard)
export class AgentInboxController {
  constructor(
    private readonly email: EmailService,
    private readonly membership: MembershipService,
  ) {}

  @Post('send-kits/approve')
  @UseGuards(ExplicitCredentialGuard)
  @ApiOperation({ summary: 'Human-only approval of an agent send kit template.' })
  async approveSendKit(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body() body: ApproveSendKitDto,
  ) {
    assertPersonSignedIn(user);
    await this.membership.assertCanReviewInbox(user, workspaceId);
    return this.email.approveSendKit(workspaceId, ucUidOf(user as WithWorkspaceClaim), {
      kitId: body.kit_id,
      bodyTemplate: body.body_template,
      placeholderRules: body.placeholder_rules,
      optionalLines: body.optional_lines,
      subjects: body.subjects,
      recipients: body.recipients,
      fromAddress: body.from_address,
      capPerDay: body.cap_per_day,
      templateSha256: body.template_sha256,
      expiresAt: body.expires_at ? new Date(body.expires_at) : undefined,
    });
  }

  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @Post('send-kits')
  @ApiOperation({ summary: 'Propose a personalised agent send kit for human review.' })
  async proposeSendKit(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body() body: ProposeSendKitDto,
  ) {
    const gate = checkComposeEntitlement(
      await resolveComposeEntitlements(user as WithWorkspaceClaim, workspaceId, this.membership),
      workspaceId,
    );
    if (!gate.allowed) throw new ForbiddenException(gate.reason);
    return this.email.proposeSendKit(workspaceId, ucUidOf(user as WithWorkspaceClaim), {
      kitId: body.kit_id,
      title: body.title,
      bodyTemplate: body.body_template,
      placeholderRules: body.placeholder_rules,
      optionalLines: body.optional_lines,
      subjects: body.subjects,
      recipients: body.recipients,
      fromAddress: body.from_address,
      capPerDay: body.cap_per_day,
      expiresAt: new Date(body.expires_at),
      note: body.note,
    });
  }

  @Get('send-kits')
  @ApiOperation({ summary: 'List personalised send-kit proposals and approvals.' })
  async listSendKits(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query() query: SendKitQueryDto,
  ) {
    const items = await this.email.listSendKits(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      query.state ? (query.state as import('@prisma/client').AgentSendKitState) : undefined,
    );
    const humanSession = !(user as any).__patAuth && !(user as any).__isFederationActor;
    return { items, count: items.length, human_session: humanSession };
  }

  @Get('send-kits/:kitId')
  @ApiOperation({ summary: 'Get the full definition of one send kit.' })
  async getSendKit(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('kitId') kitId: string,
  ) {
    const kit = await this.email.getSendKit(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      kitId,
    );
    if (!kit) throw new NotFoundException('Send kit not found in this workspace.');
    return kit;
  }

  @Post('send-kits/:kitId/approve')
  @UseGuards(ExplicitCredentialGuard)
  @ApiOperation({ summary: 'Human-only approval of a proposed send kit by its displayed hash.' })
  async approveSendKitProposal(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('kitId') kitId: string,
    @Body() body: ApproveSendKitHashDto,
  ) {
    assertPersonSignedIn(user);
    await this.membership.assertCanReviewInbox(user, workspaceId);
    return this.email.approveSendKit(workspaceId, ucUidOf(user as WithWorkspaceClaim), {
      kitId,
      templateSha256: body.template_sha256,
    });
  }

  @Post('send-kits/:kitId/reject')
  @UseGuards(ExplicitCredentialGuard)
  @ApiOperation({ summary: 'Human-only rejection of a proposed send kit.' })
  async rejectSendKit(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('kitId') kitId: string,
    @Body() body: RejectSendKitDto,
  ) {
    assertPersonSignedIn(user);
    await this.membership.assertCanReviewInbox(user, workspaceId);
    return this.email.rejectSendKit(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      kitId,
      body.note,
    );
  }

  @Get()
  @ApiOperation({
    summary:
      'List the agent-inbox queue for a workspace (agent-drafted mail awaiting ' +
      'human approval). Defaults to pending; pass ?state to filter.',
  })
  @ApiResponse({ status: 200, description: 'The queue items + count.' })
  async list(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query() query: InboxQueryDto,
  ) {
    const items = await this.email.listAgentInbox(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      this.inboxState(query.state),
    );
    const pendingCount =
      !query.state || query.state === 'pending'
        ? await (typeof (this.email as any).countAgentInboxPending === 'function'
            ? this.email.countAgentInboxPending(workspaceId, ucUidOf(user as WithWorkspaceClaim))
            : Promise.resolve(items.length))
        : items.length;
    return { items, count: pendingCount };
  }

  @Post('bulk-approve')
  @Throttle({ short: { ttl: 60_000, limit: 60 }, long: { ttl: 3_600_000, limit: 200 } })
  @ApiOperation({ summary: 'Approve up to 200 agent-inbox drafts with paced delivery.' })
  @ApiResponse({ status: 201, description: 'Per-item decisions and the delivery schedule.' })
  async bulkApprove(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body() body: BulkApproveDto,
    @WorkspaceRoleParam() role?: WorkspaceRole,
  ) {
    if (
      body.body !== undefined &&
      (!!(user as any).__isFederationActor || !!(user as any).__patAuth)
    ) {
      throw new ForbiddenException('only a human approver can edit the body');
    }
    requireApproverEvidence(user);
    await this.membership.assertCanReviewInbox(user, workspaceId);
    // Match the single-approve gate before the bulk service does any writes.
    // Missing/foreign ids remain per-item not_found results from the service;
    // entitlement checks only run for ids that are visible in this workspace.
    const kinds = await Promise.all(
      body.item_ids.map((itemId) =>
        this.email.peekAgentInboxKind(workspaceId, ucUidOf(user as WithWorkspaceClaim), itemId),
      ),
    );
    const effective = await resolveEffectiveEntitlements(user as WithWorkspaceClaim, workspaceId);
    for (const kind of kinds) {
      if (kind === null) continue;
      const gate =
        kind === AgentInboxKind.CLEANUP
          ? checkCleanerEntitlement(effective.entitlements, workspaceId)
          : kind === AgentInboxKind.NOTICE
            ? { allowed: true as const, reason: '' }
            : checkComposeEntitlement(
                await resolveComposeEntitlements(
                  user as WithWorkspaceClaim,
                  workspaceId,
                  this.membership,
                ),
                workspaceId,
              );
      if (!gate.allowed) throw new ForbiddenException(gate.reason);
    }
    return this.email.bulkApproveAgentInboxItems(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      body.item_ids,
      body.note ?? null,
      body.trustRecipients,
      restAgentPrincipal(user, workspaceId),
      role,
      ...(body.factual_correction === undefined ? [] : [body.factual_correction]),
    );
  }

  // NOTE: declared BEFORE @Get(':id') so 'auto-sent' never matches as an item id.
  @Get('auto-sent')
  @ApiOperation({
    summary:
      'The auto-sent audit feed (Wave 7): AUTONOMOUS_SEND events newest-first, ' +
      'each joined to the FULL message that left without a human in the loop.',
  })
  @ApiResponse({ status: 200, description: '{ items: AutoSentItemView[] }' })
  async autoSent(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query('limit') limit?: string,
  ) {
    const items = await this.email.listAutoSentFeed(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      limit ? Number(limit) : undefined,
    );
    return { items };
  }

  @Get(':id')
  @ApiOperation({
    summary:
      'One agent-inbox item with the FULL staged message (both bodies, every ' +
      'recipient, attachment meta) + payload.policy (why the gate held it).',
  })
  @ApiResponse({ status: 200, description: '{ item: AgentInboxDetailView }' })
  @ApiResponse({ status: 404, description: 'No such item in this workspace.' })
  async detail(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
  ) {
    const item = await this.email.getAgentInboxItemDetail(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      id,
    );
    if (!item) {
      throw new NotFoundException('Agent-inbox item not found in this workspace.');
    }
    return { item };
  }

  @Get(':id/attachments/:index')
  @ApiOperation({ summary: 'Read a staged attachment through the item mailbox scope.' })
  async attachment(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Param('index') index: string,
    @Res() res: Response,
  ) {
    if (!/^(0|[1-9][0-9]*)$/.test(index)) throw new NotFoundException('Attachment not found.');
    const attachment = await this.email.getAgentInboxAttachment(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      id,
      Number(index),
    );
    if (!attachment) throw new NotFoundException('Attachment not found.');
    const type = attachment.contentType?.trim().toLowerCase() ?? '';
    const inline = SAFE_INLINE_TYPES.has(type);
    const filename = safeFilename(attachment.filename);
    const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    res.set({
      'Content-Type': inline ? type : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      'Content-Length': String(attachment.data.length),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Cache-Control': 'private, no-store',
    });
    res.send(attachment.data);
  }

  @Post(':id/approve')
  @Throttle({ short: { ttl: 60_000, limit: 60 }, long: { ttl: 3_600_000, limit: 200 } })
  @ApiOperation({
    summary:
      'Approve a pending agent-inbox draft: hand it to the send lane and advance ' +
      'the message to queued/sent. This is the human-in-the-loop SEND.',
  })
  @ApiResponse({ status: 200, description: 'The updated inbox item + message.' })
  @ApiResponse({
    status: 403,
    description:
      'Caller lacks the SKU for this item kind: EMAIL (a send) requires the dual ' +
      'customer-ops+email-ops SKU; CLEANUP requires only the email-ops cleaner SKU.',
  })
  @ApiResponse({ status: 404, description: 'No such pending item in this workspace.' })
  async approve(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() body: ApproveBodyDto,
    @WorkspaceRoleParam() role?: WorkspaceRole,
    @Req() req?: Request,
  ) {
    if (
      body.body !== undefined &&
      (!!(user as any).__isFederationActor || !!(user as any).__patAuth)
    ) {
      throw new ForbiddenException('only a human approver can edit the body');
    }
    requireApproverEvidence(user);
    await this.membership.assertCanReviewInbox(user, workspaceId);
    // Gate BY KIND (defense-in-depth, re-derived off the verified token; mirrors
    // the MCP approve tool). Peek first: a missing/foreign id 404s before any
    // entitlement verdict. A CLEANUP approval merely runs a cleaner batch →
    // cleaner SKU; anything else (EMAIL) SENDS → the dual-SKU compose gate.
    const kind = await this.email.peekAgentInboxKind(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      id,
    );
    if (kind === null) {
      throw new NotFoundException('Agent-inbox item not found in this workspace.');
    }
    const effective = await resolveEffectiveEntitlements(user as WithWorkspaceClaim, workspaceId);
    const gate =
      kind === AgentInboxKind.CLEANUP
        ? checkCleanerEntitlement(effective.entitlements, workspaceId)
        : kind === AgentInboxKind.NOTICE
          ? { allowed: true as const, reason: '' }
          : checkComposeEntitlement(
              await resolveComposeEntitlements(
                user as WithWorkspaceClaim,
                workspaceId,
                this.membership,
              ),
              workspaceId,
            );
    if (!gate.allowed) {
      throw new ForbiddenException(gate.reason);
    }
    const sendAt = body.send_at ? new Date(body.send_at) : undefined;
    if (sendAt && (!Number.isFinite(sendAt.getTime()) || sendAt.getTime() <= Date.now())) {
      throw new BadRequestException('send_at must be in the future.');
    }
    const agentPrincipal = restAgentPrincipal(user, workspaceId);
    const approvalAgentPrincipal =
      kind === AgentInboxKind.NOTICE && isAgentPrincipal(user) ? true : agentPrincipal;
    const calendarIncoming =
      kind === AgentInboxKind.NOTICE && isHumanMailSession(user) && req ? req : undefined;
    if (body.confirmUnknownOutcome && !isHumanMailSession(user)) {
      throw new ForbiddenException(
        'Only a human may confirm a retry after an unknown send outcome.',
      );
    }
    const options: ApproveAgentInboxItemOptions = {
      note: body.note ?? null,
      trustRecipients: body.trustRecipients,
      agentPrincipal: approvalAgentPrincipal,
      reviewerRole: role,
      factualCorrection: body.factual_correction,
      sendAt,
      confirmUnknownOutcome: body.confirmUnknownOutcome === true,
    };
    if (body.body !== undefined) options.approvedBody = body.body;
    if (calendarIncoming) options.calendarIncoming = calendarIncoming;
    const res = await this.email.approveAgentInboxItem(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      id,
      options,
    );
    if (!res) {
      throw new NotFoundException('Agent-inbox item not found in this workspace.');
    }
    return res;
  }

  @Post(':id/reject')
  @Throttle({ short: { ttl: 60_000, limit: 60 }, long: { ttl: 3_600_000, limit: 200 } })
  @ApiOperation({
    summary:
      'Reject a pending agent-inbox draft: mark it rejected; the message is never ' +
      'sent. An optional note records why.',
  })
  @ApiResponse({ status: 200, description: 'The updated inbox item + message.' })
  @ApiResponse({ status: 404, description: 'No such pending item in this workspace.' })
  async reject(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() body: ReviewBodyDto,
  ) {
    requireApproverEvidence(user);
    await this.membership.assertCanReviewInbox(user, workspaceId);
    const res = await this.email.rejectAgentInboxItem(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      id,
      body.note ?? null,
    );
    if (!res) {
      throw new NotFoundException('Agent-inbox item not found in this workspace.');
    }
    return res;
  }

  private inboxState(s?: string): AgentInboxState | undefined {
    switch ((s ?? '').toLowerCase()) {
      case 'approved':
        return AgentInboxState.APPROVED;
      case 'rejected':
        return AgentInboxState.REJECTED;
      case 'withdrawn':
        return AgentInboxState.WITHDRAWN;
      case 'pending':
        return AgentInboxState.PENDING;
      default:
        return undefined; // service defaults to PENDING
    }
  }
}
