import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'crypto';
import { OAUTH_STATE_TTL_MS, readRawCookie } from './strategies/oauth-state-cookie.store';

/**
 * EO-CONNECT-LINK-2: the sealed, short, single use, HttpOnly cookie of the
 * account-link round trip. It follows OAuthStateCookieStore, with three
 * differences that keep a sign-in answer and a link answer apart:
 *
 *   - its own cookie name (eo_link_state, never eo_oauth_state);
 *   - its own sealing key (a different derivation label), so a sign-in cookie
 *     value cannot even be opened here, nor a link cookie value there;
 *   - a `purpose` inside the sealed content: 'who' (step a, who is in the
 *     browser) or 'do' (step b, the link itself). Anything else is refused.
 *
 * Nothing in this file touches a token. The payload carries the state handle,
 * the PKCE verifier, the nonce, the keycloakId of the person who pressed the
 * button and the provider alias.
 */

/**
 * Fixed prefix of the state handle of a link leg. Recognising it may only ever
 * lead to the "expired" redirect (see KeycloakAuthGuard): never to an exchange,
 * a link or a sign-in.
 */
// The dot is not in the base64url alphabet of a sign-in handle: no sign-in state can carry it.
export const LINK_STATE_PREFIX = 'eolk.';

export function hasLinkStatePrefix(state: unknown): boolean {
  return typeof state === 'string' && state.startsWith(LINK_STATE_PREFIX);
}

export type LinkPurpose = 'who' | 'do';
export type LinkAlias = 'google' | 'microsoft';

export interface LinkPayload {
  /** purpose of this leg */
  p: LinkPurpose;
  /** state handle */
  h: string;
  /** PKCE verifier */
  v: string;
  /** nonce */
  n: string;
  /** keycloakId (the subject) of the person who pressed the button */
  k: string;
  /** provider alias */
  a: LinkAlias;
  /** expiry, epoch ms */
  e: number;
}

export interface LinkStateOptions {
  secret: () => string | undefined;
  secure: () => boolean;
  now?: () => number;
}

const PURPOSES: readonly string[] = ['who', 'do'];

export class AccountLinkStateStore {
  /** Handles already redeemed in this process, until their expiry. */
  private readonly used = new Map<string, number>();

  constructor(private readonly options: LinkStateOptions) {}

  cookieName(): string {
    return this.options.secure() ? '__Host-eo_link_state' : 'eo_link_state';
  }

  now(): number {
    return (this.options.now ?? Date.now)();
  }

  cookieOptions() {
    return { httpOnly: true, secure: this.options.secure(), sameSite: 'lax' as const, path: '/' };
  }

  private key(): Buffer | null {
    const secret = this.options.secret();
    if (!secret) return null;
    return createHash('sha256').update(`email-ops/account-link/v1\0${secret}`).digest();
  }

  /** Fresh handle, verifier and nonce for one leg. */
  static fresh(): { h: string; v: string; n: string } {
    return {
      h: LINK_STATE_PREFIX + randomBytes(24).toString('base64url'),
      v: randomBytes(32).toString('base64url'),
      n: randomBytes(24).toString('base64url'),
    };
  }

  seal(payload: LinkPayload): string | null {
    const key = this.key();
    if (!key) return null;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  }

  private unseal(value: string): LinkPayload | null {
    const key = this.key();
    if (!key) return null;
    try {
      const raw = Buffer.from(value, 'base64url');
      if (raw.length < 12 + 16 + 2) return null;
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
      const p = JSON.parse(text.toString('utf8'));
      const strings = [p?.h, p?.v, p?.n, p?.k, p?.a];
      if (!strings.every((s) => typeof s === 'string' && s) || typeof p?.e !== 'number')
        return null;
      if (!PURPOSES.includes(p.p)) return null; // check:purpose
      if (p.a !== 'google' && p.a !== 'microsoft') return null;
      return p as LinkPayload;
    } catch {
      return null;
    }
  }

  /** Put one leg's cookie on the response. False when no secret is set. */
  issue(res: any, payload: LinkPayload): boolean {
    const sealed = this.seal(payload);
    if (!sealed || !res?.cookie) return false;
    res.cookie(this.cookieName(), sealed, {
      ...this.cookieOptions(),
      maxAge: OAUTH_STATE_TTL_MS,
    });
    return true;
  }

  /**
   * Read, without spending it: the sealed leg of THIS browser when its handle
   * equals the returned `state`, is not expired and not used. Null otherwise
   * (the request is then not a link answer; the sign-in guard sees it).
   */
  peek(req: any, providedState: unknown): LinkPayload | null {
    if (typeof providedState !== 'string' || !providedState) return null;
    const raw = readRawCookie(req?.headers?.cookie, this.cookieName());
    if (!raw) return null;
    const payload = this.unseal(raw);
    if (!payload) return null;
    const now = this.now();
    if (payload.e <= now) return null; // check:cookie-expiry
    const expected = createHash('sha256').update(payload.h).digest();
    const provided = createHash('sha256').update(providedState).digest();
    if (!timingSafeEqual(expected, provided)) return null; // check:state
    for (const [handle, expiry] of this.used) if (expiry <= now) this.used.delete(handle);
    if (this.used.has(payload.h)) return null; // check:used-read
    return payload;
  }

  /** Spend the leg: the cookie is cleared and the handle is remembered. */
  spend(res: any, payload: LinkPayload): void {
    res?.clearCookie?.(this.cookieName(), this.cookieOptions());
    this.used.set(payload.h, payload.e); // check:used-mark
  }
}
