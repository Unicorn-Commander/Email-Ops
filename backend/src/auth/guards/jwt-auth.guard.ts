import {
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { User } from '@prisma/client';
import { PatService, PAT_PREFIX, ResolvedPatRecord } from '../pat.service';
import { checkPat, PatRecord } from '../pat-scope';
import { assertPatNotLegacy, enforcePatRestScope } from '../pat-rest-scopes';
import { NoWorkspaceAccessException } from '../no-workspace-access.exception';
import { BrigadeTokenMissingWorkspaceException } from '../brigade-token-workspace.exception';
import { MembershipService } from '../../common/workspace/membership.service';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import {
  HUMAN_SESSION_ONLY_KEY,
  PAT_HUMAN_SESSION_REQUIRED,
} from '../../common/decorators/human-session-only.decorator';
import { tenancyEnabled } from '../../common/workspace/feature-flags';
import {
  hasBearerToken,
  isMcpRequest,
  setMcpInsufficientScopeHeader,
  setMcpMissingOwnScopeHeader,
  setMcpUnauthorizedHeader,
} from '../oauth-discovery/mcp-auth-header';
import { McpMissingOwnScopeException } from '../mcp-own-scope';

export type PatAuthenticatedUser = ResolvedPatRecord['user'] & { __patAuth: PatRecord };

/**
 * Auth chokepoint for protected routes. Delegates to Passport's JWT strategy
 * (which resolves local HS256 session tokens, Keycloak realm RS256, and Brigade
 * federation RS256 — see jwt.strategy.ts). Routes flagged `@Public()` skip auth.
 *
 * Personal Access Tokens (SUITE-IDENTITY §D9, `eo_pat_` prefix) are a second,
 * orthogonal credential type layered on top of the same guard: a
 * `Bearer eo_pat_...` header is intercepted and resolved via PatService
 * BEFORE Passport ever sees it. Any other bearer value (a real JWT, or
 * nothing at all) falls through to the exact existing `super.canActivate`
 * behavior, untouched. A resolved PAT sets `req.user` to the same Prisma
 * `User` shape the JWT path yields, plus a non-persistent `__patAuth` record
 * containing the scopes and lifecycle stamps needed at MCP dispatch.
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(
    private reflector: Reflector,
    private readonly patService: PatService,
    @Optional() private readonly membership?: MembershipService,
    @Optional() private readonly configService?: ConfigService,
  ) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    const bearer = JwtAuthGuard.extractBearer(request);

    // The browser session cookie is valid for the UI, but never for the MCP
    // resource. The strategy's extractor enforces this boundary too; calling
    // Passport here ensures a cookie-only MCP request receives the normal 401
    // challenge even if another guard previously populated req.user.
    if (isMcpRequest(request) && !hasBearerToken(request)) {
      return this.activateJwt(context);
    }

    // Anything other than an eo_pat_ token (a real JWT, or no header at all)
    // is completely unaffected — fall through to the untouched passport path.
    if (!bearer || !bearer.startsWith(PAT_PREFIX)) {
      return this.activateJwt(context);
    }

    const record = await this.patService.resolvePatRecord(bearer);
    if (!record) {
      const response = context.switchToHttp().getResponse<Response>();
      setMcpUnauthorizedHeader(request, response, this.configService, true);
      throw new UnauthorizedException('Invalid personal access token');
    }

    // Authentication freshness is global, including non-MCP protected routes.
    // Scope authorization for MCP stays at the MCP dispatch choke point;
    // REST routes are scoped below (pat-rest-scopes.ts).
    const validity = checkPat(record, '*', new Date().toISOString());
    if (!validity.ok && validity.reason !== 'missing-scope') {
      const response = context.switchToHttp().getResponse<Response>();
      setMcpUnauthorizedHeader(request, response, this.configService, true);
      throw new UnauthorizedException(`Personal access token ${validity.reason}`);
    }

    // EO-TOK-3: a legacy token (no expiry, or no bound workspace) is refused
    // 401 with the reason and the fix, on every route including MCP.
    try {
      assertPatNotLegacy(record);
    } catch (err) {
      const response = context.switchToHttp().getResponse<Response>();
      setMcpUnauthorizedHeader(request, response, this.configService, true);
      throw err;
    }

    // Routes that change who has access never accept a PAT, whatever its scopes.
    const humanOnly = this.reflector.getAllAndOverride<boolean>(HUMAN_SESSION_ONLY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (humanOnly === true) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: PAT_HUMAN_SESSION_REQUIRED,
        message:
          'This action requires a signed-in user session; personal access tokens are refused.',
      });
    }

    // REST (non-MCP) routes: the PAT must hold the scope(s) this route costs.
    // Unmapped routes are refused. MCP keeps its own per-tool dispatch check.
    if (!isMcpRequest(request)) {
      enforcePatRestScope(
        record,
        request.method,
        // The matched route PATTERN (canonical case, `:param` placeholders), not the
        // raw URL: Express routes case-insensitively, so '/Compose' must not
        // dodge the '/compose' rule. No matched route = no rule = refused.
        (request as any).route?.path ?? '',
        this.configService?.get<string>('API_PREFIX') ?? 'api/v1',
      );
    }

    const augmented = record.user as PatAuthenticatedUser;
    augmented.__patAuth = {
      // The row id names the credential (credential-bound actions compare it);
      // the token value and its hash never leave PatService.
      id: record.id,
      scopes: record.scopes,

      ...(record.mailboxIds?.length ? { mailboxIds: record.mailboxIds } : {}),
      ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      expiresAt: record.expiresAt,
      revokedAt: record.revokedAt,
    };
    request.user = augmented;
    return true;
  }

  /** Add RFC 9728 discovery to Passport's missing/invalid JWT 401 path. */
  handleRequest(err: any, user: any, info: any, context: ExecutionContext, status?: any): any {
    if (err || !user) {
      const request = context.switchToHttp().getRequest<Request>();
      const response = context.switchToHttp().getResponse?.();
      if (response) {
        if (err instanceof McpMissingOwnScopeException) {
          // EO-OA1-OWN-SCOPE-1 (enforce): a sign-in token without Email-Ops'
          // own MCP scope. The 401 stands; the challenge names the scope so
          // the client re-requests sign-in with it.
          setMcpMissingOwnScopeHeader(request, response, this.configService);
        } else if (
          err instanceof NoWorkspaceAccessException ||
          err instanceof BrigadeTokenMissingWorkspaceException
        ) {
          // Both are permanent 403 access refusals for a VERIFIED identity, not
          // an invalid credential: an MCP client must not re-run sign-in.
          setMcpInsufficientScopeHeader(request, response, this.configService);
        } else {
          setMcpUnauthorizedHeader(request, response, this.configService, hasBearerToken(request));
        }
      }
    }
    return super.handleRequest(err, user, info, context, status);
  }

  private async activateJwt(context: ExecutionContext): Promise<boolean> {
    const result = await super.canActivate(context);
    await this.assertMcpWorkspaceAccess(context);
    return result as boolean;
  }

  private async assertMcpWorkspaceAccess(context: ExecutionContext): Promise<void> {
    const request = context.switchToHttp().getRequest<Request>();
    const user = request.user as User | undefined;
    if (!this.membership || !user || !isMcpRequest(request)) return;
    if (!tenancyEnabled((key) => this.configService?.get<string>(key))) return;

    // Preserve the existing allow-list JIT-seeding behavior for identities that
    // are authorized to enter the suite, then require an active workspace.
    await this.membership.ensureSeededMembership(user);
    const memberships = await this.membership.listActiveMemberships(user);
    if (memberships.length > 0) return;

    const response = context.switchToHttp().getResponse<Response>();
    setMcpInsufficientScopeHeader(request, response, this.configService);
    throw new NoWorkspaceAccessException();
  }

  private static extractBearer(request: Request): string | null {
    const header = request.headers?.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      return null;
    }
    return header.slice('Bearer '.length).trim();
  }
}
