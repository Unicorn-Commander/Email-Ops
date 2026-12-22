import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { User } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { AuthService } from './auth.service';
import { avatarUrlFromClaims } from './avatar-url';
import { decrypt } from '../connected-accounts/crypto';

type IdpAlias = 'google' | 'microsoft';

/**
 * 'no_session' — no stored refresh token at all (never signed in / revoked
 * locally). 'grant_denied' (EO-REFRESH-RECONNECT-1) — a stored refresh token
 * exists but Keycloak DEFINITIVELY denied the refresh grant
 * (error=invalid_grant: session gone / token expired or revoked). Both are
 * definitive negatives the owner can only fix by signing in again.
 * 'rejected' / 'broker_down' are retryable faults on OUR side (a changed
 * client secret, an unauthorized client, a 5xx, the network) — never a
 * session verdict, and never a needs-reconnect stamp.
 */
export type BrokerUnlinkReason = 'no_session' | 'grant_denied' | 'broker_down' | 'rejected';

/**
 * EO-REFRESH-RECONNECT-1: the session-gone cause carried on a 'not-linked'
 * verdict: no stored token (no_session), a definitive refresh-grant denial
 * (grant_denied), or a live session with the alias simply not linked
 * (not_linked). The inbound sweep stores it as the needsReconnectReason so
 * the next lane can tell the owner "sign in again" from "reconnect Google".
 */
export type BrokerNotLinkedCause = 'no_session' | 'grant_denied' | 'not_linked';

/**
 * EO-ERRMASK-FIX-1c: the three-way verdict of a provider-token read. A
 * Keycloak OUTAGE ('unavailable') must never be answered as 'not-linked' —
 * a linked user was told to sign in again while the broker was simply down.
 * G2: a refusal of OUR broker token (401) or OUR client (403) on the broker
 * token endpoint reports unavailable too: it says nothing about the owner's
 * link. 'not-linked' stays reserved for the real negative (no stored session /
 * the alias genuinely refused or missing: 400, 404, empty or tokenless 200)
 * and carries its cause.
 */
export type BrokerTokenOutcome =
  | { status: 'token'; token: string }
  | { status: 'not-linked'; cause: BrokerNotLinkedCause }
  | { status: 'unavailable' };

/**
 * The session-gone cause a 401 re-auth verdict can carry: no stored token
 * (no_session) or a definitive refresh-grant denial (grant_denied). The
 * broker-only cause not_linked never reaches the 401, so it is not here.
 */
export type ReauthCause = 'no_session' | 'grant_denied';

/**
 * The re-auth verdict of a calendar/broker token refresh. reauthCause keeps
 * the session-gone cause (EO-REFRESH-RECONNECT-1) through the 401: the cause
 * is internal, but the status the calendar routes answer DID change for
 * faults on OUR side (G4): a rejected client (invalid_client) or an
 * undecryptable stored token (G1) now answers 503
 * calendar_identity_unavailable, where it answered 401 before; a definitive
 * session verdict (invalid_grant, no stored token) still answers 401.
 */
export class CalendarIdentityError extends HttpException {
  constructor(
    status: 401 | 503,
    public readonly code: string,
    public readonly reauthCause?: ReauthCause,
  ) {
    super({ message: code, error: code }, status);
  }

  get statusCode(): number {
    return this.getStatus();
  }
}

/**
 * Result of removing one identity-broker link for the user who owns the
 * stored Keycloak refresh token. Remaining aliases are the links still on
 * that same user, or null when the account list could not be read.
 */
export type BrokerUnlinkResult =
  | { ok: true; alreadyAbsent: boolean; remainingAliases: string[] | null }
  | { ok: false; reason: BrokerUnlinkReason };

