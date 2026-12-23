import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { User } from '@prisma/client';
import { createHash } from 'crypto';
import * as jsonwebtoken from 'jsonwebtoken';
import jwksClient, { JwksClient } from 'jwks-rsa';
import { AccountLinkStateStore, LinkAlias, LinkPayload } from './account-link.state';
import { readRawCookie } from './strategies/oauth-state-cookie.store';
import { PrismaService } from '../prisma/prisma.service';

/**
 * EO-CONNECT-LINK-2: connect Gmail or Microsoft 365 for a person whose browser
 * has no session at the sign-in server.
 *
 * Keycloak 26.1 and later leave no browser session after a FIRST sign-in that
 * asked for offline_access, and 26.7.2 switched the old /broker/<alias>/link
 * address off. The supported way is client initiated account linking: the
 * normal authorization address with kc_action=idp_link:<alias>. Two legs, both
 * with scope "openid" only (never offline_access):
 *
 *   a. 'who'  no kc_action, login_hint = the signed-in address. With a session
 *             Keycloak answers at once, without one it shows its sign-in. The
 *             callback reads the subject of the ID token and compares it with
 *             the keycloakId of the person who pressed the button.
 *   b. 'do'   only after a. said the same person: kc_action=idp_link:<alias>.
 *
 * Tokens of both legs are read for one claim (the ID token) and thrown away.
 * This class has no database, never calls the sign-in code, and so cannot
 * write, replace or delete the stored offline refresh token. No token, code
 * or state value is ever logged.
 */

const PROVIDER_OF_ALIAS: Record<LinkAlias, string> = { google: 'gmail', microsoft: 'microsoft' };

const LOOKUP_FAILED = Symbol('session lookup failed');

/** The closed list of values the accounts page gets in link_error. */
export type LinkErrorWord =
  | 'other_person'
  | 'cancelled'
  | 'failed'
  | 'not_logged_in'
  | 'unconfirmed'
  | 'expired';

