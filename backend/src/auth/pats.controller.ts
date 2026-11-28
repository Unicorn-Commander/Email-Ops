/**
 * Personal Access Token management (SUITE-IDENTITY §D9).
 *
 *   POST   auth/pats      mint a new `eo_pat_...` token (shown once)
 *   GET    auth/pats      list the caller's tokens (non-secret fields only)
 *   DELETE auth/pats/:id  soft-revoke one of the caller's own tokens
 *
 * Guarded by JwtAuthGuard so minting/listing/revoking itself requires a real
 * login — a PAT cannot be used to bootstrap or manage other PATs (no
 * self-perpetuating credential chain). Every handler checks the
 * `__patAuth` marker the guard sets on a PAT-authenticated request and
 * rejects with 403 before doing anything else.
 */

import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  ArrayNotEmpty,
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { Request } from 'express';
import { User } from '@prisma/client';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { MembershipService } from '../common/workspace/membership.service';
import {
  PatService,
  PAT_DAY_MS,
  PAT_DEFAULT_EXPIRY_DAYS,
  PAT_MAX_EXPIRY_DAYS,
} from './pat.service';
import { HumanSessionOnly } from '../common/decorators/human-session-only.decorator';

export class CreatePatDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  /**
   * REQUIRED — least privilege at mint. Omitting this no longer means `*`.
   * `*` and `prefix:*` are still values you may ask for deliberately.
   */
  @ApiProperty({
    description:
      'Required. Explicit scope list, e.g. ["mail:read"]. Pass ["*"] only if you deliberately want full reach.',
    example: ['mail:read', 'agent-inbox:read'],
  })
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  scopes!: string[];

  /** Optional mailbox account id allowlist. Omit or pass [] for all mailboxes. */
  @ApiProperty({
    required: false,
    description:
      'Mailbox account ids this token may use. Omit or pass [] for all visible mailboxes.',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  mailbox_ids?: string[];

  /**
   * EO-TOK-2: the workspace the token binds. Omitted: the X-Workspace-Id
   * header, else the caller's default workspace. The caller must be an active
   * member of it.
   */
  @ApiProperty({
    required: false,
    description: 'The one workspace this token may act in (required here or as X-Workspace-Id).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  workspace_id?: string;

  /**
   * Optional lifetime in days. Omitted → PAT_DEFAULT_EXPIRY_DAYS. A
   * never-expiring token cannot be minted at all.
   */
  @ApiProperty({
    required: false,
    description: `Lifetime in days (default ${PAT_DEFAULT_EXPIRY_DAYS}, maximum ${PAT_MAX_EXPIRY_DAYS}). A never-expiring token cannot be minted.`,
    minimum: 1,
    maximum: PAT_MAX_EXPIRY_DAYS,
    default: PAT_DEFAULT_EXPIRY_DAYS,
  })
  // ValidateIf (not IsOptional): class-validator's @IsOptional() also waves
  // through an explicit `null`, and `"expires_in_days": null` is exactly the
  // "never expires" request this fix exists to refuse. Only an ABSENT field
  // means "use the default".
  @ValidateIf((o: CreatePatDto) => o.expires_in_days !== undefined)
  @IsInt()
  @Min(1)
  @Max(PAT_MAX_EXPIRY_DAYS)
  expires_in_days?: number;
}

/** Throws 403 if the current request was itself authenticated via a PAT. */
function assertNotPatAuth(req: Request): void {
  const user = req.user as (User & { __patAuth?: boolean }) | undefined;
  if (user?.__patAuth) {
    throw new ForbiddenException(
      'Personal access tokens cannot be used to mint, list, or revoke other tokens',
    );
  }
}

@ApiTags('auth')
@ApiBearerAuth()
@Controller('auth/pats')
@UseGuards(JwtAuthGuard)
export class PatsController {
  constructor(
    private readonly pats: PatService,
    private readonly membership: MembershipService,
  ) {}

  @HumanSessionOnly()
  @Post()
  @ApiOperation({ summary: 'Mint a new personal access token (plaintext shown once).' })
  @ApiResponse({ status: 201, description: 'The created token — `token` is shown exactly once.' })
  @ApiResponse({
    status: 400,
    description: 'Scopes omitted/empty, or an absent / out-of-range expiry.',
  })
  @ApiResponse({ status: 403, description: 'Caller authenticated via a PAT, not a real login.' })
  async create(@Req() req: Request, @CurrentUser() user: User, @Body() body: CreatePatDto) {
    assertNotPatAuth(req);
    // The ROUTE picks the default lifetime; PatService still demands an
    // explicit expiry so no code path can mint a forever token.
    const expiresAt =
      body.expires_in_days == null
        ? PatService.defaultExpiry()
        : new Date(Date.now() + body.expires_in_days * PAT_DAY_MS);
    const minted = await this.pats.createPat(user.id, body.name, {
      scopes: body.scopes,
      mailboxIds: body.mailbox_ids,
      expiresAt,
      workspaceId: await this.bindWorkspace(req, user, body.workspace_id),
    });
    return {
      id: minted.id,
      name: minted.name,
      token: minted.token,
      token_prefix: minted.tokenPrefix,
      scopes: minted.scopes,
      mailbox_ids: minted.mailboxIds,
      workspace_id: minted.workspaceId,
      expires_at: minted.expiresAt,
      created_at: minted.createdAt,
    };
  }

  /**
   * EO-TOK-2: the workspace a new token binds: the body, else X-Workspace-Id.
   * Always an ACTIVE membership of the caller, whatever the tenancy flag (the
   * binding is the token's fence). EO171-R3-6: a mint that names no workspace
   * is refused (400); it no longer falls back to the default membership, so a
   * person in two workspaces never gets a token bound to the wrong one.
   */
  private async bindWorkspace(req: Request, user: User, requested?: string): Promise<string> {
    const header = req.headers?.['x-workspace-id'];
    const asked = (requested ?? (Array.isArray(header) ? header[0] : header) ?? '').trim();
    if (!asked) {
      throw new BadRequestException(
        'workspace_id is required: a token is bound to exactly one workspace.',
      );
    }
    if (!(await this.membership.isActiveMember(user, asked))) {
      throw new ForbiddenException('You are not an active member of that workspace.');
    }
    return asked;
  }

  @Get()
  @ApiOperation({ summary: "List the caller's personal access tokens (non-secret fields only)." })
  @ApiResponse({ status: 200, description: 'The tokens.' })
  @ApiResponse({ status: 403, description: 'Caller authenticated via a PAT, not a real login.' })
  async list(@Req() req: Request, @CurrentUser() user: User) {
    assertNotPatAuth(req);
    const items = await this.pats.listPats(user.id);
    return {
      items: items.map((t) => ({
        id: t.id,
        name: t.name,
        token_prefix: t.tokenPrefix,
        scopes: t.scopes,
        mailbox_ids: t.mailboxIds,
        workspace_id: t.workspaceId,
        expires_at: t.expiresAt,
        last_used_at: t.lastUsedAt,
        created_at: t.createdAt,
        revoked_at: t.revokedAt,
      })),
    };
  }

  @HumanSessionOnly()
  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: "Soft-revoke one of the caller's own personal access tokens." })
  @ApiResponse({ status: 204, description: 'Revoked.' })
  @ApiResponse({ status: 403, description: 'Caller authenticated via a PAT, not a real login.' })
  @ApiResponse({ status: 404, description: 'No such token owned by the caller.' })
  async revoke(
    @Req() req: Request,
    @CurrentUser() user: User,
    @Param('id') id: string,
  ): Promise<void> {
    assertNotPatAuth(req);
    await this.pats.revokePat(user.id, id);
  }
}
