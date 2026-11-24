import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'crypto';

/**
 * Per-login OAuth `state` + PKCE verifier store for passport-oauth2, kept in a
 * sealed, short-lived, HttpOnly cookie (this app has no server session).
 *
 * passport-oauth2 1.8.0 falls back to NullStore unless `state: true` or a
 * `store` is passed, which means `state` is never checked (login CSRF) and no
 * PKCE. This store closes both:
 *
 *   store()   on GET /auth/keycloak: a random 192-bit handle becomes `state`;
 *             {handle, code_verifier, expiry} is sealed with AES-256-GCM
 *             (authenticated, so the browser can neither read nor forge it)
 *             and set as the cookie.
 *   verify()  on the callback: the cookie is read from the RAW Cookie header
 *             (no cookie-parser in this app, so req.cookies is never set),
 *             unsealed, checked for expiry, and its handle compared to the
 *             returned `state` in constant time. The cookie is cleared on
 *             every attempt and the handle is remembered until it expires, so
 *             a state is single use. Any failure fails closed.
 *
 * With Secure on, the cookie carries the `__Host-` prefix so a sibling
 * subdomain cannot plant an attacker's own valid cookie.
 */

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
/** Marker on the passport `info` object so the guard can answer 400. */
export const OAUTH_STATE_FAILURE = 'oauth_state_invalid';

export interface OAuthStateStoreOptions {
  /** Secret the sealing key is derived from. Empty/missing => every call fails. */
  secret: () => string | undefined;
  secure: () => boolean;
  now?: () => number;
}

type Callback = (err: Error | null, ok?: string | false, info?: unknown) => void;

function stateFailure(message: string) {
  return { message, code: OAUTH_STATE_FAILURE };
}

/** Read one cookie from the raw Cookie header (first occurrence wins). */
export function readRawCookie(header: unknown, name: string): string | null {
  if (typeof header !== 'string' || !header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

export class OAuthStateCookieStore {
  /** Handles already redeemed in this process, until their expiry. */
  private readonly used = new Map<string, number>();

  constructor(private readonly options: OAuthStateStoreOptions) {}

  cookieName(): string {
    return this.options.secure() ? '__Host-eo_oauth_state' : 'eo_oauth_state';
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private key(): Buffer | null {
    const secret = this.options.secret();
    if (!secret) return null;
    return createHash('sha256').update(`email-ops/oauth-state/v1\0${secret}`).digest();
  }

  private cookieOptions() {
    return { httpOnly: true, secure: this.options.secure(), sameSite: 'lax' as const, path: '/' };
  }

  seal(payload: { h: string; v: string; e: number }, key: Buffer): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  }

  private unseal(value: string, key: Buffer): { h: string; v: string; e: number } | null {
    try {
      const raw = Buffer.from(value, 'base64url');
      if (raw.length < 12 + 16 + 2) return null;
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
      const parsed = JSON.parse(text.toString('utf8'));
      if (
        typeof parsed?.h !== 'string' ||
        typeof parsed?.v !== 'string' ||
        typeof parsed?.e !== 'number'
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  // Arity 5 (req, verifier, state, meta, cb) is the PKCE store contract.
  store(req: any, verifier: string, _state: unknown, _meta: unknown, callback: Callback): void {
    const key = this.key();
    const res = req?.res;
    if (!key || !res?.cookie) {
      return callback(new Error('OAuth state store is not configured (no secret or response).'));
    }
    const handle = randomBytes(24).toString('base64url');
    const sealed = this.seal({ h: handle, v: verifier, e: this.now() + OAUTH_STATE_TTL_MS }, key);
    res.cookie(this.cookieName(), sealed, { ...this.cookieOptions(), maxAge: OAUTH_STATE_TTL_MS });
    callback(null, handle);
  }

  // Arity 3 (req, providedState, cb).
  verify(req: any, providedState: unknown, callback: Callback): void {
    const key = this.key();
    if (!key) return callback(new Error('OAuth state store is not configured (no secret).'));

    const raw = readRawCookie(req?.headers?.cookie, this.cookieName());
    // Single use: whatever happens next, this browser's state cookie is spent.
    req?.res?.clearCookie?.(this.cookieName(), this.cookieOptions());

    if (typeof providedState !== 'string' || !providedState) {
      return callback(null, false, stateFailure('Missing authorization request state.'));
    }
    if (!raw) {
      return callback(null, false, stateFailure('Unable to verify authorization request state.'));
    }
    const payload = this.unseal(raw, key);
    const now = this.now();
    if (!payload || payload.e <= now) {
      return callback(null, false, stateFailure('Unable to verify authorization request state.'));
    }
    // Constant-time compare over fixed-length digests (lengths may differ).
    const expected = createHash('sha256').update(payload.h).digest();
    const provided = createHash('sha256').update(providedState).digest();
    if (!timingSafeEqual(expected, provided)) {
      return callback(null, false, stateFailure('Invalid authorization request state.'));
    }
    for (const [handle, expiry] of this.used) if (expiry <= now) this.used.delete(handle);
    if (this.used.has(payload.h)) {
      return callback(null, false, stateFailure('Authorization request state was already used.'));
    }
    this.used.set(payload.h, payload.e);
    callback(null, payload.v);
  }
}
