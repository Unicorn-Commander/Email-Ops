import { isAgentPrincipal } from '../approvals/human-approval';

/**
 * Historical default for EMAIL_OPS_TRUSTED_COMPOSE_SOURCES. The human web
 * client depends on `email-ops-client`. Do not change this string.
 */
export const DEFAULT_TRUSTED_COMPOSE_SOURCES = 'email-ops-client,customer-ops';

/**
 * Who is asking to use a reserved first-party compose source.
 * Absent on a compose call means an in-process caller (legacy name-based trust).
 * Credential boundaries (REST, MCP, the scheduler) always set it.
 */
export type ComposeCaller =
  | { kind: 'human-web' }
  | { kind: 'federation'; actor: string }
  | { kind: 'agent' };

/** Same split as EmailService's historical trusted set. A missing value keeps the default. */
export function readTrustedComposeSources(
  raw: string | undefined = process.env.EMAIL_OPS_TRUSTED_COMPOSE_SOURCES,
): Set<string> {
  return new Set(
    (raw ?? DEFAULT_TRUSTED_COMPOSE_SOURCES)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/**
 * Classify a verified principal. A federation actor id wins so customer-ops can
 * keep its reserved source; every other agent marker (PAT, client credentials,
 * federation auth without an actor id) is an agent and cannot name one.
 */
export function composeCallerFromUser(user: object | null | undefined): ComposeCaller {
  if (!user) return { kind: 'human-web' };
  const identity = user as { __federationActor?: unknown };
  if (typeof identity.__federationActor === 'string' && identity.__federationActor.trim()) {
    return { kind: 'federation', actor: identity.__federationActor.trim() };
  }
  if (isAgentPrincipal(user as never)) return { kind: 'agent' };
  return { kind: 'human-web' };
}

/**
 * Whether this caller may use `agentKey` as a trusted unregistered source.
 * A key outside the trusted set is never granted here (the matrix still runs).
 * An omitted caller keeps the historical in-process grant for keys in the set.
 */
export function reservedSourceGranted(
  agentKey: string | null | undefined,
  trusted: ReadonlySet<string>,
  caller: ComposeCaller | undefined,
  humanWebSession: boolean,
): boolean {
  if (agentKey == null || !trusted.has(agentKey)) return false;
  if (caller === undefined) return true;
  if (caller.kind === 'human-web') return humanWebSession === true;
  if (caller.kind === 'federation') return caller.actor === agentKey;
  return false;
}

/**
 * Refusal message when a declared caller names a reserved source it does not own.
 * Null when there is no caller (legacy), the name is empty or not reserved, or
 * the caller is allowed to use it.
 */
export function reservedComposeRefusal(
  source: string | null | undefined,
  caller: ComposeCaller | undefined,
  humanWebSession: boolean,
  trusted: ReadonlySet<string>,
): string | null {
  if (!caller) return null;
  const name = typeof source === 'string' ? source.trim() : '';
  if (!name || !trusted.has(name)) return null;
  if (reservedSourceGranted(name, trusted, caller, humanWebSession)) return null;
  return (
    `reserved first-party compose source '${name}' may only be used by the human ` +
    'web session or the matching federation service'
  );
}
