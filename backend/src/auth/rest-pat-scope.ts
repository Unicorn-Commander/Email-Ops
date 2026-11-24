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
 *   members, invites,
 *   settings,
 *   provisioning
 *   other known routes read -> mail:read           write -> mail:write
 *   anything else      null (deny: the guard refuses the PAT)
 *
 * A read is GET/HEAD/OPTIONS; every other method is a write.
 *
 * EO171-R2-1: Express matches routes case-insensitively and ignores a
 * trailing slash, so the path is normalised (decoded, lower-cased, `//`
 * collapsed, trailing slash dropped) BEFORE the lookup. A route this map does
 * not know is refused (deny by default) instead of falling to a write scope.
 *
 * EO171-R3-1: the guard reads the MATCHED route pattern (request.route.path)
 * when Express has one, so the lookup sees the controller the router chose.
 * A raw path with an encoded or literal slash/backslash inside a segment is
 * refused outright.
 */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Top-level REST controllers a PAT may reach (after the API prefix). */
const TOP_LEVEL = new Set([
  'approvals',
  'assistant',
  'auth',
  'connected-accounts',
  'home-summary',
  'invites',
  'lists',
  'provisioning',
  'workspaces',
]);

/** Controllers mounted under `workspaces/:workspaceId/`. */
const WORKSPACE_CHILDREN = new Set([
  'agent-activity',
  'agent-controls',
  'agent-inbox',
  'agent-metrics',
  'agents',
  'assistant',
  'calendar',
  'email-health',
  'external-imap',
  'invites',
  'mail',
  'mail-domains',
  'mailboxes',
  'members',
  'provisioning-policy',
  'provisioning-requests',
  'settings',
  'spaces',
  'standing-approvals',
  'suppressions',
  'trusted-correspondents',
  'ui-commands',
]);

/** Admin-owned children of a workspace: a write needs admin:provision. */
const WORKSPACE_ADMIN_CHILDREN = new Set(['members', 'invites', 'settings']);

/**
 * Canonical form of a request path for the scope lookup: query dropped,
 * percent-decoding applied (until stable, so a double-encoded segment cannot
 * hide), lower-cased, `//` collapsed, trailing slash removed. Returns null
 * for a path that does not decode.
 */
export function normaliseRestPath(path: string): string | null {
  const raw = (path || '').split('?', 1)[0];
  // EO171-R3-1: a literal backslash is refused, and each segment is decoded on
  // its own. Express keeps `ws1%2Fmail` as ONE `:workspaceId` segment, so a
  // decoded slash or backslash inside a segment would shift the controller
  // position this map reads. Such a path is refused, never re-split.
  if (raw.includes('\\')) return null;
  const segs: string[] = [];
  for (const seg of raw.split('/')) {
    let s = seg;
    for (let i = 0; i < 3; i += 1) {
      let next: string;
      try {
        next = decodeURIComponent(s);
      } catch {
        return null;
      }
      if (next === s) break;
      s = next;
    }
    if (s.includes('/') || s.includes('\\') || /%(2f|5c)/i.test(s)) return null;
    segs.push(s.toLowerCase());
  }
  let p = segs.join('/').replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  if (!p.startsWith('/')) p = `/${p}`;
  return p;
}

export function restRequiredScope(method: string, path: string): PatScope | null {
  const read = READ_METHODS.has((method || '').toUpperCase());
  const normal = normaliseRestPath(path);
  if (normal === null) return null;
  // Strip the global API prefix (`api/v1` by default).
  const segs = normal
    .replace(/^\/api(\/v\d+)?(?=\/|$)/, '')
    .split('/')
    .filter(Boolean);
  if (segs.length === 0 || segs.some((s) => s === '.' || s === '..')) return null;
  const [top] = segs;
  if (!TOP_LEVEL.has(top)) return null;

  const admin = read ? 'mail:read' : 'admin:provision';
  if (top === 'workspaces') {
    // POST /workspaces (create) and PATCH /workspaces/:id (rename).
    if (segs.length <= 2) return admin;
    const child = segs[2];
    if (!WORKSPACE_CHILDREN.has(child)) return null;
    if (child === 'agent-inbox') return read ? 'agent-inbox:read' : 'agent-inbox:approve';
    if (child === 'ui-commands') return 'ui:control';
    if (WORKSPACE_ADMIN_CHILDREN.has(child)) return admin;
    return read ? 'mail:read' : 'mail:write';
  }
  if (top === 'provisioning' || top === 'invites') return admin;
  if (top === 'auth' && segs[1] === 'pats') return admin;
  return read ? 'mail:read' : 'mail:write';
}