@Injectable()
export class KeycloakBrokerService {
  private readonly logger = new Logger(KeycloakBrokerService.name);
  private readonly refreshLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly config: ConfigService,
    private readonly authService: AuthService,
  ) {}

  async getProviderAccessToken(user: User, alias: IdpAlias): Promise<string | null> {
    const outcome = await this.getProviderAccessTokenOutcome(user, alias);
    return outcome.status === 'token' ? outcome.token : null;
  }

  /**
   * EO-ERRMASK-FIX-1c: same read as getProviderAccessToken, but it keeps the
   * outage apart from the real negative. Callers that must not read a broker
   * failure as "not linked" use THIS and translate 'unavailable' into a
   * retryable 503 (fail closed: a token is never answered on an error).
   */
  async getProviderAccessTokenOutcome(user: User, alias: IdpAlias): Promise<BrokerTokenOutcome> {
    const refreshed = await this.refreshForBroker(user);
    if (!refreshed.ok) {
      // EO-REFRESH-RECONNECT-1: a missing session or a DENIED refresh grant
      // (invalid_grant) is a definitive negative, both meaning "sign in
      // again" — with the cause kept. A fault on OUR side (rejected client,
      // 5xx, network) is retryable and stays 'unavailable': it must never be
      // read as the owner's session being gone.
      return refreshed.reason === 'no_session' || refreshed.reason === 'grant_denied'
        ? { status: 'not-linked', cause: refreshed.reason }
        : { status: 'unavailable' };
    }
    return this.fetchBrokerTokenOutcome(refreshed.accessToken, alias);
  }

  /**
   * Build a Keycloak "client-initiated account linking" URL so a logged-in user
   * can link an additional IdP (google/microsoft) to their EXISTING uchub
   * identity from inside the app — the on-model alternative to a per-app OAuth
   * client. The browser must carry the user's active KC SSO session cookie; the
   * signed hash binds the request to that session
   * (hash = Base64Url(SHA256(nonce + session_state + clientId + provider))).
   * Returns null if it can't be minted (no stored token / refresh failed /
   * no session_state) — the caller surfaces a re-auth hint.
   */
  async buildAccountLinkUrl(
    user: User,
    alias: IdpAlias,
    redirectUri: string,
  ): Promise<string | null> {
    const refreshed = await this.refreshForBroker(user);
    if (!refreshed.ok) return null;

    const sessionState = this.sessionStateOf(refreshed.accessToken);
    const issuer = this.issuer;
    const clientId = this.clientId;
    if (!sessionState || !issuer || !clientId) return null;

    const nonce = randomUUID();
    const hash = createHash('sha256')
      .update(`${nonce}${sessionState}${clientId}${alias}`, 'utf8')
      .digest('base64url');
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      nonce,
      hash,
    });
    return `${issuer}/broker/${alias}/link?${params.toString()}`;
  }

  /**
   * Remove one brokered IdP (google or microsoft) from the signed-in user.
   * Uses that user's stored Keycloak refresh token, the same confidential
   * client the link flow already uses, and Keycloak's account API. The
   * bearer token is the user's own access token, so the call can only
   * unlink the account that token belongs to.
   */
  async unlinkBrokerIdentity(user: User, alias: IdpAlias): Promise<BrokerUnlinkResult> {
    const refreshed = await this.refreshForBroker(user);
    if (!refreshed.ok) return { ok: false, reason: refreshed.reason };

    const issuer = this.issuer;
    if (!issuer) return { ok: false, reason: 'broker_down' };

    const deleteUrl = `${issuer}/account/linked-accounts/${encodeURIComponent(alias)}`;
    let deleted: Response;
    try {
      deleted = await this.fetchWithTimeout(deleteUrl, {
        method: 'DELETE',
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${refreshed.accessToken}`,
        },
      });
    } catch (err) {
      this.logger.warn(`Keycloak broker unlink failed for ${alias}: ${(err as Error).name}`);
      return { ok: false, reason: 'broker_down' };
    }

    if (deleted.status >= 300 && deleted.status < 400) {
      this.logger.warn(
        `Keycloak broker unlink redirected for ${alias} with HTTP ${deleted.status}`,
      );
      return { ok: false, reason: 'broker_down' };
    }

    if (deleted.status >= 200 && deleted.status < 300) {
      const remainingAliases = await this.readRemainingLinkedAliases(issuer, refreshed.accessToken);
      return { ok: true, alreadyAbsent: false, remainingAliases };
    }

    if (deleted.status === 401 || deleted.status === 403) {
      this.logger.warn(`Keycloak broker unlink rejected for ${alias} with HTTP ${deleted.status}`);
      return { ok: false, reason: 'rejected' };
    }

    // Keycloak answers 400 when the alias is not linked, and also when it
    // refuses (for example the last sign-in method). Confirm with the list
    // before treating the link as already gone.
    if (deleted.status === 400 || deleted.status === 404) {
      const remainingAliases = await this.readRemainingLinkedAliases(issuer, refreshed.accessToken);
      if (remainingAliases === null || remainingAliases.includes(alias)) {
        this.logger.warn(
          `Keycloak broker unlink for ${alias} returned HTTP ${deleted.status} and the link is still present or unreadable`,
        );
        return { ok: false, reason: 'rejected' };
      }
      return { ok: true, alreadyAbsent: true, remainingAliases };
    }

    this.logger.warn(`Keycloak broker unlink failed for ${alias} with HTTP ${deleted.status}`);
    return { ok: false, reason: 'broker_down' };
  }

  /** Read the SSO session id from a KC access token (no signature check needed —
   *  it came straight from KC over TLS, and a wrong value just fails the link). */
  private sessionStateOf(accessToken: string): string | null {
    try {
      const part = accessToken.split('.')[1];
      if (!part) return null;
      const payload = JSON.parse(Buffer.from(part, 'base64').toString('utf8')) as Record<
        string,
        unknown
      >;
      const ss = payload['session_state'] ?? payload['sid'];
      return typeof ss === 'string' && ss ? ss : null;
    } catch {
      return null;
    }
  }

  /**
   * EO-REFRESH-RECONNECT-1 (G1): the stored-token read keeps the two negatives
   * apart. `unreadable: false` with a null token is "no token stored" (the
   * owner's own state, the no_session verdict). `unreadable: true` is a token
   * that IS stored but cannot be decrypted (a missing, changed or wrong key,
   * damaged text): a fault on OUR side, never a session verdict. The crypto
   * library's error text is never kept or logged here.
   */
  private loadRefreshToken(encrypted?: string | null): {
    token: string | null;
    unreadable: boolean;
  } {
    const raw = encrypted?.trim();
    if (!raw) {
      return { token: null, unreadable: false };
    }
    try {
      const parsed = decrypt<{ refresh_token?: string; refreshToken?: string; token?: string }>(
        raw,
      );
      const token = parsed.refresh_token ?? parsed.refreshToken ?? parsed.token;
      return {
        token: typeof token === 'string' && token.trim() ? token.trim() : null,
        unreadable: false,
      };
    } catch {
      return { token: null, unreadable: true };
    }
  }

  private async refreshForBroker(
    user: User,
  ): Promise<{ ok: true; accessToken: string } | { ok: false; reason: BrokerUnlinkReason }> {
    // AuthService always provides the current-row accessor in the application.
    // The compatibility branch supports existing isolated broker test doubles.
    if (typeof this.authService.readKcRefreshState === 'function') {
      try {
        const accessToken = await this.refreshCalendarPerson(
          user.id,
          () => this.authService.readKcRefreshState(user.id),
          'broker',
        );
        const latest = await this.authService.readKcRefreshState(user.id);
        if (!latest?.kcRefreshTokenEnc) return { ok: false, reason: 'no_session' };
        return { ok: true, accessToken };
      } catch (error) {
        // EO-REFRESH-RECONNECT-1: the 401 re-auth verdict carries the session
        // cause (no token stored vs. a definitive grant denial); everything
        // else (rejected client, 5xx, network) is a retryable broker_down.
        if (error instanceof CalendarIdentityError && error.statusCode === 401)
          return { ok: false, reason: error.reauthCause ?? 'no_session' };
        return { ok: false, reason: 'broker_down' };
      }
    }
    const loaded = this.loadRefreshToken(user.kcRefreshTokenEnc);
    // G1: a stored token we cannot decrypt is a fault on OUR side: retryable
    // broker_down, never the no_session verdict (signing in again cannot fix
    // our key), plus the rate-limited alarm.
    if (loaded.unreadable) {
      this.alarmStoredTokenUnreadable();
      return { ok: false, reason: 'broker_down' };
    }
    if (!loaded.token) return { ok: false, reason: 'no_session' };
    const refreshed = await this.refreshKeycloakAccessTokenDetailed(loaded.token, this.timeoutMs);
    if (!refreshed.ok) return refreshed;
    if (refreshed.refreshToken) {
      await this.authService.storeKcRefreshToken(user, refreshed.refreshToken);
    }
    return { ok: true, accessToken: refreshed.accessToken };
  }

  calendarConfiguration(): { issuer: string; clientId: string; clientSecret: string } | null {
    const issuer = this.issuer;
    const clientId = this.clientId;
    const clientSecret = this.clientSecret;
    if (!issuer || !clientId || !clientSecret) return null;
    try {
      const url = new URL(issuer);
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !url.pathname.includes('/realms/')
      )
        return null;
      return { issuer, clientId, clientSecret };
    } catch {
      return null;
    }
  }

  /** Refresh under a process-local user lock. The database CAS covers other processes. */
  async refreshCalendarPerson(
    userId: string,
    revalidate: () => Promise<User | null>,
    purpose: 'calendar' | 'broker' = 'calendar',
  ): Promise<string> {
    const timeoutMs = purpose === 'calendar' ? 5000 : this.timeoutMs;
    const deadline = Date.now() + timeoutMs;
    const previous = this.refreshLocks.get(userId) ?? Promise.resolve();
    let unlock!: () => void;
    const current = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const queued = previous.then(() => current);
    this.refreshLocks.set(userId, queued);
    let timer: NodeJS.Timeout | undefined;
    const wait = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new CalendarIdentityError(503, 'calendar_identity_unavailable')),
        timeoutMs,
      );
    });
    try {
      await Promise.race([previous, wait]);
      if (purpose === 'calendar' && !this.calendarConfiguration())
        throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
      if (!this.issuer || !this.clientId || !this.clientSecret)
        throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
      // The session-gone cause of the last definitive denial; the 401 re-auth
      // verdict at the end of an attempt carries it (EO-REFRESH-RECONNECT-1).
      let lastDenial: ReauthCause | null = null;
      let observed = await revalidate();
      if (!observed?.kcRefreshTokenEnc)
        throw new CalendarIdentityError(401, 'calendar_reauthentication_required', 'no_session');
      for (let attempt = 0; attempt < 2; attempt++) {
        const ciphertext = observed.kcRefreshTokenEnc;
        const loaded = this.loadRefreshToken(ciphertext);
        // G1: a stored token we cannot decrypt is a fault on OUR side (a
        // missing, changed or wrong key, damaged text): the retryable 503,
        // never the 401 "sign in again" — signing in again cannot fix our
        // key — plus the rate-limited alarm. The sweep stamps NOTHING for it.
        if (loaded.unreadable) {
          this.alarmStoredTokenUnreadable();
          throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
        }
        if (!loaded.token)
          throw new CalendarIdentityError(401, 'calendar_reauthentication_required', 'no_session');
        const refreshToken = loaded.token;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
        const refreshed = await this.refreshKeycloakAccessTokenDetailed(refreshToken, remaining);
        if (refreshed.ok) {
          if (refreshed.refreshToken) {
            let persisted: boolean;
            try {
              persisted = await this.authService.rotateKcRefreshToken(
                userId,
                ciphertext,
                observed.kcRefreshUpdatedAt,
                refreshed.refreshToken,
              );
            } catch {
              throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
            }
            if (!persisted) {
              observed = (await revalidate()) as User;
              if (!observed?.kcRefreshTokenEnc)
                throw new CalendarIdentityError(401, 'calendar_reauthentication_required');
              if (attempt === 0 && observed.kcRefreshTokenEnc !== ciphertext) continue;
              throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
            }
          }
          return refreshed.accessToken;
        }
        // EO-REFRESH-RECONNECT-1 (F1) + G4: only a DENIED refresh grant
        // (invalid_grant) is a definitive "session gone" and keeps the 401
        // re-auth answer; a missing token is decided above (no_session, also
        // 401); a fault on OUR side (rejected client, 5xx, network) throws
        // the retryable 503. That is the route-level change: an
        // invalid_client refusal answers 503 calendar_identity_unavailable
        // now, not the old 401 sign-in-again.
        if (refreshed.reason === 'grant_denied') {
          lastDenial = 'grant_denied';
        } else {
          throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
        }
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(50, Math.max(0, deadline - Date.now()))),
        );
        observed = (await revalidate()) as User;
        if (!observed?.kcRefreshTokenEnc)
          throw new CalendarIdentityError(401, 'calendar_reauthentication_required', 'no_session');
        if (attempt === 0 && observed.kcRefreshTokenEnc !== ciphertext) continue;
        throw new CalendarIdentityError(
          401,
          'calendar_reauthentication_required',
          lastDenial ?? 'no_session',
        );
      }
      throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
    } finally {
      if (timer) clearTimeout(timer);
      unlock();
      if (this.refreshLocks.get(userId) === queued) this.refreshLocks.delete(userId);
    }
  }

  async exchangeCalendarPerson(
    sourceAccessToken: string,
    scope: string,
  ): Promise<{
    accessToken: string;
    expiresIn: number;
  }> {
    const config = this.calendarConfiguration();
    if (
      !config ||
      ![
        'calendar:read',
        'calendar:write',
        'calendar:devices',
        'calendar:manage',
        'calendar:busy',
      ].includes(scope)
    ) {
      throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
    }
    const authorization = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString(
      'base64',
    );
    try {
      const response = await this.fetchIdentityText(
        `${config.issuer}/protocol/openid-connect/token`,
        {
          method: 'POST',
          redirect: 'error',
          headers: {
            Authorization: `Basic ${authorization}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
            'Cache-Control': 'no-store',
          },
          body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
            subject_token: sourceAccessToken,
            subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
            requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
            audience: 'calendar-ops',
            scope,
          }),
        },
        5000,
      );
      if (response.status !== 200) throw new Error('exchange failed');
      const data = JSON.parse(response.text) as Record<string, unknown>;
      if (
        typeof data.access_token !== 'string' ||
        data.access_token.length > 16384 ||
        data.access_token.length === 0 ||
        data.issued_token_type !== 'urn:ietf:params:oauth:token-type:access_token' ||
        data.token_type !== 'Bearer' ||
        !Number.isInteger(data.expires_in) ||
        (data.expires_in as number) < 1 ||
        (data.expires_in as number) > 300 ||
        data.refresh_token ||
        data.id_token
      )
        throw new Error('exchange profile');
      return { accessToken: data.access_token, expiresIn: data.expires_in as number };
    } catch {
      throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
    }
  }

  /**
   * Fetch the user's avatar claim live from Keycloak userinfo (suite avatar
   * spine). Uses the stored KC refresh token → access token → userinfo, so the
   * photo resolves for an already-signed-in user without a re-login. Returns
   * null when no token is stored, the refresh fails, or no avatar is set.
   */
  async getUserAvatarUrl(user: User): Promise<string | null> {
    const refreshed = await this.refreshForBroker(user);
    if (!refreshed.ok) return null;

    const issuer = this.issuer;
    if (!issuer) return null;

    try {
      const res = await this.fetchWithTimeout(`${issuer}/protocol/openid-connect/userinfo`, {
        headers: { Authorization: `Bearer ${refreshed.accessToken}` },
      });
      if (!res.ok) {
        this.logger.warn(`Keycloak userinfo fetch failed with HTTP ${res.status}`);
        return null;
      }
      const payload = (await res.json()) as Record<string, unknown>;
      return avatarUrlFromClaims(payload);
    } catch (err) {
      this.logger.warn('Keycloak userinfo fetch failed');
      return null;
    }
  }

  private get issuer(): string | null {
    const url = this.config.get<string>('KEYCLOAK_URL');
    const realm = this.config.get<string>('KEYCLOAK_REALM', 'uchub');
    const base = url?.trim();
    const realmName = realm?.trim();
    if (!base || !realmName) return null;
    return `${base.replace(/\/$/, '')}/realms/${realmName}`;
  }

  private get clientId(): string | null {
    const raw = this.config.get<string>('KEYCLOAK_CLIENT_ID');
    return raw?.trim() || null;
  }

  private get clientSecret(): string | null {
    const raw = this.config.get<string>('KEYCLOAK_CLIENT_SECRET');
    return raw?.trim() || null;
  }

  private get timeoutMs(): number {
    const raw = this.config.get<string>('KEYCLOAK_TIMEOUT_MS');
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? n : 10000;
  }

  private fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = this.timeoutMs,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer));
  }

  private async fetchIdentityText(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<{ ok: boolean; status: number; text: string }> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('identity request timeout'));
      }, timeoutMs);
    });
    const work = async () => {
      const response = await fetch(url, { ...init, signal: controller.signal });
      // EO-REFRESH-RECONNECT-1: 4xx token-endpoint answers carry the OAuth
      // error code in the body (e.g. error=invalid_grant) — read it, bounded
      // and failure-safe (an unreadable/oversized body just yields '').
      const readBody = response.ok || (response.status >= 400 && response.status < 500);
      let text = '';
      if (readBody) {
        try {
          text = await this.readBounded(response);
        } catch {
          text = '';
        }
      }
      return { ok: response.ok, status: response.status, text };
    };
    try {
      return await Promise.race([work(), timedOut]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async readBounded(response: Response): Promise<string> {
    const length = response.headers?.get('content-length');
    if (length && Number(length) > 65536) throw new Error('oversized identity response');
    if (!response.body) {
      const text = await response.text();
      if (Buffer.byteLength(text) > 65536) throw new Error('oversized identity response');
      return text;
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > 65536) throw new Error('oversized identity response');
        chunks.push(Buffer.from(part.value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  private async refreshKeycloakAccessToken(
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken: string | null } | null> {
    const detailed = await this.refreshKeycloakAccessTokenDetailed(refreshToken);
    if (!detailed.ok) return null;
    return { accessToken: detailed.accessToken, refreshToken: detailed.refreshToken };
  }

  /** Decrypt only for this request. Never return, log, or persist the plaintext. */
  async revokeRefreshToken(encrypted: string): Promise<{ ok: boolean; status: number | null }> {
    const issuer = this.issuer;
    const clientId = this.clientId;
    const clientSecret = this.clientSecret;
    if (!issuer || !clientId || !clientSecret) return { ok: false, status: null };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const parsed = decrypt<{ refresh_token?: string; refreshToken?: string; token?: string }>(
        encrypted,
      );
      const token = parsed.refresh_token ?? parsed.refreshToken ?? parsed.token;
      if (typeof token !== 'string' || !token.trim()) return { ok: false, status: null };
      const response = await fetch(`${issuer}/protocol/openid-connect/revoke`, {
        method: 'POST',
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: token.trim(),
          token_type_hint: 'refresh_token',
          client_id: clientId,
          client_secret: clientSecret,
        }),
      });
      return { ok: response.ok, status: response.status };
    } catch {
      return { ok: false, status: null };
    } finally {
      clearTimeout(timer);
    }
  }

  private async refreshKeycloakAccessTokenDetailed(
    refreshToken: string,
    timeoutMs = 5000,
  ): Promise<
    | { ok: true; accessToken: string; refreshToken: string | null }
    | { ok: false; reason: BrokerUnlinkReason }
  > {
    const issuer = this.issuer;
    const clientId = this.clientId;
    const clientSecret = this.clientSecret;
    if (!issuer || !clientId || !clientSecret) {
      return { ok: false, reason: 'broker_down' };
    }

    try {
      const res = await this.fetchIdentityText(
        `${issuer}/protocol/openid-connect/token`,
        {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
            'Cache-Control': 'no-store',
          },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: refreshToken,
          }),
        },
        timeoutMs,
      );
      if (!res.ok) {
        this.logger.warn(`Keycloak refresh token exchange failed with HTTP ${res.status}`);
        // EO-REFRESH-RECONNECT-1 (F1): the ONLY definitive session denial is
        // the OAuth invalid_grant error (session gone / refresh token expired
        // or revoked). no_session stays reserved for a MISSING stored token.
        // Never log the body: it may echo the token.
        if (
          (res.status === 400 || res.status === 401) &&
          this.oauthErrorCode(res.text) === 'invalid_grant'
        ) {
          return { ok: false, reason: 'grant_denied' };
        }
        // Every other fault is on OUR side (a changed client secret, an
        // unauthorized client, a 5xx): a retryable 'rejected'/'broker_down',
        // never a session verdict. G3: the alarm slot is reserved for
        // rejections of 400/401/403 (F6); a 5xx keeps its warn line above
        // and never uses the slot, so a short outage cannot hide a real
        // rejection for an hour.
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          this.alarmKeycloakClientRejected(res.status, this.oauthErrorCode(res.text));
          return { ok: false, reason: 'rejected' };
        }
        return { ok: false, reason: 'broker_down' };
      }

      const payload = JSON.parse(res.text) as Record<string, unknown>;
      const accessToken = this.extractString(payload, ['access_token', 'accessToken']);
      if (!accessToken || accessToken.length > 16384) {
        return { ok: false, reason: 'broker_down' };
      }
      return {
        ok: true,
        accessToken,
        refreshToken: this.extractString(payload, ['refresh_token', 'refreshToken']),
      };
    } catch {
      // G3: a network/timeout fault is on OUR side: retryable. It keeps its
      // warn line but never uses the alarm slot, so a short network error
      // cannot hide a real rejection for an hour.
      this.logger.warn('Keycloak refresh token exchange failed');
      return { ok: false, reason: 'broker_down' };
    }
  }

  /**
   * F6 + G3: ONE alarm per hour per process, and ONLY for a rejection of
   * 400, 401 or 403 on the token endpoint (our client or our token refused).
   * A 5xx or a network error keeps its warn line and never uses this slot,
   * so a short outage cannot hide a real rejection for an hour. The sweep
   * stamps NOTHING for any of these: only a definitive session verdict
   * (no_session / grant_denied) does. The line is logger.error with the
   * fixed words, the HTTP status and the OAuth error code — never an
   * address, a token, or a body.
   */
  private static readonly CLIENT_REJECTED_ALARM_INTERVAL_MS = 60 * 60 * 1000;
  private clientRejectedAlarmAt = 0;
  private static readonly STORED_TOKEN_UNREADABLE_ALARM_INTERVAL_MS = 60 * 60 * 1000;
  private storedTokenUnreadableAlarmAt = 0;

  /**
   * G1: ONE alarm per hour per process when a stored sign-in token cannot be
   * decrypted (a missing, changed or wrong key, damaged text — a fault on OUR
   * side). Fixed words only: never an id, never the ciphertext, never the
   * crypto library's error text. The sweep stamps NOTHING for this; the
   * calendar routes answer the retryable 503.
   */
  private alarmStoredTokenUnreadable(): void {
    const now = Date.now();
    if (
      now - this.storedTokenUnreadableAlarmAt <
      KeycloakBrokerService.STORED_TOKEN_UNREADABLE_ALARM_INTERVAL_MS
    )
      return;
    this.storedTokenUnreadableAlarmAt = now;
    this.logger.error('stored sign-in token unreadable');
  }

  private alarmKeycloakClientRejected(status: number | null, errorCode: string | null): void {
    const now = Date.now();
    if (now - this.clientRejectedAlarmAt < KeycloakBrokerService.CLIENT_REJECTED_ALARM_INTERVAL_MS)
      return;
    this.clientRejectedAlarmAt = now;
    const detail =
      status == null ? 'network error' : `HTTP ${status}${errorCode ? ` ${errorCode}` : ''}`;
    this.logger.error(`keycloak client rejected: ${detail}`);
  }

  /** Linked IdP aliases for the bearer token's user, or null if the list failed. */
  private async readRemainingLinkedAliases(
    issuer: string,
    accessToken: string,
  ): Promise<string[] | null> {
    try {
      const res = await this.fetchWithTimeout(`${issuer}/account/linked-accounts?linked=true`, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
      });
      if (res.status < 200 || res.status >= 300) {
        this.logger.warn(`Keycloak linked-account list failed with HTTP ${res.status}`);
        return null;
      }
      const payload = (await res.json()) as unknown;
      return this.connectedAliases(payload);
    } catch (err) {
      this.logger.warn(`Keycloak linked-account list failed: ${(err as Error).name}`);
      return null;
    }
  }

  private connectedAliases(payload: unknown): string[] {
    if (!Array.isArray(payload)) return [];
    const aliases: string[] = [];
    for (const row of payload) {
      if (!row || typeof row !== 'object') continue;
      const record = row as Record<string, unknown>;
      const alias = record.providerAlias ?? record.providerName;
      if (typeof alias !== 'string' || !alias.trim()) continue;
      if (record.connected === false) continue;
      aliases.push(alias.trim());
    }
    return aliases;
  }

  /** EO-ERRMASK-FIX-1c: three-way verdict; see getProviderAccessTokenOutcome. */
  private async fetchBrokerTokenOutcome(
    accessToken: string,
    alias: IdpAlias,
  ): Promise<BrokerTokenOutcome> {
    const issuer = this.issuer;
    if (!issuer) {
      // Keycloak not configured: the broker cannot answer at all. That is an
      // outage for the outcome surface (never a confident "not linked").
      return { status: 'unavailable' };
    }

    try {
      const res = await this.fetchWithTimeout(`${issuer}/broker/${alias}/token`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) {
        // EO-BROKER-WARN-1: a 5xx is an outage worth a WARN.
        // F4: 408 (timeout) and 429 (rate limited) are NOT an answer about
        // the link either — they are transient, so they report unavailable.
        // G2: 401 (our broker token refused/expired) and 403 (our client
        // refused) are about OUR token or OUR client, not about the owner's
        // link: the owner may be linked fine, so neither may report
        // not-linked. Both report unavailable with the same warn as the
        // transient statuses. not_linked stays for 400 (alias refused),
        // 404, and an empty or tokenless 200.
        if (
          res.status >= 500 ||
          res.status === 408 ||
          res.status === 429 ||
          res.status === 401 ||
          res.status === 403
        ) {
          this.logger.warn(`Keycloak broker token fetch failed with HTTP ${res.status}`);
          return { status: 'unavailable' };
        }
        this.logger.debug(`Keycloak broker token fetch failed with HTTP ${res.status}`);
        return { status: 'not-linked', cause: 'not_linked' };
      }

      const text = (await res.text()).trim();
      if (!text) return { status: 'not-linked', cause: 'not_linked' };

      if (text.startsWith('{') || text.startsWith('[')) {
        try {
          const payload = JSON.parse(text) as Record<string, unknown>;
          const token = this.extractString(payload, ['access_token', 'token', 'accessToken']);
          return token ? { status: 'token', token } : { status: 'not-linked', cause: 'not_linked' };
        } catch {
          // H3: a 200 whose body does not parse is not an answer about the
          // owner: report it like the transient statuses, unavailable with
          // the same warn. An empty or tokenless 200 stays not_linked.
          this.logger.warn(`Keycloak broker token fetch failed with HTTP ${res.status}`);
          return { status: 'unavailable' };
        }
      }

      return { status: 'token', token: text };
    } catch (err) {
      this.logger.warn(`Keycloak broker token fetch failed: ${(err as Error).name}`);
      return { status: 'unavailable' };
    }
  }

  private extractString(payload: Record<string, unknown>, keys: string[]): string | null {
    for (const key of keys) {
      const value = payload[key];
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
    return null;
  }

  /**
   * Parse the OAuth `error` code out of a token-endpoint error body
   * (e.g. `{"error":"invalid_grant"}`). Null on anything unreadable — the
   * caller falls back to the status-code verdict.
   */
  private oauthErrorCode(body: string): string | null {
    try {
      const payload = JSON.parse(body) as Record<string, unknown>;
      const code = payload.error ?? payload['error_code'];
      return typeof code === 'string' && code.trim() ? code.trim().toLowerCase() : null;
    } catch {
      return null;
    }
  }
}
