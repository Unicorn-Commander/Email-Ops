import { Catch, ExceptionFilter, ExecutionContext, HttpException } from '@nestjs/common';
import { Request, Response } from 'express';
import { MCP_TOKEN_HINT, isMcpRequest } from '../auth/oauth-discovery/mcp-auth-header';

/**
 * MCP-401-TOKEN-HINT-1: every 401 the MCP endpoint (/api/v1/mcp) returns gets
 * ONE more line in its body — `token_hint`, where a token comes from — while
 * the status, the headers and the WWW-Authenticate / resource_metadata
 * challenge stay exactly as they are.
 *
 * Registered on McpController only (the single route it can touch), so no
 * other endpoint's 401 body changes. Any exception that is not a 401 on the
 * MCP path is written back exactly the way the default filter writes it. The
 * hint is added at response time (not at the throw sites) so every guard on
 * this route — PAT resolution, the JWT strategy, anything else — is covered
 * by this one choke point.
 */
@Catch(HttpException)
export class McpUnauthorizedHintFilter implements ExceptionFilter {
  catch(exception: HttpException, host: ExecutionContext): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();
    if (response.headersSent) {
      response.end();
      return;
    }

    const status = exception.getStatus();
    const raw = exception.getResponse();
    const body: Record<string, unknown> =
      typeof raw === 'object' && raw !== null
        ? { ...(raw as Record<string, unknown>) }
        : {
            statusCode: status,
            message: String(raw),
            ...(exception.errorCode !== undefined && { errorCode: exception.errorCode }),
          };
    if (status === 401 && isMcpRequest(request)) {
      body.token_hint = MCP_TOKEN_HINT;
    }
    response.status(status).json(body);
  }
}
