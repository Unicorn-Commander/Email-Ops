import {
  cachedOrgEntitlementForSubject,
  emailOpsEntitlementFeatureKey,
  emailOpsEntitlementsEnabled,
  OrgEntitlement,
  OrgEntitlementsEnvGetter,
  resolveOrgEntitlement,
} from '../auth/org-entitlements.client';
import { entitlementsOf, WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { normalizeSku, SKU_CUSTOMER_OPS, SKU_EMAIL_OPS } from '../email/entitlement';
import { SKU_EMAIL_OPS_MAILBOX } from './entitlement';

/** Numeric Ops-Center feature carrying the separately purchased James quota. */
export const EMAIL_OPS_MAILBOXES_FEATURE_KEY = 'email_ops_mailboxes';

/** Keep the derived-org cache short enough for a billing change to take effect. */
export const EFFECTIVE_ENTITLEMENTS_CACHE_TTL_MS = 5 * 60_000;

export interface EffectiveEntitlements {
  /** Canonical token SKUs plus the SKUs derived from the verified org snapshot. */
  entitlements: string[];
  /** Null means Ops-Center did not provide a numeric hosted-mailbox feature. */
  mailboxLimit: number | null;
  orgId: string | null;
}

export type EntitlementPrincipal = Partial<WithWorkspaceClaim> & {
  __entitlementBearer?: string | null;
  __patAuth?: unknown;
  __isFederationActor?: boolean;
  __isFederationAuth?: boolean;
  __orgClaim?: string | null;
};

export interface EffectiveEntitlementsOptions {
  /** Test seam or a caller that already has the verified realm bearer. */
  accessToken?: string;
  /** Current James/Stalwart mailbox count for the mailbox SKU decision. */
  currentHostedMailboxes?: number;
  getEnv?: OrgEntitlementsEnvGetter;
  now?: () => number;
  resolveOrgEntitlement?: typeof resolveOrgEntitlement;
  cachedOrgEntitlementForSubject?: typeof cachedOrgEntitlementForSubject;
}

interface CachedOrgSnapshot {
  snapshot: OrgEntitlement | null;
  expiresAt: number;
}

const effectiveCache = new Map<string, CachedOrgSnapshot>();

function normalizedFeatureKey(value: string): string {
  return value.trim().toLowerCase().replace(/-/g, '_');
}

function hasEmailOpsAccessFeature(
  entitlements: readonly string[],
  getEnv: OrgEntitlementsEnvGetter,
): boolean {
  const configured = normalizedFeatureKey(emailOpsEntitlementFeatureKey(getEnv));
  const accepted = new Set(
    [
      configured,
      'email_ops_access',
      'email_ops',
      'emailopsaccess',
      'emailops',
      'email-ops',
      'mail',
    ].map(normalizedFeatureKey),
  );
  return entitlements.some((entry) => accepted.has(normalizedFeatureKey(entry)));
}

/**
 * Parse the numeric feature form emitted by the current entitlements API seam.
 * Ops-Center currently returns feature keys as strings; a purchased count is
 * represented as `email_ops_mailboxes:<n>` (also accept `=`, `_`, or `-` for
 * compatibility with admin grants). A bare feature is deliberately ignored:
 * mailbox capacity must be numeric and never defaults open.
 */
export function mailboxLimitFromEntitlements(entitlements: readonly string[]): number | null {
  const prefix = normalizedFeatureKey(EMAIL_OPS_MAILBOXES_FEATURE_KEY);
  let limit: number | null = null;
  for (const entry of entitlements) {
    const normalized = normalizedFeatureKey(entry);
    const match = normalized.match(new RegExp(`^${prefix}(?::|=|_)(\\d+)$`));
    if (!match) continue;
    const parsed = Number(match[1]);
    if (!Number.isSafeInteger(parsed) || parsed < 0) continue;
    limit = limit === null ? parsed : Math.max(limit, parsed);
  }
  return limit;
}

function subjectOf(user: EntitlementPrincipal): string | undefined {
  const candidate = user.keycloakId ?? user.__ucUid;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
}

function isNonHumanCredential(user: EntitlementPrincipal): boolean {
  return Boolean(user.__patAuth || user.__isFederationActor || user.__isFederationAuth);
}

function cacheKey(subject: string, workspaceId?: string): string {
  return `${subject}:${workspaceId?.trim() ?? ''}`;
}

function cachedSnapshot(key: string | null, nowMs: number): OrgEntitlement | null | undefined {
  if (!key) return undefined;
  const cached = effectiveCache.get(key);
  if (!cached || cached.expiresAt <= nowMs) {
    if (cached) effectiveCache.delete(key);
    return undefined;
  }
  return cached.snapshot;
}

function storeSnapshot(key: string | null, snapshot: OrgEntitlement | null, nowMs: number): void {
  if (!key) return;
  effectiveCache.set(key, {
    snapshot,
    expiresAt: nowMs + EFFECTIVE_ENTITLEMENTS_CACHE_TTL_MS,
  });
}

function claimSkus(user: EntitlementPrincipal): Set<string> {
  return new Set(
    entitlementsOf(user)
      .map(normalizeSku)
      .filter((entry) => entry.length > 0),
  );
}

/**
 * Resolve token claims plus the caller's verified Ops-Center org features.
 *
 * No token claim, missing cache, malformed response, and endpoint failure all
 * retain the claim-only set. PATs and federation actors never consult the org
 * endpoint because they do not carry a human org context.
 */
export async function resolveEffectiveEntitlements(
  user: EntitlementPrincipal,
  workspaceId?: string,
  options: EffectiveEntitlementsOptions = {},
): Promise<EffectiveEntitlements> {
  return (await resolveWithSnapshot(user, workspaceId, options)).effective;
}

/** The stored org entitlement row a workspace carries (AUD-EO-4). */
export interface StoredOrgEntitlementRow {
  opsCenterOrgId: string | null;
  entitlementCache: unknown;
}

/** Reads a workspace's stored org entitlement row (MembershipService in prod). */
export interface StoredEntitlementReader {
  storedOrgEntitlements(workspaceId: string): Promise<StoredOrgEntitlementRow | null>;
}

/** The JSON shape persisted on `Workspace.entitlementCache` at sign-in. */
export interface StoredOrgEntitlementSnapshot {
  orgId: string;
  entitlements: string[];
  syncedAt: string;
}

/** Build the row value persisted for a verified Ops-Center org snapshot. */
export function storedSnapshotOf(
  snapshot: Pick<OrgEntitlement, 'orgId' | 'entitlements'>,
  now: () => number = Date.now,
): StoredOrgEntitlementSnapshot {
  return {
    orgId: snapshot.orgId,
    entitlements: [...snapshot.entitlements],
    syncedAt: new Date(now()).toISOString(),
  };
}

/**
 * The stored feature list, or null when the row is missing, malformed, or was
 * written for a different org than the one the workspace is mapped to.
 */
function storedFeatures(row: StoredOrgEntitlementRow | null): string[] | null {
  const orgId = row?.opsCenterOrgId?.trim();
  if (!orgId) return null;
  const cache = row?.entitlementCache as Partial<StoredOrgEntitlementSnapshot> | null | undefined;
  if (!cache || typeof cache !== 'object') return null;
  if (typeof cache.orgId !== 'string' || cache.orgId.trim() !== orgId) return null;
  if (!Array.isArray(cache.entitlements)) return null;
  if (!cache.entitlements.every((entry) => typeof entry === 'string')) return null;
  return cache.entitlements;
}

function hasCustomerOpsFeature(entitlements: readonly string[]): boolean {
  return entitlements.some((entry) => {
    const key = normalizedFeatureKey(entry);
    return (
      normalizeSku(key.replace(/_/g, '-')) === SKU_CUSTOMER_OPS ||
      key === 'customer_ops_access' ||
      key === 'customeropsaccess'
    );
  });
}

/**
 * AUD-EO-4: the entitlement set for the COMPOSE / APPROVE-SEND gates.
 *
 * With Ops-Center org entitlements enabled, the workspace's STORED org row
 * (`Workspace.entitlementCache`, written at sign-in from the verified org
 * snapshot) is the only source of `email-ops` and `customer-ops`:
 *  - a token claim can never grant either SKU;
 *  - an entitled stored row grants them even when the token has no claim
 *    (the cookie session path carries none);
 *  - a missing / malformed row, a row for a different org than the
 *    workspace's `opsCenterOrgId`, or a failed read grants neither.
 * A federation actor gets the row's SKUs only when its verified `org_id`
 * equals the workspace's `opsCenterOrgId` (AUD-EO-5).
 * With the feature off there is no org system of record and the token claims
 * decide, exactly as before.
 */
export async function resolveComposeEntitlements(
  user: EntitlementPrincipal,
  workspaceId: string | undefined,
  store: StoredEntitlementReader | undefined,
  options: Pick<EffectiveEntitlementsOptions, 'getEnv'> = {},
): Promise<string[]> {
  const claims = claimSkus(user);
  const getEnv = options.getEnv ?? ((key: string) => process.env[key]);
  if (!emailOpsEntitlementsEnabled(getEnv)) {
    return [...claims];
  }
  let row: StoredOrgEntitlementRow | null = null;
  const id = workspaceId?.trim();
  if (id && store && typeof store.storedOrgEntitlements === 'function') {
    try {
      row = await store.storedOrgEntitlements(id);
    } catch {
      row = null; // a read failure grants nothing
    }
  }
  let features = storedFeatures(row);
  // AUD-EO-5: a verified federation actor (Customer-Ops) reads the same row,
  // but only for a workspace mapped to the org its token names. No org claim,
  // or a different org, grants nothing.
  if (user.__isFederationActor) {
    const orgClaim = typeof user.__orgClaim === 'string' ? user.__orgClaim.trim() : '';
    if (!orgClaim || orgClaim !== row?.opsCenterOrgId?.trim()) features = null;
  }
  const out = [...claims].filter((sku) => sku !== SKU_EMAIL_OPS && sku !== SKU_CUSTOMER_OPS);
  if (features && hasEmailOpsAccessFeature(features, getEnv)) out.push(SKU_EMAIL_OPS);
  if (features && hasCustomerOpsFeature(features)) out.push(SKU_CUSTOMER_OPS);
  return out;
}

async function resolveWithSnapshot(
  user: EntitlementPrincipal,
  workspaceId: string | undefined,
  options: EffectiveEntitlementsOptions,
): Promise<{ effective: EffectiveEntitlements; snapshot: OrgEntitlement | null }> {
  const claims = claimSkus(user);
  const getEnv = options.getEnv ?? ((key: string) => process.env[key]);
  const now = options.now ?? Date.now;
  const currentHostedMailboxes = Math.max(0, options.currentHostedMailboxes ?? 0);

  if (!emailOpsEntitlementsEnabled(getEnv) || isNonHumanCredential(user)) {
    return {
      effective: { entitlements: [...claims], mailboxLimit: null, orgId: null },
      snapshot: null,
    };
  }

  const subject = subjectOf(user);
  const key = subject ? cacheKey(subject, workspaceId) : null;
  const nowMs = now();
  let snapshot = cachedSnapshot(key, nowMs);

  if (snapshot === undefined && subject) {
    const accessToken =
      options.accessToken ??
      (typeof user.__entitlementBearer === 'string' ? user.__entitlementBearer : undefined);
    if (accessToken?.trim()) {
      const resolve = options.resolveOrgEntitlement ?? resolveOrgEntitlement;
      try {
        snapshot = await resolve(accessToken, {
          subject,
          cache: true,
          requireFeature: false,
          getEnv,
          now,
        });
      } catch {
        // A resolver/client outage must never turn a claim-only caller into an
        // entitled caller. Keep the token claims and fail closed.
        snapshot = null;
      }
    } else {
      const readCached = options.cachedOrgEntitlementForSubject ?? cachedOrgEntitlementForSubject;
      snapshot = readCached(subject, now);
    }
    storeSnapshot(key, snapshot ?? null, nowMs);
  }

  const effective = new Set(claims);
  const mailboxLimit = snapshot ? mailboxLimitFromEntitlements(snapshot.entitlements) : null;
  if (snapshot && hasEmailOpsAccessFeature(snapshot.entitlements, getEnv)) {
    effective.add(SKU_EMAIL_OPS);
  }
  if (mailboxLimit !== null && currentHostedMailboxes < mailboxLimit) {
    effective.add(SKU_EMAIL_OPS_MAILBOX);
  }

  return {
    effective: {
      entitlements: [...effective],
      mailboxLimit,
      orgId: snapshot?.orgId ?? null,
    },
    snapshot: snapshot ?? null,
  };
}

/** Convenience form for callers that only need the SKU array. */
export async function resolveEffectiveSkus(
  user: EntitlementPrincipal,
  workspaceId?: string,
  options: EffectiveEntitlementsOptions = {},
): Promise<string[]> {
  return (await resolveEffectiveEntitlements(user, workspaceId, options)).entitlements;
}

/** Test seam; the cache contains no bearer token. */
export function clearEffectiveEntitlementsCacheForTests(): void {
  effectiveCache.clear();
}
