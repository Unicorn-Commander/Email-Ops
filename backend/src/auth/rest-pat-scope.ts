import { PatScope } from './pat-scope';

/**
 * EO-TOK-1: the scope a personal access token must hold to call a REST route.
 *
 * MCP tools declare their scope at dispatch (mcp/mcp-scopes.ts); REST routes
 * had no check at all, so a `mail:read` PAT could write over REST. This maps
 * every non-MCP request to ONE required scope from its method and path.
 *
 * EO171-R3-2: a REST route needs the SAME scope as its MCP twin (the tool in
 * mcp/mcp-scopes.ts that does the same thing). The first matching rule in
 * REST_SCOPE_RULES wins; `*` is one segment, `**` is any rest. A known
 * controller with no rule of its own needs mail:read / mail:write. A route
 * outside the known controllers is null (deny: the guard refuses the PAT).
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

type Rule = {
  /** Segments after the API prefix; `*` = one segment, `**` = the rest (or none). */
  pattern: string;
  read: PatScope;
  write: PatScope;
};

const ADMIN = { read: 'mail:read', write: 'admin:provision' } as const;
const INBOX = { read: 'agent-inbox:read', write: 'agent-inbox:approve' } as const;
const CLEANER = { read: 'cleaner:run', write: 'cleaner:run' } as const;

/**
 * Route -> scope, first match wins. The MCP twin of each rule is named so a
 * reviewer can check the two stay equal.
 */
export const REST_SCOPE_RULES: readonly Rule[] = [
  // Workspace create / rename / settings / members / grants / invites.
  { pattern: 'workspaces', ...ADMIN },
  { pattern: 'workspaces/*', ...ADMIN },
  { pattern: 'workspaces/*/settings/**', ...ADMIN },
  { pattern: 'workspaces/*/members/**', ...ADMIN },
  { pattern: 'workspaces/*/invites/**', ...ADMIN },
  // propose_send_kit: mail:write; list_send_kits: agent-inbox:read.
  { pattern: 'workspaces/*/agent-inbox/send-kits', read: 'agent-inbox:read', write: 'mail:write' },
  // list/approve/reject/bulk agent inbox, approve/reject/return send kits.
  { pattern: 'workspaces/*/agent-inbox/**', ...INBOX },
  // list/request/approve/revoke_standing_approval.
  { pattern: 'workspaces/*/standing-approvals/**', ...INBOX },
  { pattern: 'workspaces/*/ui-commands/**', read: 'ui:control', write: 'ui:control' },
  // provision_agent, pause_agent, resume_agent (and agent update / bind).
  { pattern: 'workspaces/*/agents/**', ...ADMIN },
  // The agent kill switch.
  { pattern: 'workspaces/*/agent-controls/**', ...ADMIN },
  // create/update/delete_mail_rule; signatures and vacation are mail writes.
  { pattern: 'workspaces/*/mailboxes/*/rules/**', read: 'mail:read', write: 'mail:write' },
  { pattern: 'workspaces/*/mailboxes/*/signatures/**', read: 'mail:read', write: 'mail:write' },
  { pattern: 'workspaces/*/mailboxes/*/vacation', read: 'mail:read', write: 'mail:write' },
  // provision_mailbox, remove_mailbox_engine, set_mailbox_quota, app password.
  { pattern: 'workspaces/*/mailboxes/**', ...ADMIN },
  // ensure_mail_domain, remove_mail_domain.
  { pattern: 'workspaces/*/mail-domains/**', ...ADMIN },
  { pattern: 'workspaces/*/provisioning-policy/**', ...ADMIN },
  { pattern: 'workspaces/*/provisioning-requests/**', ...ADMIN },
  // schedule_send: agent-inbox:approve; cancel_scheduled_send: mail:write.
  {
    pattern: 'workspaces/*/mail/*/scheduled-sends',
    read: 'mail:read',
    write: 'agent-inbox:approve',
  },
  // get_inbox_stats, analyze_inbox, plan_cleanup, clean_*, organize_messages,
  // unsubscribe_sender, undo_batch.
  { pattern: 'connected-accounts/*/stats', ...CLEANER },
  { pattern: 'connected-accounts/*/analyze', ...CLEANER },
  { pattern: 'connected-accounts/*/cleanup/**', ...CLEANER },
  { pattern: 'connected-accounts/*/organize', ...CLEANER },
  { pattern: 'connected-accounts/*/unsubscribe', ...CLEANER },
  { pattern: 'connected-accounts/*/undo', ...CLEANER },
  { pattern: 'provisioning/**', ...ADMIN },
  { pattern: 'invites/**', ...ADMIN },
  { pattern: 'auth/pats/**', ...ADMIN },
];

function matches(pattern: string, segs: readonly string[]): boolean {
  const parts = pattern.split('/');
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] === '**') return true;
    if (i >= segs.length) return false;
    if (parts[i] !== '*' && parts[i] !== segs[i]) return false;
  }
  return parts.length === segs.length;
}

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

  if (top === 'workspaces' && segs.length > 2 && !WORKSPACE_CHILDREN.has(segs[2])) return null;
  const rule = REST_SCOPE_RULES.find((r) => matches(r.pattern, segs));
  if (rule) return read ? rule.read : rule.write;
  return read ? 'mail:read' : 'mail:write';
}
