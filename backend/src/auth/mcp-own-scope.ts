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
 * Read EO_MCP_OWN_SCOPE_MODE at call time. The default is `off`: unset, blank
 * and unknown values ALL resolve to `off`, and an unknown value is warned
 * about ONCE per process (not once per request), the warning saying it uses
 * off. `log` and `enforce` work only when set to exactly that word (trimmed,
 * any letter case). In `off` the metadata is today's list and the door does
 * no scope test and writes no line.
 */
export function readMcpOwnScopeMode(
  get: (key: string) => string | undefined,
  warn?: (message: string) => void,
): McpOwnScopeMode {
  const raw = (get(MCP_OWN_SCOPE_MODE_KEY) || '').trim().toLowerCase();
  if (raw === '' || raw === 'off') return 'off';
  if (raw === 'log' || raw === 'enforce') return raw;
  if (!unknownModeLogged) {
    unknownModeLogged = true;
    (warn || ((message: string) => console.warn(`[McpOwnScope] ${message}`)))(
      `Unknown ${MCP_OWN_SCOPE_MODE_KEY}=${JSON.stringify(raw)}; using off`,
    );
  }
  return 'off';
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
 * EO-OA1-OWN-SCOPE-1: a client-credentials (service-account) realm token
 * NEVER carries the own scope, so the MCP door skips the check for it. This
 * predicate is shared by all seven OA-1 halves, so it must be ONE rule:
 * EXACTLY a non-empty string `client_id` claim whose `preferred_username`
 * equals `service-account-` + that client id lower-cased (Keycloak
 * lower-cases usernames). Nothing else qualifies — no username-only match, no
 * `clientId` or `azp` fallback — and the exemption is never narrowed by an
 * app setting or client list.
 */
// CLFT-1217A-410 item 3: client_id claim AND preferred_username === "service-account-" + lower-cased client_id; nothing else qualifies.
export function isOa1ServiceAccountToken(payload: any): boolean {
  const clientId = payload?.client_id;
  if (typeof clientId !== 'string' || clientId.trim() === '') return false;
  const username = payload?.preferred_username;
  return typeof username === 'string' && username === `service-account-${clientId.toLowerCase()}`;
}

/**
 * EO-OA1-OWN-SCOPE-1: a token-exchange (RFC 8693) realm token — a non-empty
 * string `act.client_id` claim naming the actor client. This half already
 * exempted such tokens from the own-scope check, so the exemption stays; a
 * person's sign-in token carries no `act` claim, so this never matches one.
 */
// token exchange is granted per client by a realm admin, so it is not a self-serve shape
export function isOa1ExchangedToken(payload: any): boolean {
  const actClientId = payload?.act?.client_id;
  return typeof actClientId === 'string' && actClientId.trim() !== '';
}

export type McpOwnScopeTokenClass = 'person' | 'service' | 'exchanged';

/**
 * EO-OA1-OWN-SCOPE-1 (CLFT-1217A-410 item 3): the token class for the MCP
 * door's own-scope line. A non-empty `act.client_id` is an exchanged token;
 * the strict service-account predicate is a service token; anything else is
 * a person. The exemption (service or exchanged) is never narrowed by an app
 * setting or client list.
 */
export function mcpOwnScopeTokenClass(payload: any): McpOwnScopeTokenClass {
  if (isOa1ExchangedToken(payload)) return 'exchanged';
  if (isOa1ServiceAccountToken(payload)) return 'service';
  return 'person';
}
