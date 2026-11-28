import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { checkPat, PatRecord } from './pat-scope';
import { legacyPatRefusal } from './pat.service';

/**
 * REST route -> PAT scope policy (EO-PATSCOPE-1b).
 *
 * A personal access token reaching a REST route (anything but /mcp) is held to
 * the scope(s) below, using the same vocabulary and the same checkPat gate as
 * the MCP dispatch choke point (mcp/mcp-scopes.ts). First matching rule wins;
 * a route with no rule is REFUSED (fail closed), so a newly added controller is
 * unreachable by PAT until someone decides what it costs. Routes that change who
 * has access are not here at all: they carry @HumanSessionOnly().
 *
 * "Send" costs `agent-inbox:approve` here, exactly as compose_email(mode=send)
 * and schedule_send do over MCP; there is no `mail:send` scope.
 * Browser / local-login JWT callers never reach this file.
 */
export const PAT_ROUTE_NOT_SCOPED = 'PAT_ROUTE_NOT_SCOPED';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
interface Rule {
  methods: Method[];
  /** Matched against the path with the API prefix and workspace segment shape. */
  path: RegExp;
  /** The token must hold ALL of these. */
  scopes: string[];
}

const S = '[^/]+';
const W = `workspaces/${S}`;
const READ: Method[] = ['GET'];
const WRITE: Method[] = ['POST', 'PUT', 'PATCH', 'DELETE'];
const rx = (tail: string) => new RegExp(`^${tail}$`);

export const PAT_REST_RULES: Rule[] = [
  // identity + workspace discovery (reads)
  { methods: READ, path: rx('auth/(me|profile|me/workspaces)'), scopes: ['mail:read'] },
  {
    methods: READ,
    path: rx(`workspaces(/${S}/(settings|members|members/${S}/removal))?`),
    scopes: ['mail:read'],
  },

  // sending: compose and scheduled sends put mail on the wire
  {
    methods: ['POST'],
    path: rx(`${W}/mail/${S}/(compose|scheduled-sends)`),
    scopes: ['agent-inbox:approve'],
  },
  // mail, snooze, scheduling, triage (sender policies, disposition)
  { methods: READ, path: new RegExp(`^${W}/mail(/.*)?$`), scopes: ['mail:read'] },
  { methods: WRITE, path: new RegExp(`^${W}/mail/.*$`), scopes: ['mail:write'] },

  // mailboxes: rules, signatures, vacation, contacts
  { methods: READ, path: rx(`${W}/mailboxes`), scopes: ['mail:read'] },
  {
    methods: READ,
    path: rx(`${W}/mailboxes/${S}(/(signatures|vacation|contacts|rules))?`),
    scopes: ['mail:read'],
  },
  {
    methods: WRITE,
    path: rx(`${W}/mailboxes/${S}/(signatures(/${S}(/default)?)?|rules(/${S})?)`),
    scopes: ['mail:write'],
  },
  // The vacation auto-responder puts mail on the wire: it costs what sending costs.
  {
    methods: ['PUT'],
    path: rx(`${W}/mailboxes/${S}/vacation`),
    scopes: ['agent-inbox:approve'],
  },
  {
    methods: ['POST', 'PATCH'],
    path: rx(`${W}/mailboxes(/connected|/${S})?`),
    scopes: ['admin:provision'],
  },

  // agents + spaces (read-only over PAT; administration is not delegable)
  {
    methods: READ,
    path: rx(`${W}/agents(/mailboxes|/${S}|/${S}/mailbox)?`),
    scopes: ['mail:read'],
  },
  { methods: READ, path: rx(`${W}/spaces`), scopes: ['mail:read'] },

  // calendar
  {
    methods: READ,
    path: rx(`${W}/calendar/(account|calendars|calendars/${S}|events|free-busy|find-free-time)`),
    scopes: ['mail:read'],
  },
  {
    methods: WRITE,
    path: rx(`${W}/calendar/(calendars(/${S})?|events(/${S})?)`),
    scopes: ['mail:write'],
  },

  // agent inbox, send kits, standing approvals
  {
    methods: ['POST'],
    path: rx(`${W}/agent-inbox/send-kits`),
    scopes: ['mail:write'],
  },
  { methods: READ, path: new RegExp(`^${W}/agent-inbox(/.*)?$`), scopes: ['agent-inbox:read'] },
  {
    // Send-kit extend / re-propose / return are human-only handlers: not listed.
    methods: ['POST'],
    path: rx(
      `${W}/agent-inbox/(send-kits/approve|send-kits/${S}/(approve|reject)|bulk-approve|${S}/(approve|reject))`,
    ),
    scopes: ['agent-inbox:approve'],
  },
  { methods: READ, path: rx(`${W}/standing-approvals`), scopes: ['agent-inbox:read'] },
  {
    methods: ['POST'],
    path: rx(`${W}/standing-approvals(/${S}/(approve|revoke))?`),
    scopes: ['agent-inbox:approve'],
  },

  // trusted correspondents + suppressions
  { methods: READ, path: rx(`${W}/(trusted-correspondents|suppressions)`), scopes: ['mail:read'] },
  {
    methods: WRITE,
    path: rx(`${W}/trusted-correspondents(/${S})?`),
    scopes: ['mail:write'],
  },
  // DELETE suppressions/:id is human-only (@HumanSessionOnly); create is a write.
  { methods: ['POST'], path: rx(`${W}/suppressions`), scopes: ['mail:write'] },
  { methods: ['POST'], path: rx(`${W}/suppressions/sweep-bounces`), scopes: ['mail:write'] },

  // health, activity, metrics (reads)
  {
    methods: READ,
    path: rx(`${W}/(email-health|agent-controls|agent-activity|agent-metrics)`),
    scopes: ['mail:read'],
  },

  // mail domains
  { methods: READ, path: rx(`${W}/mail-domains(/${S})?`), scopes: ['mail:read'] },
  {
    methods: ['POST', 'DELETE'],
    path: rx(`${W}/mail-domains/${S}(/verification(/check)?)?`),
    scopes: ['admin:provision'],
  },

  // UI control
  { methods: READ, path: rx(`${W}/ui-commands`), scopes: ['ui:control'] },

  // connected accounts + cleaner
  { methods: READ, path: rx('connected-accounts'), scopes: ['mail:read'] },
  {
    methods: ['GET', 'POST'],
    path: rx(
      `connected-accounts/${S}/(stats|analyze|organize|unsubscribe|undo|cleanup/(plan|execute|activity|${S}/restore|${S}/archive-download))`,
    ),
    scopes: ['cleaner:run'],
  },
];

