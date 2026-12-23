import {
  Body,
  Controller,
  Get,
  Logger,
  Optional,
  Post,
  UseFilters,
  UseGuards,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiProperty } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { IsEmail, IsString, MinLength } from 'class-validator';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { KeycloakAuthGuard } from './guards/keycloak-auth.guard';
import { NoWorkspaceRedirectFilter } from './no-workspace-redirect.filter';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { User } from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';
import { listMyWorkspaces } from '../common/workspace/list-my-workspaces';
import { KeycloakBrokerService } from './keycloak-broker.service';
import { PrismaService } from '../prisma/prisma.service';
import { AccountLinkService } from './account-link.service';

export class LocalLoginDto {
  @ApiProperty({ example: 'admin@example.test' })
  @IsEmail()
  email!: string;

  @ApiProperty({ minLength: 12, writeOnly: true })
  @IsString()
  @MinLength(12)
  password!: string;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly authService: AuthService,
    private readonly configService: ConfigService,
    private readonly membership: MembershipService,
    private readonly broker: KeycloakBrokerService,
    private readonly prisma: PrismaService,
    @Optional() private readonly accountLink?: AccountLinkService,
  ) {}

  @Get('keycloak')
  @UseGuards(KeycloakAuthGuard)
  @ApiOperation({ summary: 'Redirect to Keycloak SSO login (uchub realm)' })
  @ApiResponse({ status: 302, description: 'Redirects to Keycloak login page' })
  async keycloakLogin() {
    // Passport handles the redirect to Keycloak.
  }

  @Get('keycloak/callback')
  @UseGuards(KeycloakAuthGuard)
  // EO-NOACCESS-PAGE-1: a verified user with no workspace is a browser
  // navigating here, not an API client: 302 to the frontend no-workspace page
  // instead of the raw JSON 403. Callback route only; every other route keeps
  // the JSON 403.
  @UseFilters(NoWorkspaceRedirectFilter)
  @ApiOperation({ summary: 'Keycloak OAuth callback (uchub realm)' })
  @ApiResponse({ status: 302, description: 'Sets the session cookie + redirects to the frontend' })
  async keycloakCallback(@Req() req: any, @Res() res: any) {
    // EO-CONNECT-LINK-2: told apart by the sealed purpose (see KeycloakAuthGuard).
    // A link answer never reaches the sign-in code below: no user is upserted,
    // no session cookie is set and no refresh token is stored.
    if (req.accountLinkExpired && this.accountLink) {
      return this.accountLink.expired(res);
    }
    if (req.accountLinkClaim && this.accountLink) {
      return this.accountLink.complete(req, res, req.accountLinkClaim);
    }
    const base = this.configService.get<string>('KEYCLOAK_URL')?.trim().replace(/\/+$/, '');
    const realm = this.configService.get<string>('KEYCLOAK_REALM', 'uchub')?.trim();
    const issuer = base && realm ? `${base}/realms/${realm}` : undefined;
    const tokenData = await this.authService.generateTokenForUser(req.user, issuer);
    const frontendUrl = this.configService.get<string>(
      'FRONTEND_URL',
      'https://emailops.unicorncommander.ai',
    );
    // Carry the session in an HttpOnly cookie (same-origin) instead of the redirect
    // URL. HttpOnly+Secure = not JS-readable and not leaked into browser history /
    // logs / referrers the way `?token=` was. SameSite=Lax still sends it on the
    // top-level nav back from Keycloak and on same-origin API calls. The Bearer
    // header path stays intact for MCP / PAT (see JwtStrategy).
    this.setSessionCookie(res, tokenData.access_token);
    return res.redirect(`${frontendUrl}/auth/sso-callback`);
  }

  @Public()
  @Get('local/enabled')
  @ApiOperation({ summary: 'Report whether self-host local login is configured' })
  @ApiResponse({ status: 200, description: '{ enabled: boolean }' })
  localLoginEnabled() {
    return { enabled: this.authService.isLocalLoginEnabled() };
  }

  @Public()
  @Post('local/login')
  @ApiOperation({ summary: 'Sign in with the self-host bootstrap admin' })
  @ApiResponse({
    status: 200,
    description: 'Returns a local session JWT and sets the session cookie',
  })
  @ApiResponse({ status: 401, description: 'Invalid local admin credentials' })
  async localLogin(@Body() body: LocalLoginDto, @Res() res: any) {
    const tokenData = await this.authService.localLogin(body.email, body.password);
    this.setSessionCookie(res, tokenData.access_token);
    return res.json(tokenData);
  }

  @Public()
  @Post('logout')
  @ApiOperation({ summary: 'Clear the session cookie (sign out).' })
  @ApiResponse({ status: 200, description: '{ ok: true } — the access_token cookie is cleared.' })
  logout(@Res() res: any) {
    res.clearCookie('access_token', { path: '/' });
    res.clearCookie('eo_approval_session', {
      path: '/api/v1/approvals',
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
    });
    return res.json({ ok: true });
  }

  /**
   * Cookie lifetime (ms) matched to the signed token's JWT_EXPIRES_IN so the
   * cookie and the JWT it carries expire together. Handles `<n>[smhd]` and a
   * bare-seconds number; defaults to 1 day (the JwtModule default).
   */
  private sessionCookieMaxAgeMs(): number {
    const raw = (this.configService.get<string>('JWT_EXPIRES_IN', '1d') || '1d').trim();
    const m = raw.match(/^(\d+)\s*([smhd])?$/i);
    if (!m) return 24 * 60 * 60 * 1000;
    const n = parseInt(m[1], 10);
    const unit = (m[2] || 's').toLowerCase();
    const mult = unit === 'd' ? 86400 : unit === 'h' ? 3600 : unit === 'm' ? 60 : 1;
    return n * mult * 1000;
  }

  private setSessionCookie(res: any, token: string): void {
    const configured = this.configService.get<string>('AUTH_COOKIE_SECURE');
    const secure =
      configured === undefined
        ? this.configService.get<string>('FRONTEND_URL', '').startsWith('https://')
        : configured === 'true' || configured === '1';
    res.cookie('access_token', token, {
      httpOnly: true,
      secure,
      sameSite: 'lax',
      path: '/',
      maxAge: this.sessionCookieMaxAgeMs(),
    });
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current user profile' })
  @ApiResponse({ status: 200, description: 'Returns user profile' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getMe(@CurrentUser() user: User) {
    return this.currentUserProfile(user);
  }

  /** Backwards-compatible alias for clients that still call /auth/profile. */
  @Get('profile')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current user profile' })
  @ApiResponse({ status: 200, description: 'Returns user profile' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getProfile(@CurrentUser() user: User) {
    return this.currentUserProfile(user);
  }

  private async currentUserProfile(user: User) {
    // Resolve the avatar photo. It is captured at login, but already-signed-in
    // users may have no stored value yet — live-fetch the Keycloak userinfo
    // claim once and cache it so the photo appears without a forced re-login.
    // EO-SWALLOWED-EMPTY-FIX-1 (F6): a FAILED broker userinfo read is still
    // not fatal (profile stays 200, the UI falls back to initials) but it is
    // now logged and surfaced as avatarUnavailable, so a persistent broker
    // outage is visible to the caller instead of a silently missing photo.
    let avatarUrl = user.avatarUrl ?? null;
    let avatarUnavailable = false;
    if (!avatarUrl) {
      avatarUrl = await this.broker.getUserAvatarUrl(user).catch((err: Error) => {
        this.logger.warn(
          `auth/me: broker userinfo avatar read failed for user=${user.id}: ${err?.message ?? err}`,
        );
        avatarUnavailable = true;
        return null;
      });
      if (avatarUrl) {
        await this.prisma.user
          .update({ where: { id: user.id }, data: { avatarUrl } })
          .catch(() => undefined);
      }
    }
    return {
      id: user.id,
      email: user.email,
      username: user.username,
      firstName: user.firstName,
      lastName: user.lastName,
      avatarUrl,
      // Additive (F6): present only when the avatar read FAILED; the profile
      // itself succeeded, only the photo could not be resolved this time.
      ...(avatarUnavailable ? { avatarUnavailable: true } : {}),
      isActive: user.isActive,
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
    };
  }

  @Get('me/workspaces')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List the workspaces the caller is an active member of' })
  @ApiResponse({ status: 200, description: 'Returns the caller’s active workspaces' })
  async myWorkspaces(@CurrentUser() user: User) {
    return { workspaces: await listMyWorkspaces(this.membership, user) };
  }
}
