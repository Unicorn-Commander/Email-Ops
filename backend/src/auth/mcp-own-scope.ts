import { UnauthorizedException } from '@nestjs/common';

/**
 * EO-OA1-OWN-SCOPE-1: the uchub realm's shared `mcp` client scope carries one
 * audience mapper per app (seven today), so every sign-in token that asks for
 * one app names all seven in `aud` and works at all of them. The realm now
 * carries one optional scope PER app; Email-Ops' own scope is `mcp-email-ops`
 * (email-ops audience mapper + uc_uid + entitlements only). This module owns
 * the mode flag and the claim helper; the metadata and the MCP door read the
 * flag at CALL time so an env change lands without a restart.
 */
export const MCP_OWN_SCOPE = 'mcp-email-ops';
export const MCP_OWN_SCOPE_MODE_KEY = 'EO_MCP_OWN_SCOPE_MODE';

export type McpOwnScopeMode = 'off' | 'log' | 'enforce';

let unknownModeLogged = false;

/**
 * Read EO_MCP_OWN_SCOPE_MODE at call time. Default `log`; an unknown value is
 * treated as `log` and warned about ONCE per process (not once per request).
 */
export function readMcpOwnScopeMode(
  get: (key: string) => string | undefined,
  warn?: (message: string) => void,
): McpOwnScopeMode {
  const raw = (get(MCP_OWN_SCOPE_MODE_KEY) || '').trim().toLowerCase();
  if (raw === '' || raw === 'log') return 'log';
  if (raw === 'off' || raw === 'enforce') return raw;
  if (!unknownModeLogged) {
    unknownModeLogged = true;
    (warn || ((message: string) => console.warn(`[McpOwnScope] ${message}`)))(
      `Unknown ${MCP_OWN_SCOPE_MODE_KEY}=${JSON.stringify(raw)}; treating as "log"`,
    );
  }
  return 'log';
}

/** True when a space-separated OAuth `scope` claim contains `scope`. */
export function scopeClaimHas(scopeClaim: unknown, scope: string): boolean {
  if (typeof scopeClaim !== 'string') return false;
  return scopeClaim.split(/\s+/).includes(scope);
}

/**
 * scopes_supported served by the RFC 9728 metadata per mode:
 * off = today's list; log adds the own scope but KEEPS `mcp` so already
 * connected clients keep working; enforce advertises only the own scope.
 */
export function mcpScopesSupportedForMode(mode: McpOwnScopeMode): string[] {
  const base = ['openid', 'profile', 'email', 'offline_access'];
  if (mode === 'off') return [...base, 'mcp'];
  if (mode === 'enforce') return [...base, MCP_OWN_SCOPE];
  return [...base, MCP_OWN_SCOPE, 'mcp'];
}

/** 401 raised by the MCP door when a realm sign-in token lacks the own scope in enforce mode. */
export class McpMissingOwnScopeException extends UnauthorizedException {
  constructor() {
    super(`Token is missing the ${MCP_OWN_SCOPE} scope`);
  }
}

/**
 * EO-OA1-OWN-SCOPE-1 (CLFT-1217A-407 item 5): a client-credentials
 * (service-account) realm token NEVER carries the own scope, so the MCP door
 * must skip the check for it — no refusal, no log line, in every mode. The
 * marker is a non-empty string `client_id` claim (or its `clientId` /
 * `act.client_id` app-to-app variants) or a `service-account-*`
 * preferred_username, which Keycloak gives every service account. A person's
 * sign-in token carries neither, so this never matches one.
 */
export function isServiceAccountRealmToken(payload: any): boolean {
  const pick = (raw: unknown): string | null =>
    typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  if (pick(payload?.client_id) ?? pick(payload?.clientId)) return true;
  if (pick(payload?.act?.client_id)) return true;
  const username = pick(payload?.preferred_username);
  return username?.startsWith('service-account-') ?? false;
}