@Injectable()
export class AccountLinkService {
  private readonly logger = new Logger(AccountLinkService.name);
  private jwks?: { uri: string; client: JwksClient };
  readonly store: AccountLinkStateStore;

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly prisma?: PrismaService,
  ) {
    this.store = new AccountLinkStateStore({
      secret: () => this.config.get<string>('JWT_SECRET') || undefined,
      secure: () => {
        const configured = this.config.get<string>('AUTH_COOKIE_SECURE');
        return configured === undefined
          ? (this.config.get<string>('FRONTEND_URL', '') || '').startsWith('https://')
          : configured === 'true' || configured === '1';
      },
    });
  }

  // ---- configuration -------------------------------------------------------

  private get issuer(): string | null {
    const base = this.config.get<string>('KEYCLOAK_URL')?.trim();
    const realm = this.config.get<string>('KEYCLOAK_REALM', 'uchub')?.trim();
    if (!base || !realm) return null;
    return `${base.replace(/\/+$/, '')}/realms/${realm}`;
  }

  private get clientId(): string | null {
    return this.config.get<string>('KEYCLOAK_CLIENT_ID')?.trim() || null;
  }

  private get clientSecret(): string | null {
    return this.config.get<string>('KEYCLOAK_CLIENT_SECRET')?.trim() || null;
  }

  private get frontendBase(): string {
    return (this.config.get<string>('FRONTEND_URL') ?? '').trim().replace(/\/+$/, '');
  }

  /** The registered redirect address: the sign-in callback, the only one certain. */
  private redirectUri(): string | null {
    const configured = this.config.get<string>(
      'KEYCLOAK_CALLBACK_URL',
      '/api/v1/auth/keycloak/callback',
    );
    if (/^https?:\/\//i.test(configured)) return configured;
    return this.frontendBase ? `${this.frontendBase}${configured}` : null;
  }

  // ---- start (the link-url answer) -----------------------------------------

  /**
   * Step a. Returns the authorization address, or null when it cannot be made
   * (no Keycloak, no secret, no keycloakId, no address). Sets the sealed cookie.
   */
  start(user: User, alias: LinkAlias, res: any): string | null {
    const subject = user.keycloakId?.trim();
    const email = user.email?.trim();
    if (!subject || !email) return null;
    return this.issueLeg(res, 'who', subject, alias, email);
  }

  private issueLeg(
    res: any,
    purpose: LinkPayload['p'],
    subject: string,
    alias: LinkAlias,
    loginHint: string,
  ): string | null {
    const issuer = this.issuer;
    const clientId = this.clientId;
    const redirectUri = this.redirectUri();
    if (!issuer || !clientId || !redirectUri) return null;

    const fresh = AccountLinkStateStore.fresh();
    const payload: LinkPayload = {
      p: purpose,
      ...fresh,
      k: subject,
      a: alias,
      e: this.store.now() + 10 * 60 * 1000,
    };
    if (!this.store.issue(res, payload)) return null;

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid',
      state: payload.h,
      nonce: payload.n,
      code_challenge: createHash('sha256').update(payload.v).digest('base64url'),
      code_challenge_method: 'S256',
    });
    if (loginHint) params.set('login_hint', loginHint);
    if (purpose === 'do') params.set('kc_action', `idp_link:${alias}`);
    return `${issuer}/protocol/openid-connect/auth?${params.toString()}`;
  }

  // ---- callback ---------------------------------------------------------------

  /** The sealed leg this callback answers, or null (then it is a sign-in answer). */
  claims(req: any): LinkPayload | null {
    return this.store.peek(req, req?.query?.state);
  }

  /** A late answer, an older tab or a forged prefix: only a redirect, nothing is touched. */
  expired(res: any): void {
    this.logger.warn('account link answer with no live attempt (expired)');
    return res.redirect(`${this.frontendBase}/accounts?link_error=${'expired' satisfies LinkErrorWord}`);
  }

  /** Finish one leg. Always ends in a redirect to the accounts page. */
  async complete(req: any, res: any, claim: LinkPayload): Promise<void> {
    this.store.spend(res, claim);
    const outcome = await this.decide(req, claim, res);
    if (outcome.next) return res.redirect(outcome.next);
    const query = outcome.error
      ? `link_error=${outcome.error}`
      : `linked=${PROVIDER_OF_ALIAS[claim.a]}`;
    return res.redirect(`${this.frontendBase}/accounts?${query}`);
  }

  private async decide(
    req: any,
    claim: LinkPayload,
    res: any,
  ): Promise<{ next?: string; error?: LinkErrorWord }> {
    const leg = claim.p;
    const q = req?.query ?? {};
    const status = typeof q.kc_action_status === 'string' ? q.kc_action_status : '';
    const hasError = (typeof q.error === 'string' && q.error !== '') || status === 'error';

    // F1: after leg b the link may exist already. Only two answers say that
    // nothing changed: an explicit cancel, and an explicit error of Keycloak
    // without success. Everything else on that leg is "unconfirmed".
    const doubt: LinkErrorWord = leg === 'do' ? 'unconfirmed' : 'failed';
    if (leg === 'do') {
      if (status === 'cancelled') return this.refuse(leg, 'cancelled', 'cancelled');
      if (hasError && status !== 'success') return this.refuse(leg, 'failed', 'keycloak error');
    }

    const session = await this.sessionSubject(req);
    if (session === LOOKUP_FAILED) {
      // a database fault is not a verdict on the person's session
      return this.refuse(leg, leg === 'do' ? 'unconfirmed' : 'failed', 'session lookup failed');
    }
    if (!session)
      return this.refuse(leg, leg === 'do' ? 'unconfirmed' : 'not_logged_in', 'no session'); // check:no-session
    if (session !== claim.k)
      return this.refuse(leg, leg === 'do' ? 'unconfirmed' : 'other_person', 'session changed'); // check:session

    if (hasError) return this.refuse(leg, doubt, 'keycloak error'); // check:error-param
    const code = typeof q.code === 'string' && q.code ? q.code : null;
    if (!code) return this.refuse(leg, doubt, 'no code'); // check:code-param

    const claims = await this.idTokenClaims(code, claim);
    if (!claims) return this.refuse(leg, doubt, 'no verified ID token'); // check:id-token
    if (claims.sub !== claim.k) {
      // leg b: the link may belong to somebody else now; say so in the line.
      const why = leg === 'do' ? 'subject of leg b differs from the person' : 'subject differs';
      return this.refuse(leg, leg === 'do' ? 'unconfirmed' : 'other_person', why); // check:subject
    }

    if (leg === 'who') {
      const next = this.issueLeg(res, 'do', claim.k, claim.a, this.loginHintOf(claims));
      return next ? { next } : this.refuse(leg, 'failed', 'next leg not issued');
    }

    if (status !== 'success') return this.refuse(leg, 'unconfirmed', 'status not success'); // check:status
    return {};
  }

  private refuse(leg: string, error: LinkErrorWord, why: string): { error: LinkErrorWord } {
    this.logger.warn(`account link (${leg}) not completed (${error}): ${why}`);
    return { error };
  }

  /** The email for the second leg's login_hint is the one in the ID token. */
  private loginHintOf(claims: Record<string, unknown>): string {
    return typeof claims.email === 'string' ? claims.email : '';
  }

  /**
   * Subject of our own session: the HttpOnly access_token cookie, a session
   * token we signed ourselves (HS256, JWT_SECRET), carries uc_uid = keycloakId.
   */
  private async sessionSubject(req: any): Promise<string | null | typeof LOOKUP_FAILED> {
    const secret = this.config.get<string>('JWT_SECRET');
    const raw = readRawCookie(req?.headers?.cookie, 'access_token');
    if (!secret || !raw) return null;
    try {
      const token = decodeURIComponent(raw);
      const payload = jsonwebtoken.verify(token, secret, { algorithms: ['HS256'] }) as Record<
        string,
        unknown
      >;
      // the same predicate as AuthService.calendarSessionUser: a human session
      if (payload.act !== undefined) return null;
      if (typeof payload.sub === 'string' && payload.sub.startsWith('agent:')) return null;
      if (!payload.login_sub || payload.login_sub !== payload.uc_uid) return null;
      if (!this.issuer || payload.login_iss !== this.issuer) return null;
      if (typeof payload.uc_uid !== 'string' || !payload.uc_uid) return null;
      if (typeof payload.sub !== 'string' || !payload.sub || !this.prisma) return null;
      // the person must still exist, be active and own this Keycloak subject
      let user: { isActive?: boolean; keycloakId?: string | null } | null;
      try {
        user = await this.prisma.user.findUnique({ where: { id: payload.sub } });
      } catch {
        return LOOKUP_FAILED;
      }
      return user?.isActive && user.keycloakId === payload.login_sub ? payload.uc_uid : null;
    } catch {
      return null;
    }
  }

  // ---- token exchange and ID token ------------------------------------------

  /**
   * Exchange the code and verify the ID token. Everything else in the token
   * answer (access and refresh token) is dropped here, unread and unlogged.
   */
  private async idTokenClaims(
    code: string,
    claim: LinkPayload,
  ): Promise<Record<string, unknown> | null> {
    const issuer = this.issuer;
    const clientId = this.clientId;
    const redirectUri = this.redirectUri();
    if (!issuer || !clientId || !redirectUri) return null;

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: claim.v,
    });
    const secret = this.clientSecret;
    if (secret) form.set('client_secret', secret);

    let idToken: unknown;
    try {
      const response = await fetch(`${issuer}/protocol/openid-connect/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs()),
      });
      if (!response.ok) return null; // check:exchange-status
      idToken = ((await response.json()) as Record<string, unknown>)?.id_token;
    } catch (err) {
      this.logger.warn(`account link token exchange failed: ${(err as Error).name}`);
      return null;
    }
    if (typeof idToken !== 'string' || !idToken) return null;

    try {
      const claims = (await this.verifyIdToken(idToken, issuer, clientId)) as Record<
        string,
        unknown
      >;
      if (claims.nonce !== claim.n) return null; // check:nonce
      if (typeof claims.sub !== 'string' || !claims.sub) return null;
      return claims;
    } catch (err) {
      this.logger.warn(`account link ID token refused: ${(err as Error).name}`);
      return null;
    }
  }

  private timeoutMs(): number {
    const n = Number(this.config.get<string>('KEYCLOAK_TIMEOUT_MS'));
    return Number.isFinite(n) && n > 0 ? n : 10000;
  }

  private jwksFor(issuer: string): JwksClient {
    const uri = `${issuer}/protocol/openid-connect/certs`;
    if (!this.jwks || this.jwks.uri !== uri) {
      this.jwks = {
        uri,
        client: jwksClient({
          jwksUri: uri,
          cache: true,
          cacheMaxAge: 10 * 60 * 1000,
          rateLimit: true,
          jwksRequestsPerMinute: 12,
        }),
      };
    }
    return this.jwks.client;
  }

  /** Signature, issuer, audience and expiry, the way the repo checks realm tokens. */
  private async verifyIdToken(token: string, issuer: string, clientId: string): Promise<unknown> {
    const decoded = jsonwebtoken.decode(token, { complete: true });
    const kid = decoded?.header?.kid;
    if (!kid) throw new Error('ID token names no key');
    const key = await this.jwksFor(issuer).getSigningKey(kid);
    return jsonwebtoken.verify(token, key.getPublicKey(), {
      algorithms: ['RS256'], // check:algorithm
      issuer, // check:issuer
      audience: clientId, // check:audience
      ignoreExpiration: false, // check:expiry
      clockTolerance: 30,
    });
  }
}