/** Strip the global API prefix, query and slashes: '/api/v1/a/b/' -> 'a/b'. */
export function normalizeRestPath(path: string, apiPrefix = 'api/v1'): string {
  let p = (path ?? '').split('?')[0].replace(/^\/+/, '');
  const prefix = apiPrefix.replace(/^\/+|\/+$/g, '');
  if (prefix && (p === prefix || p.startsWith(`${prefix}/`))) p = p.slice(prefix.length);
  return p.replace(/^\/+|\/+$/g, '');
}

/** Scopes a PAT needs for this REST call, or null when no rule covers it. */
export function requiredRestScopes(
  method: string,
  path: string,
  apiPrefix?: string,
): string[] | null {
  const m = (method ?? '').toUpperCase() as Method;
  const p = normalizeRestPath(path, apiPrefix);
  const rule = PAT_REST_RULES.find((r) => r.methods.includes(m) && r.path.test(p));
  return rule ? rule.scopes : null;
}

/**
 * EO-TOK-3: a legacy token (no expiry, or not bound to one workspace) is a
 * 401 with the reason and the fix. The auth guard calls this for every PAT
 * (REST and MCP) before any scope check; enforcePatRestScope calls it too, so
 * the REST scope path can never admit a legacy token on its own.
 */
export function assertPatNotLegacy(pat: {
  expiresAt: string | null;
  workspaceId?: string | null;
}): void {
  const legacy = legacyPatRefusal(pat);
  if (legacy) {
    throw new UnauthorizedException({
      statusCode: 401,
      error: 'Unauthorized',
      reason: 'legacy-token',
      message: legacy,
    });
  }
}

/** Throws 401 legacy-token / 403 PAT_ROUTE_NOT_SCOPED / 403 missing-scope / 401 expired|revoked. */
export function enforcePatRestScope(
  pat: PatRecord,
  method: string,
  path: string,
  apiPrefix?: string,
  nowIso = new Date().toISOString(),
): void {
  assertPatNotLegacy(pat);
  const required = requiredRestScopes(method, path, apiPrefix);
  if (!required) {
    throw new ForbiddenException({
      statusCode: 403,
      error: 'Forbidden',
      code: PAT_ROUTE_NOT_SCOPED,
      message: 'Personal access tokens cannot call this route; use a signed-in user session.',
    });
  }
  for (const scope of required) {
    const decision = checkPat(pat, scope, nowIso);
    if (decision.ok) continue;
    if (decision.reason === 'missing-scope') {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        reason: decision.reason,
        message: `Personal access token requires scope ${scope}`,
      });
    }
    throw new UnauthorizedException({
      statusCode: 401,
      error: 'Unauthorized',
      reason: decision.reason,
      message: `Personal access token ${decision.reason}`,
    });
  }
}
