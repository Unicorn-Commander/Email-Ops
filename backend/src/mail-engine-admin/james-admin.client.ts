/**
 * JamesAdminClient — the concrete mail-engine ADMIN client, speaking Apache
 * James' WebAdmin REST API.
 *
 * This is the control-plane counterpart to the data-plane mail client: it mints
 * and removes the real engine objects (domains, accounts, mailboxes, quotas,
 * aliases, JMAP delegation) behind Email-Ops' MailboxAccount SoR. James exposes
 * all of it over a clean REST surface (PUT/GET/DELETE on /domains, /users,
 * /quota, /address/...), which is exactly why James was chosen for the
 * agent-manageable migration — `provisionMailbox` becomes a real mailbox, not
 * just a registry row. "Real mailbox" includes READABLE: ensureAccount also
 * delegates the new account to the suite's JMAP primary principal
 * (/users/{addr}/authorizedUsers/{principal}), without which the data plane
 * silently reads the primary's inbox instead of the new one.
 *
 * DEGRADE-CLEAN (binding): when JAMES_WEBADMIN_URL is unset, `isConfigured()` is
 * false and every method returns `provisioned:false` (or []) WITHOUT a network
 * call and NEVER throws. Every mutation is also individually safe when a single
 * call fails (transport error / non-2xx → reported, not thrown). Operations are
 * idempotent: re-provisioning an existing object reports success.
 *
 * EO-ERRMASK-FIX-1b exception: when CONFIGURED, the READ lists
 * (listDomains / listAccounts) throw ServiceUnavailableException on a
 * transport error / non-2xx / unreadable body. A failed list is an outage,
 * not an empty engine: collapsing it to [] made autoconfig answer 400
 * "Domain is not hosted here" for a hosted domain.
 *
 * Auth: WebAdmin runs either unauthenticated (trusted-network / loopback dev) or
 * behind a JWT. When JAMES_WEBADMIN_JWT is set it is sent as a Bearer token.
 */

import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'crypto';
import { domainToASCII } from 'url';
import {
  EngineAccountInfo,
  EngineDomainInfo,
  EngineProvisionResult,
  MailEngineAdminPort,
} from './mail-engine-admin.port';
import {
  DEFAULT_MAILBOX_QUOTA_BYTES,
  JMAP_DELEGATION_REVOKE_FAILED,
} from './mail-engine-admin.constants';

/** The standard mailboxes minted on a fresh account (parity with the suite UI). */
const STANDARD_MAILBOXES = ['INBOX', 'Sent', 'Drafts', 'Trash', 'Archive', 'Spam'];

@Injectable()
export class JamesAdminClient extends MailEngineAdminPort {
  private readonly logger = new Logger(JamesAdminClient.name);

  constructor(private readonly config: ConfigService) {
    super();
    if (!this.isConfigured()) {
      this.logger.warn(
        'JAMES_WEBADMIN_URL unset — the James admin engine is DORMANT; mailbox ' +
          'provisioning records the SoR row but does NOT mint a real engine account ' +
          '(provisionState stays REGISTERED). Set JAMES_WEBADMIN_URL to light it up.',
      );
    } else {
      this.logger.log(
        `James admin engine target: ${this.baseUrl} ` +
          `(auth: ${this.jwt ? 'JWT' : 'none/trusted-network'})`,
      );
    }
  }

  // --- configuration seam -------------------------------------------------

  private get baseUrl(): string | null {
    const raw = this.config.get<string>('JAMES_WEBADMIN_URL');
    return raw && raw.trim() ? raw.trim().replace(/\/$/, '') : null;
  }

  private get jwt(): string | null {
    const raw = this.config.get<string>('JAMES_WEBADMIN_JWT');
    return raw && raw.trim() ? raw.trim() : null;
  }

  /**
   * The JMAP PRIMARY PRINCIPAL — the single account the Email-Ops data plane
   * authenticates as (the user half of `JAMES_JMAP_BASIC`, i.e. the same env the
   * data-plane client reads; e.g. the suite's hq@ address). Every sovereign
   * mailbox must be DELEGATED to this principal at mint time, or the data plane
   * cannot see it at all: the address never appears in the JMAP /session
   * accounts map and james.client silently falls back to reading the PRIMARY's
   * mailbox instead (the recurring "half-bound mailbox" incident). Null when
   * JAMES_JMAP_BASIC is unset (data plane dormant, or bearer-auth'd where the
   * principal address is unknowable) — then there is no principal to delegate
   * to and ensureAccount skips the grant, loudly.
   */
  private get jmapPrimaryPrincipal(): string | null {
    const raw = this.config.get<string>('JAMES_JMAP_BASIC');
    if (!raw || !raw.trim()) return null;
    const trimmed = raw.trim();
    const colon = trimmed.indexOf(':');
    const user = (colon === -1 ? trimmed : trimmed.slice(0, colon)).trim();
    return user.includes('@') ? user : null;
  }

