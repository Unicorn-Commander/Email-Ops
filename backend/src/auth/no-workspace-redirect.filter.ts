import { Catch, ExceptionFilter, ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import { NoWorkspaceAccessException } from './no-workspace-access.exception';

/**
 * EO-NOACCESS-PAGE-1: the SSO callback is a top-level browser navigation, not an
 * API call. A verified user with no Email-Ops workspace gets a 302 to the
 * frontend no-workspace page instead of the raw JSON 403. The target is the
 * same FRONTEND_URL the callback handler redirects to, plus
 * /auth/no-workspace, and it carries no token, cookie or user id.
 *
 * The guard cannot send this redirect itself: @nestjs/passport runs the
 * controller whenever handleRequest() resolves, so a redirect there would also
 * run keycloakCallback() on the finished response. The guard therefore throws
 * as before, and this filter answers the navigation. It is registered on the
 * callback handler only, so every other route keeps the JSON 403 byte-for-byte
 * (including the MCP endpoint, whose own filter writes the 403 back unchanged).
 */
@Catch(NoWorkspaceAccessException)
export class NoWorkspaceRedirectFilter implements ExceptionFilter {
  constructor(private readonly configService: ConfigService) {}

  catch(exception: NoWorkspaceAccessException, host: ExecutionContext): void {
    const response = host.switchToHttp().getResponse<Response>();
    if (response.headersSent) {
      response.end();
      return;
    }
    const frontendUrl = this.configService.get<string>(
      'FRONTEND_URL',
      'https://emailops.unicorncommander.ai',
    );
    response.redirect(302, `${(frontendUrl || '').replace(/\/+$/, '')}/auth/no-workspace`);
  }
}
