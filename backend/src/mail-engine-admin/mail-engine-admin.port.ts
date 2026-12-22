/**
 * MailEngineAdminPort — the PROVISIONING / control-plane seam for the sovereign
 * mail engine (Apache James today; Stalwart / others pluggable).
 *
 * Where the mail-engine DATA plane (StalwartPort) handles message + thread reads
 * and outbound sends, THIS port handles ADMINISTRATION: minting and removing the
 * real engine accounts / domains / quotas / aliases that sit behind Email-Ops'
 * MailboxAccount system-of-record. It is what turns `provisionMailbox` from a
 * registry write into an ACTUAL mailbox on the mail server — i.e. the
 * "agents manage the mail server" capability that motivates the James migration.
 *
 * The concrete impl (JamesAdminClient) drives Apache James' WebAdmin REST API.
 *
 * DEGRADE-CLEAN (binding, same discipline as StalwartPort): when no admin engine
 * is configured (`isConfigured()` false), every method is a safe no-op that
 * reports `provisioned:false` WITHOUT a network call and NEVER throws.
 * MailboxAccountsService then leaves the row in its honest REGISTERED state
 * instead of failing — so Email-Ops runs unchanged when no WebAdmin endpoint is
 * wired, and "lights up" (REGISTERED → PROVISIONED) the moment one is.
 */

/** The outcome of an engine admin mutation. Never throws; carries a reason. */
export interface EngineProvisionResult {
  /** True when the object was actually minted on (or already present in) the engine. */
  provisioned: boolean;
  /** A human reason when not provisioned (logged); null on success. */
  reason: string | null;
  /**
   * Set only by ensureAccount({ mustCreate: true }) when the engine already
   * held the login. The caller did NOT create it and must not adopt it: on the
   * shared engine it may be another workspace's live mailbox (AUD-EO-2).
   */
  existed?: boolean;
}

/** A domain the engine serves. */
export interface EngineDomainInfo {
  domain: string;
}

/** An account (mailbox login) the engine hosts. */
export interface EngineAccountInfo {
  address: string;
}

export abstract class MailEngineAdminPort {
  /**
   * Is an admin engine (e.g. James WebAdmin) configured at all? Pure / synchronous
   * so the service can branch before any I/O. When false, every method below is a
   * degrade-clean no-op.
   */
  abstract isConfigured(): boolean;

  /** Ensure `domain` exists on the engine (idempotent). */
  abstract ensureDomain(domain: string): Promise<EngineProvisionResult>;

  /** Remove `domain` from the engine (idempotent; the caller decides when this is safe). */
  abstract removeDomain(domain: string): Promise<EngineProvisionResult>;

  /**
   * The domains the engine serves. [] when NOT configured (degrade-clean);
   * throws ServiceUnavailableException when configured and the engine call
   * FAILED (EO-ERRMASK-FIX-1b) — a failed list is never an empty engine.
   */
  abstract listDomains(): Promise<EngineDomainInfo[]>;

  /**
   * Mint (or confirm) a real engine account for `address`: ensures the domain
   * exists, creates the login (with `password`, or a generated one when null and
   * auth is delegated to OIDC), grants the suite's JMAP primary principal
   * delegated access to the new account (the grant that makes the mailbox
   * READABLE by the data plane — a failed grant fails the provisioning, because
   * an ungranted mailbox is silently mis-bound), ensures the standard mailboxes,
   * and applies the size quota (5 GiB by default; explicit null opts out of
   * quota application). Idempotent — re-running a provisioned address is a
   * no-op that still reports `provisioned:true`.
   *
   * `mustCreate: true` (a fresh mailbox create) turns an already-existing login
   * into `{ provisioned: false, existed: true }` and stops before any delegation
   * grant, folder or quota change touches that account.
   */
  abstract ensureAccount(
    address: string,
    opts?: { password?: string | null; quotaBytes?: number | null; mustCreate?: boolean },
  ): Promise<EngineProvisionResult>;

  /**
   * Grant delegated engine access on `address` to `delegate` (the same grant
   * ensureAccount issues inline: without it the mailbox is HALF-BOUND, invisible
   * to the delegate's JMAP /session accounts map). Idempotent: an
   * "already granted" answer counts as success. A failed grant reports
   * `provisioned:false` (fail-closed for callers that gate on readability).
   * EO-ADOPT-ENGINE-ACCOUNT-1: factored out of ensureAccount byte-for-byte;
   * ensureAccount calls this and its behavior and failure strings are unchanged.
   */
  abstract grantJmapDelegation(address: string, delegate: string): Promise<EngineProvisionResult>;

  /**
   * Revoke `principal`'s delegated access on `address` (the exact inverse of
   * grantJmapDelegation). Idempotent: a "not found" answer counts as already
   * revoked (success). Any other failure fails CLOSED with the fixed error code
   * `JMAP_DELEGATION_REVOKE_FAILED` (never engine response body text), so a
   * caller never believes a stale delegation was removed when it was not.
   * EO-ADOPT-ENGINE-ACCOUNT-1: no production caller yet (the adoption release
   * path wires it later); revoke only when the principal differs from the
   * serving install's own principal, per the design.
   */
  abstract revokeJmapDelegation(address: string, principal: string): Promise<EngineProvisionResult>;

  /**
   * Force-overwrite the login password of an EXISTING account. Distinct from
   * ensureAccount, which does NOT change the password of an account that already
   * exists (Apache James 409s a plain `PUT /users/{addr}` on an existing user and
   * leaves the password untouched — so a reset requires `?force`). This is the
   * app-password reset/reveal path; it does NOT touch quota, folders, or the SoR.
   */
  abstract setPassword(address: string, password: string): Promise<EngineProvisionResult>;

  /**
   * EO-ADOPT-ENGINE-ACCOUNT-1 (L3): the proof of control. Authenticates AS
   * `address` with `password` against the engine's JMAP session resource.
   * 'valid' only when the engine accepts the login and the session names that
   * very address; 'invalid' when the engine refuses it (401/403 or another
   * principal); 'unavailable' when the engine could not answer (not
   * configured, timeout, transport, 5xx). Never throws; the password is never
   * logged and never part of any returned text.
   */
  abstract verifyLogin(
    address: string,
    password: string,
  ): Promise<'valid' | 'invalid' | 'unavailable'>;

  /**
   * The suite's own JMAP principal (the delegate every grant names), or null
   * when it is unknowable. Adoption fails closed on null: no grant, no read.
   */
  abstract jmapPrincipal(): string | null;

  /** Remove an engine account (idempotent). */
  abstract removeAccount(address: string): Promise<EngineProvisionResult>;

  /**
   * The accounts the engine hosts. [] when NOT configured (degrade-clean);
   * throws ServiceUnavailableException when configured and the engine call
   * FAILED (EO-ERRMASK-FIX-1b) — a failed list is never an empty engine.
   */
  abstract listAccounts(): Promise<EngineAccountInfo[]>;

  /** Set a per-account size quota in bytes (null clears it). */
  abstract setQuota(address: string, quotaBytes: number | null): Promise<EngineProvisionResult>;

  /** Add an alias so mail to `source` is delivered to `destination` (idempotent). */
  abstract addAlias(source: string, destination: string): Promise<EngineProvisionResult>;

  /** Remove an alias mapping (idempotent). */
  abstract removeAlias(source: string, destination: string): Promise<EngineProvisionResult>;
}