  private get timeoutMs(): number {
    const raw = this.config.get<string>('JAMES_ADMIN_TIMEOUT_MS');
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? n : 10000;
  }

  isConfigured(): boolean {
    return this.baseUrl !== null;
  }

  // --- transport ----------------------------------------------------------

  private headers(json: boolean): Record<string, string> {
    const h: Record<string, string> = {};
    if (json) h['Content-Type'] = 'application/json';
    const token = this.jwt;
    if (token) h['Authorization'] = `Bearer ${token}`;
    return h;
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Issue a WebAdmin request. Returns the Response on a completed round-trip
   * (any status), or null on a transport/timeout error (logged). Never throws.
   */
  private async req(
    method: string,
    path: string,
    body?: unknown,
    rawBody?: string,
  ): Promise<Response | null> {
    const base = this.baseUrl;
    if (!base) return null;
    const json = body !== undefined;
    const init: RequestInit = { method, headers: this.headers(json || rawBody !== undefined) };
    if (rawBody !== undefined) init.body = rawBody;
    else if (json) init.body = JSON.stringify(body);
    try {
      return await this.fetchWithTimeout(`${base}${path}`, init);
    } catch (err) {
      this.logger.warn(
        `James WebAdmin ${method} ${this.logPath(path)} transport error: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /** A 2xx (or an "already exists" 409) is treated as an idempotent success. */
  private ok(res: Response | null, idempotentConflict = false): boolean {
    if (!res) return false;
    if (res.ok) return true;
    if (idempotentConflict && res.status === 409) return true;
    return false;
  }

  private result(
    res: Response | null,
    what: string,
    idempotentConflict = false,
    logWhat: string = what,
  ): EngineProvisionResult {
    if (this.ok(res, idempotentConflict)) return { provisioned: true, reason: null };
    const reason = res ? `${what} → HTTP ${res.status}` : `${what} → transport error`;
    this.logger.warn(
      `James admin: ${res ? `${logWhat} → HTTP ${res.status}` : `${logWhat} → transport error`}`,
    );
    return { provisioned: false, reason };
  }

  /**
   * EO-ADOPT-ENGINE-ACCOUNT-1 (L3): a short stable digest of an address for log
   * lines, so a line can be matched to a mailbox without naming the person.
   */
  private addrDigest(address: string): string {
    return `addr#${createHash('sha256').update(address.trim().toLowerCase()).digest('hex').slice(0, 10)}`;
  }

  /** A request path with the user segment (the address) replaced by its digest. */
  private logPath(path: string): string {
    return path.replace(/^\/users\/([^/?]+)/, (_m, a: string) => {
      let raw = a;
      try {
        raw = decodeURIComponent(a);
      } catch {
        /* keep the encoded form for the digest */
      }
      return `/users/${this.addrDigest(raw)}`;
    });
  }

  private seg(s: string): string {
    return encodeURIComponent(s);
  }

  /**
   * AUD-EO-2: the CANONICAL domain of an address (trimmed, trailing dots
   * dropped, lower-cased, IDNA ascii), the same key MailDomain.domain uses, so
   * the shared engine never learns a second spelling of a bound domain.
   */
  private domainOf(address: string): string | null {
    const at = address.lastIndexOf('@');
    if (at <= 0 || at === address.length - 1) return null;
    const raw = address
      .slice(at + 1)
      .trim()
      .replace(/\.+$/, '')
      .toLowerCase();
    const domain = raw ? domainToASCII(raw).toLowerCase() : '';
    return domain || null;
  }

  private genPassword(): string {
    return randomBytes(24).toString('base64url');
  }

  // --- MailEngineAdminPort implementation ---------------------------------

  async ensureDomain(domain: string): Promise<EngineProvisionResult> {
    if (!this.isConfigured()) return { provisioned: false, reason: 'james admin not configured' };
    const res = await this.req('PUT', `/domains/${this.seg(domain)}`);
    return this.result(res, `ensureDomain(${domain})`, true);
  }

  async removeDomain(domain: string): Promise<EngineProvisionResult> {
    if (!this.isConfigured()) return { provisioned: false, reason: 'james admin not configured' };
    const res = await this.req('DELETE', `/domains/${this.seg(domain)}`);
    return this.result(res, `removeDomain(${domain})`, true);
  }

  /**
   * EO-ERRMASK-FIX-1b: a FAILED list is never an EMPTY list. When configured,
   * a transport error / non-2xx / bad JSON throws ServiceUnavailableException
   * (mirrors the `error: true` honesty of james.client listFolderThreads): a
   * WebAdmin outage must not read as "this domain is not hosted here" (the
   * autoconfig 400 that sent mail clients away) and never as "nothing here"
   * for any future cleanup decision. Unconfigured stays degrade-clean [].
   */
  async listDomains(): Promise<EngineDomainInfo[]> {
    if (!this.isConfigured()) return [];
    const res = await this.req('GET', '/domains');
    if (!res || !res.ok) {
      const reason = res ? `HTTP ${res.status}` : 'transport error';
      this.logger.warn(`James admin: listDomains failed (${reason}) — reporting unavailable`);
      throw new ServiceUnavailableException('Mail engine administration is unavailable.');
    }
    let arr: unknown;
    try {
      arr = await res.json();
    } catch {
      arr = undefined;
    }
    if (!Array.isArray(arr)) {
      this.logger.warn(
        'James admin: listDomains returned an unreadable body — reporting unavailable',
      );
      throw new ServiceUnavailableException('Mail engine administration is unavailable.');
    }
    return arr.filter((d): d is string => typeof d === 'string').map((domain) => ({ domain }));
  }

  async ensureAccount(
    address: string,
    opts?: { password?: string | null; quotaBytes?: number | null; mustCreate?: boolean },
  ): Promise<EngineProvisionResult> {
    if (!this.isConfigured()) return { provisioned: false, reason: 'james admin not configured' };
    const domain = this.domainOf(address);
    if (!domain) return { provisioned: false, reason: `invalid address "${address}"` };

    const password = opts?.password ?? this.genPassword();
    let userRes: Response | null;
    if (opts?.mustCreate) {
      // AUD-EO-2: try the user first. A 409 means the login already exists
      // (possibly another workspace's live mailbox): refuse it WITHOUT touching
      // the engine's domain list. Only when the user PUT did not succeed for
      // another reason (e.g. James rejects an unknown domain) is the canonical
      // domain ensured and the create retried once.
      userRes = await this.req('PUT', `/users/${this.seg(address)}`, { password });
      if (userRes?.status === 409) {
        const reason = `ensureAccount(${address}) → HTTP 409 (account already exists)`;
        this.logger.warn(`James admin: ${reason}; refusing to adopt it`);
        return { provisioned: false, reason, existed: true };
      }
      if (!userRes?.ok) {
        await this.ensureDomain(domain);
        userRes = await this.req('PUT', `/users/${this.seg(address)}`, { password });
        if (userRes?.status === 409) {
          const reason = `ensureAccount(${address}) → HTTP 409 (account already exists)`;
          this.logger.warn(`James admin: ${reason}; refusing to adopt it`);
          return { provisioned: false, reason, existed: true };
        }
      }
    } else {
      // Best-effort: ensure the domain exists first (James rejects users on an
      // unknown domain). A domain failure surfaces as the account failure below.
      await this.ensureDomain(domain);
      userRes = await this.req('PUT', `/users/${this.seg(address)}`, { password });
    }
    const userResult = this.result(userRes, `ensureAccount(${address})`, true);
    if (!userResult.provisioned) return userResult;

    // Grant JMAP delegation to the suite's primary principal — NOT best-effort.
    // Without this grant the account is HALF-BOUND: SMTP delivers into it (250s
    // all round, MX/SPF/DKIM all green) but the address never appears in the
    // JMAP /session accounts map, so the data plane silently reads the PRIMARY's
    // inbox instead of this one. A mailbox without the grant is broken, so a
    // failed grant fails the provisioning: the SoR row honestly stays REGISTERED
    // and a re-provision retries everything (all steps are idempotent).
    // EO-ADOPT-ENGINE-ACCOUNT-1: the grant itself is the standalone
    // grantJmapDelegation primitive (same request, same failure strings).
    const delegate = this.jmapPrimaryPrincipal;
    if (delegate && delegate.toLowerCase() !== address.toLowerCase()) {
      const grant = await this.grantJmapDelegation(address, delegate);
      if (!grant.provisioned) return grant;
    } else if (!delegate) {
      this.logger.warn(
        `James admin: no JMAP primary principal derivable (JAMES_JMAP_BASIC unset) — ` +
          `skipped the delegation grant for ${address}; the suite data plane will NOT ` +
          'see this mailbox until a grant is issued',
      );
    }

    // Pre-create the standard mailboxes (best-effort; INBOX is auto-made on first
    // login, but we want the full folder set visible immediately). Failures here
    // do not fail the account — it exists and is usable.
    for (const mb of STANDARD_MAILBOXES) {
      await this.req('PUT', `/users/${this.seg(address)}/mailboxes/${this.seg(mb)}`);
    }

    const quotaBytes =
      opts?.quotaBytes === undefined ? DEFAULT_MAILBOX_QUOTA_BYTES : opts.quotaBytes;
    if (quotaBytes != null) {
      await this.setQuota(address, quotaBytes);
    }
    return { provisioned: true, reason: null };
  }

  /**
   * EO-ADOPT-ENGINE-ACCOUNT-1: the delegation grant factored out of
   * ensureAccount byte-for-byte (same PUT, same failure strings, same
   * 409-as-idempotent-success). ensureAccount calls this and returns its
   * failure verbatim.
   */
  async grantJmapDelegation(address: string, delegate: string): Promise<EngineProvisionResult> {
    if (!this.isConfigured()) return { provisioned: false, reason: 'james admin not configured' };
    const grantRes = await this.req(
      'PUT',
      `/users/${this.seg(address)}/authorizedUsers/${this.seg(delegate)}`,
    );
    if (this.ok(grantRes, true)) return { provisioned: true, reason: null };
    const reason = grantRes
      ? `grantJmapDelegation(${address} -> ${delegate}) → HTTP ${grantRes.status}`
      : `grantJmapDelegation(${address} -> ${delegate}) → transport error`;
    this.logger.error(
      `James admin: grantJmapDelegation(${this.addrDigest(address)} -> ${this.addrDigest(delegate)}) → ${
        grantRes ? `HTTP ${grantRes.status}` : 'transport error'
      }; the engine account exists but is UNREADABLE by the ` +
        'JMAP principal (half-bound); reporting provisioned:false so the mailbox stays REGISTERED',
    );
    return { provisioned: false, reason };
  }

  /**
   * EO-ADOPT-ENGINE-ACCOUNT-1: DELETE /users/{addr}/authorizedUsers/{principal}
   * — the inverse of the grant, for the adoption release path (no caller wired
   * yet; revoke only when the principal differs from the serving install's).
   * A 404 means the delegation was not there: already revoked, success. Every
   * other non-2xx (and a transport error) fails CLOSED with the fixed code
   * JMAP_DELEGATION_REVOKE_FAILED; the engine's response body is never read,
   * so it can never leak into the reason.
   */
  async revokeJmapDelegation(address: string, principal: string): Promise<EngineProvisionResult> {
    if (!this.isConfigured()) return { provisioned: false, reason: 'james admin not configured' };
    const res = await this.req(
      'DELETE',
      `/users/${this.seg(address)}/authorizedUsers/${this.seg(principal)}`,
    );
    if (res?.status === 404) return { provisioned: true, reason: null };
    if (this.ok(res)) return { provisioned: true, reason: null };
    const detail = res ? `HTTP ${res.status}` : 'transport error';
    this.logger.warn(
      `James admin: revokeJmapDelegation(${this.addrDigest(address)} -> ${this.addrDigest(principal)}) → ${detail}; ` +
        `failing closed with ${JMAP_DELEGATION_REVOKE_FAILED}`,
    );
    return { provisioned: false, reason: JMAP_DELEGATION_REVOKE_FAILED };
  }

  async setPassword(address: string, password: string): Promise<EngineProvisionResult> {
    if (!this.isConfigured()) return { provisioned: false, reason: 'james admin not configured' };
    // `?force` makes James UPDATE the password of an existing user. A plain PUT
    // 409s on an already-present account and leaves the password unchanged — which
    // silently breaks app-password reset (it would "reveal" a password James never
    // accepted). Do NOT re-run ensureAccount here: that would also re-apply the
    // default quota over any custom one.
    const res = await this.req('PUT', `/users/${this.seg(address)}?force`, { password });
    return this.result(
      res,
      `setPassword(${address})`,
      false,
      `setPassword(${this.addrDigest(address)})`,
    );
  }

  jmapPrincipal(): string | null {
    return this.jmapPrimaryPrincipal;
  }

  /**
   * EO-ADOPT-ENGINE-ACCOUNT-1 (L3): GET {JAMES_JMAP_URL}/session as `address`.
   * The same auth path the data plane uses (Basic). Redirects are refused so
   * the credential can never be replayed to another host. Nothing from the
   * request (header, address, password) or the response body is logged.
   */
  async verifyLogin(
    address: string,
    password: string,
  ): Promise<'valid' | 'invalid' | 'unavailable'> {
    const raw = this.config.get<string>('JAMES_JMAP_URL');
    const base = raw && raw.trim() ? raw.trim().replace(/\/$/, '') : null;
    if (!base) return 'unavailable';
    // A Basic user id cannot carry a colon; such an address cannot be a login here.
    if (!address || address.includes(':') || !password) return 'invalid';
    const auth = Buffer.from(`${address}:${password}`, 'utf8').toString('base64');
    let res: Response;
    try {
      res = await this.fetchWithTimeout(`${base}/session`, {
        method: 'GET',
        redirect: 'error',
        headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
      });
    } catch {
      this.logger.warn('James JMAP login check: transport error');
      return 'unavailable';
    }
    if (res.status === 401 || res.status === 403) return 'invalid';
    if (!res.ok) {
      this.logger.warn(`James JMAP login check: HTTP ${res.status}`);
      return 'unavailable';
    }
    try {
      const s = (await res.json()) as { username?: unknown };
      return typeof s?.username === 'string' &&
        s.username.trim().toLowerCase() === address.trim().toLowerCase()
        ? 'valid'
        : 'invalid';
    } catch {
      // A 200 whose body cannot be read says nothing about the login: the
      // engine could not answer, so this is unavailable (503), not invalid (403).
      this.logger.warn('James JMAP login check: unreadable session answer');
      return 'unavailable';
    }
  }

  async removeAccount(address: string): Promise<EngineProvisionResult> {
    if (!this.isConfigured()) return { provisioned: false, reason: 'james admin not configured' };
    const res = await this.req('DELETE', `/users/${this.seg(address)}`);
    return this.result(res, `removeAccount(${address})`, true);
  }

  /** EO-ERRMASK-FIX-1b: same honesty contract as listDomains above. */
  async listAccounts(): Promise<EngineAccountInfo[]> {
    if (!this.isConfigured()) return [];
    const res = await this.req('GET', '/users');
    if (!res || !res.ok) {
      const reason = res ? `HTTP ${res.status}` : 'transport error';
      this.logger.warn(`James admin: listAccounts failed (${reason}) — reporting unavailable`);
      throw new ServiceUnavailableException('Mail engine administration is unavailable.');
    }
    let arr: unknown;
    try {
      arr = await res.json();
    } catch {
      arr = undefined;
    }
    if (!Array.isArray(arr)) {
      this.logger.warn(
        'James admin: listAccounts returned an unreadable body — reporting unavailable',
      );
      throw new ServiceUnavailableException('Mail engine administration is unavailable.');
    }
    const out: EngineAccountInfo[] = [];
    for (const u of arr) {
      const username = (u as Record<string, unknown>)?.['username'];
      if (typeof username === 'string' && username) out.push({ address: username });
    }
    return out;
  }

  async setQuota(address: string, quotaBytes: number | null): Promise<EngineProvisionResult> {
    if (!this.isConfigured()) return { provisioned: false, reason: 'james admin not configured' };
    if (quotaBytes == null) {
      const res = await this.req('DELETE', `/quota/users/${this.seg(address)}/size`);
      return this.result(res, `clearQuota(${address})`, true);
    }
    // WebAdmin takes the size as a raw integer body on PUT .../size.
    const res = await this.req(
      'PUT',
      `/quota/users/${this.seg(address)}/size`,
      undefined,
      String(Math.floor(quotaBytes)),
    );
    return this.result(res, `setQuota(${address})`);
  }

  async addAlias(source: string, destination: string): Promise<EngineProvisionResult> {
    if (!this.isConfigured()) return { provisioned: false, reason: 'james admin not configured' };
    // James: PUT /address/aliases/{destination}/sources/{source} — mail to
    // `source` is delivered to `destination`.
    const res = await this.req(
      'PUT',
      `/address/aliases/${this.seg(destination)}/sources/${this.seg(source)}`,
    );
    return this.result(res, `addAlias(${source} -> ${destination})`, true);
  }

  async removeAlias(source: string, destination: string): Promise<EngineProvisionResult> {
    if (!this.isConfigured()) return { provisioned: false, reason: 'james admin not configured' };
    const res = await this.req(
      'DELETE',
      `/address/aliases/${this.seg(destination)}/sources/${this.seg(source)}`,
    );
    return this.result(res, `removeAlias(${source} -> ${destination})`, true);
  }
}
