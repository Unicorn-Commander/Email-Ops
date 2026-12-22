import { Request, Response } from 'express';
import {
  ConfigReader,
  MCP_PATH,
  PROTECTED_RESOURCE_PATH,
  resolvePublicOrigin,
} from './oauth-discovery.service';
import { MCP_OWN_SCOPE } from '../mcp-own-scope';

export const MCP_REALM = 'email-ops-mcp';

/**
 * MCP-401-TOKEN-HINT-1: the customer-facing line every 401 body from the MCP
 * endpoint carries, telling the caller (a person or their AI) where a token
 * comes from. The real menu path is Settings → Agent tokens (the card on the
 * /settings page: frontend/app/settings/page.tsx; the help page says the same).
 */
export const MCP_TOKEN_HINT =
  "Create a token in Email-Ops > Settings > Agent tokens, or sign in through your AI client's connector.";

/** True when the request carries a non-empty Bearer credential. */
export function hasBearerToken(request: Request): boolean {
  const value = request.headers?.authorization ?? (request.headers as any)?.Authorization;
  if (typeof value !== 'string') return false;
  const [scheme, token] = value.split(/\s+/, 2);
  return scheme?.toLowerCase() === 'bearer' && Boolean(token?.trim());
}

export function isMcpRequest(request: Request): boolean {
  const path =
    (typeof request.path === 'string' && request.path) ||
    request.originalUrl?.split('?', 1)[0] ||
    request.url?.split('?', 1)[0] ||
    '';
  return path === MCP_PATH || path === `${MCP_PATH}/`;
}

/**
 * Add the RFC 9728 challenge only to the MCP resource-server path. The body
 * remains Nest's generic 401 JSON; no presented credential is copied anywhere.
 */
export function setMcpUnauthorizedHeader(
  request: Request,
  response: Response,
  config?: ConfigReader,
  tokenPresented = hasBearerToken(request),
): void {
  if (!isMcpRequest(request)) return;

  const metadataUrl = `${resolvePublicOrigin(request, config)}${PROTECTED_RESOURCE_PATH}${MCP_PATH}`;
  const error = tokenPresented ? ', error="invalid_token"' : '';
  response.setHeader(
    'WWW-Authenticate',
    `Bearer realm="${MCP_REALM}", resource_metadata="${metadataUrl}"${error}`,
  );
}

/**
 * EO-OA1-OWN-SCOPE-1: the RFC 6750 challenge for a sign-in token that lacks
 * Email-Ops' own MCP scope in enforce mode: same 401 shape as the existing
 * challenge, with error="insufficient_scope" and the wanted scope named.
 */
export function setMcpMissingOwnScopeHeader(
  request: Request,
  response: Response,
  config?: ConfigReader,
): void {
  if (!isMcpRequest(request)) return;
  const metadataUrl = `${resolvePublicOrigin(request, config)}${PROTECTED_RESOURCE_PATH}${MCP_PATH}`;
  response.setHeader(
    'WWW-Authenticate',
    `Bearer realm="${MCP_REALM}", resource_metadata="${metadataUrl}", error="insufficient_scope", scope="${MCP_OWN_SCOPE}"`,
  );
}

/** Add the RFC 6750 insufficient-scope challenge for a signed-in user without Email-Ops access. */
export function setMcpInsufficientScopeHeader(
  request: Request,
  response: Response,
  config?: ConfigReader,
): void {
  if (isMcpRequest(request)) {
    const metadataUrl = `${resolvePublicOrigin(request, config)}${PROTECTED_RESOURCE_PATH}${MCP_PATH}`;
    response.setHeader(
      'WWW-Authenticate',
      `Bearer realm="${MCP_REALM}", resource_metadata="${metadataUrl}", error="insufficient_scope", error_description="no Email-Ops access"`,
    );
    return;
  }

  response.setHeader(
    'WWW-Authenticate',
    `Bearer realm="${MCP_REALM}", error="insufficient_scope", error_description="no Email-Ops access"`,
  );
}
