import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { User } from '@prisma/client';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  Validate,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ResolvedWorkspace } from '../common/workspace/resolved-workspace.decorator';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { MembershipService } from '../common/workspace/membership.service';
import { ExplicitCredentialGuard } from '../auth/guards/explicit-credential.guard';
import { assertPlaceholderRulesSize } from '../email/agent-send-kit';
import { assertHumanApproval, isAgentPrincipal } from './human-approval';
import { StandingApprovalsService, StandingRequest } from './standing-approvals.service';

/** EO-ABUSE-1-B2: size-check the rule map at the DTO, so a huge one never reaches compile. */
@ValidatorConstraint({ name: 'placeholderRulesSize', async: false })
export class PlaceholderRulesSizeConstraint implements ValidatorConstraintInterface {
  private message = 'placeholder_rules is too large.';
  validate(value: unknown): boolean {
    try {
      assertPlaceholderRulesSize(value);
      return true;
    } catch (err) {
      this.message = (err as Error).message;
      return false;
    }
  }
  defaultMessage(): string {
    return this.message;
  }
}

export class StandingRequestDto implements StandingRequest {
  @IsString() @MaxLength(200) campaign_key!: string;
  @IsString() @MaxLength(200) mailbox_id!: string;
  @IsString() @MaxLength(100000) body_template!: string;
  @IsString() @MaxLength(500) subject!: string;
  @IsOptional() @IsObject() @Validate(PlaceholderRulesSizeConstraint) placeholder_rules?: Record<
    string,
    string
  >;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  @Min(0, { each: true })
  optional_lines?: number[];
  @IsInt() @Min(1) @Max(100000) cap_per_day!: number;
  @IsISO8601() expires_at!: string;
  @IsOptional() @IsObject() recipient_rules?: Record<string, unknown>;
}
export class StandingApproveDto {
  @IsString() @Matches(/^[0-9a-f]{64}$/) definition_sha256!: string;
}

@Controller('workspaces/:workspaceId/standing-approvals')
@UseGuards(ExplicitCredentialGuard, WorkspaceMembershipGuard)
export class StandingApprovalsController {
  constructor(
    private readonly standing: StandingApprovalsService,
    private readonly membership: MembershipService,
  ) {}

  /** Approve, revoke, and list stay human-only. */
  private async authorizeReview(user: User, workspaceId: string) {
    assertHumanApproval(user);
    await this.membership.assertCanReviewInbox(user, workspaceId);
  }

  /** An agent may stage a pending request. A human still needs review authority. */
  private async authorizeRequest(user: User, workspaceId: string) {
    if (isAgentPrincipal(user)) {
      await this.membership.resolveAndAuthorize(user, workspaceId);
      return;
    }
    await this.authorizeReview(user, workspaceId);
  }

  @Get()
  async list(@ResolvedWorkspace() ws: string, @CurrentUser() user: User) {
    await this.authorizeReview(user, ws);
    return { items: await this.standing.list(ws, user) };
  }

  @Post()
  async request(
    @ResolvedWorkspace() ws: string,
    @CurrentUser() user: User,
    @Body() body: StandingRequestDto,
  ) {
    await this.authorizeRequest(user, ws);
    return this.standing.request(ws, user, body);
  }

  @Post(':id/approve')
  async approve(
    @ResolvedWorkspace() ws: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() body: StandingApproveDto,
  ) {
    await this.authorizeReview(user, ws);
    return this.standing.approve(ws, user, id, body.definition_sha256);
  }

  @Post(':id/revoke')
  async revoke(
    @ResolvedWorkspace() ws: string,
    @CurrentUser() user: User,
    @Param('id') id: string,
  ) {
    await this.authorizeReview(user, ws);
    return this.standing.revoke(ws, user, id);
  }
}
