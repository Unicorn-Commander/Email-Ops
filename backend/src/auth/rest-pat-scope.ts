import { PatScope } from './pat-scope';

/**
 * EO-TOK-1: the scope a personal access token must hold to call a REST route.
 *
 * MCP tools declare their scope at dispatch (mcp/mcp-scopes.ts); REST routes
 * had no check at all, so a `mail:read` PAT could write over REST. This maps
 * every non-MCP request to ONE required scope from its method and path:
 *
 *   agent inbox        read -> agent-inbox:read   write -> agent-inbox:approve
 *   ui commands        any  -> ui:control
 *   PATs, workspaces,  read -> mail:read           write -> admin:provision
 *   provisioning
 *   everything else    read -> mail:read           write -> mail:write
 *
 * A read is GET/HEAD/OPTIONS; every other method is a write. Unknown routes
 * fall into the strict default, so a new write route is never PAT-open.
 */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function restRequiredScope(method: string, path: string): PatScope {
  const read = READ_METHODS.has((method || '').toUpperCase());
  const p = (path || '').split('?', 1)[0];
  if (/\/agent-inbox(\/|$)/.test(p)) return read ? 'agent-inbox:read' : 'agent-inbox:approve';
  if (/\/ui-commands(\/|$)/.test(p)) return 'ui:control';
  if (!read && /\/(auth\/pats|provisioning|workspaces\/[^/]+\/members|invites)(\/|$)/.test(p)) {
    return 'admin:provision';
  }
  if (!read && /\/workspaces\/?$/.test(p)) return 'admin:provision';
  return read ? 'mail:read' : 'mail:write';
}
