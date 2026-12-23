import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { User } from '@prisma/client';
import { createHash, generateKeyPairSync, KeyObject, randomUUID } from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as jsonwebtoken from 'jsonwebtoken';
import { AccountLinkService } from './account-link.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuthController } from './auth.controller';
import { KeycloakAuthGuard } from './guards/keycloak-auth.guard';
import { OAuthStateCookieStore } from './strategies/oauth-state-cookie.store';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';

/**
 * EO-CONNECT-LINK-2. No network beyond a fake sign-in server on loopback that
 * signs real RS256 ID tokens. The real guard, the real controller callback and
 * the real AccountLinkService run; the browser is a small cookie jar.
 */

const ACCESS = 'ACCESS-TOKEN-SECRET-VALUE';
const REFRESH = 'REFRESH-TOKEN-SECRET-VALUE';
const CLIENT_SECRET = 'client-secret-value';
const JWT_SECRET = 'unit-test-signing-secret';
const FRONTEND = 'https://mail.example.com';
const CALLBACK = `${FRONTEND}/api/v1/auth/keycloak/callback`;
const COOKIE = '__Host-eo_link_state';

const ALICE = 'kc-sub-alice';
const BOB = 'kc-sub-bob';

interface IssuedCode {
  sub: string;
  nonce: string;
  challenge: string;
  redirectUri: string;
}

class FakeSignIn {
  server!: http.Server;
  issuer = '';
  readonly key = generateKeyPairSync('rsa', { modulusLength: 2048 });
  readonly otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
  readonly kid = 'kid-1';
  readonly codes = new Map<string, IssuedCode>();
  tokenCalls = 0;
  /** what the next token answers do, per test */
  tokenMode: 'ok' | 'fail' | 'no-id-token' | 'error-with-id-token' = 'ok';
  claimsOverride: Record<string, unknown> = {};
  signWith: KeyObject = this.key.privateKey;
  signAlg: 'RS256' | 'RS384' | 'HS256' = 'RS256';
  readonly issuedIdTokens: string[] = [];

  async start() {
    this.server = http.createServer((req, res) => {
      if (req.url?.endsWith('/certs')) {
        const jwk = this.key.publicKey.export({ format: 'jwk' });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ keys: [{ ...jwk, kid: this.kid, use: 'sig', alg: 'RS256' }] }));
        return;
      }
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        this.tokenCalls += 1;
        const form = new URLSearchParams(body);
        const issued = this.codes.get(form.get('code') ?? '');
        res.setHeader('content-type', 'application/json');
        if (this.tokenMode === 'error-with-id-token' && issued) {
          res.statusCode = 400;
          res.end(JSON.stringify({ id_token: this.signIdToken(issued) }));
          return;
        }
        if (
          this.tokenMode === 'fail' ||
          !issued ||
          form.get('client_secret') !== CLIENT_SECRET ||
          form.get('redirect_uri') !== issued.redirectUri ||
          createHash('sha256')
            .update(form.get('code_verifier') ?? '')
            .digest('base64url') !== issued.challenge
        ) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        this.codes.delete(form.get('code') as string);
        const out: Record<string, unknown> = { access_token: ACCESS, refresh_token: REFRESH };
        if (this.tokenMode !== 'no-id-token') out.id_token = this.signIdToken(issued);
        res.end(JSON.stringify(out));
      });
    });
    await new Promise<void>((ok) => this.server.listen(0, '127.0.0.1', ok));
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/realms/uchub`;
  }

  stop() {
    this.server.close();
  }

  reset() {
    this.tokenCalls = 0;
    this.tokenMode = 'ok';
    this.claimsOverride = {};
    this.signWith = this.key.privateKey;
    this.signAlg = 'RS256';
    this.codes.clear();
    this.issuedIdTokens.length = 0;
  }

  private signIdToken(issued: IssuedCode): string {
    const claims = {
      iss: this.issuer,
      aud: 'email-ops',
      sub: issued.sub,
      nonce: issued.nonce,
      email: 'alice@example.com',
      ...this.claimsOverride,
    };
    const token =
      this.signAlg === 'HS256'
        ? jsonwebtoken.sign(claims, this.key.publicKey.export({ type: 'spki', format: 'pem' }), {
            algorithm: 'HS256',
            keyid: this.kid,
            expiresIn: 300,
          } as jsonwebtoken.SignOptions)
        : jsonwebtoken.sign(claims, this.signWith, {
            algorithm: this.signAlg,
            keyid: this.kid,
            ...('exp' in this.claimsOverride ? {} : { expiresIn: 300 }),
          });
    this.issuedIdTokens.push(token);
    return token;
  }

  /**
   * What the sign-in server does with an authorization address for a browser
   * whose sign-in session (or fresh sign-in) belongs to `sub`.
   */
  authorize(url: string, sub: string, extra: Record<string, string> = {}) {
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe(`${this.issuer}/protocol/openid-connect/auth`);
    const code = randomUUID();
    this.codes.set(code, {
      sub,
      nonce: u.searchParams.get('nonce') as string,
      challenge: u.searchParams.get('code_challenge') as string,
      redirectUri: u.searchParams.get('redirect_uri') as string,
    });
    return { code, state: u.searchParams.get('state') as string, ...extra };
  }
}

/** A browser: a cookie jar fed by res.cookie / res.clearCookie. */
class Browser {
  jar = new Map<string, string>();
  setCookies: string[] = [];
  session: string | null;

  static issuer = '';

  constructor(sessionSub: string | null = ALICE, loginIss: string | undefined = Browser.issuer) {
    this.session = sessionSub
      ? jsonwebtoken.sign(
          { sub: `user-${sessionSub}`, uc_uid: sessionSub, login_sub: sessionSub, login_iss: loginIss },
          JWT_SECRET,
          {
            algorithm: 'HS256',
            expiresIn: 3600,
          },
        )
      : null;
    if (this.session) this.jar.set('access_token', this.session);
  }

  header(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  res() {
    const out: { redirect?: string } = {};
    const res = {
      cookie: (name: string, value: string, options: any) => {
        this.setCookies.push(name);
        expect(options).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/' });
        this.jar.set(name, value);
      },
      clearCookie: (name: string) => {
        this.jar.delete(name);
      },
      redirect: (url: string) => {
        out.redirect = url;
      },
    };
    return { res, out };
  }
}

describe('EO-CONNECT-LINK-2 two-step account link', () => {
  const kc = new FakeSignIn();
  const storedRefreshToken = Buffer.from('stored-offline-refresh-token-AAA');
  let storedBefore: Buffer;
  let sensitiveCalls: string[];
  let logged: string[];
  let sinkSpies: jest.SpyInstance[];

  function configFor(values: Record<string, string | undefined> = {}) {
    const all: Record<string, string | undefined> = {
      KEYCLOAK_URL: kc.issuer.replace('/realms/uchub', ''),
      KEYCLOAK_REALM: 'uchub',
      KEYCLOAK_CLIENT_ID: 'email-ops',
      KEYCLOAK_CLIENT_SECRET: CLIENT_SECRET,
      JWT_SECRET,
      FRONTEND_URL: FRONTEND,
      ...values,
    };
    return { get: (key: string, fallback?: string) => all[key] ?? fallback } as ConfigService;
  }

  /** Every call on these doubles is recorded: the link path must make none. */
  function tripwire(name: string): any {
    return new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (prop === 'then') return undefined;
          return (..._args: unknown[]) => {
            sensitiveCalls.push(`${name}.${String(prop)}`);
            return Promise.resolve(undefined);
          };
        },
      },
    );
  }

  const inactiveUsers = new Set<string>();
  let lookupFails = false;
  const fakePrisma = {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        if (lookupFails) throw new Error('db down');
        return where.id.startsWith('user-')
          ? { id: where.id, isActive: !inactiveUsers.has(where.id), keycloakId: where.id.slice(5) }
          : null;
      },
    },
  } as unknown as PrismaService;

  function build(values?: Record<string, string | undefined>) {
    inactiveUsers.clear();
    lookupFails = false;
    const link = new AccountLinkService(configFor(values), fakePrisma);
    const guard = new KeycloakAuthGuard(link);
    const authService = tripwire('authService');
    const controller = new AuthController(
      authService,
      configFor(values),
      tripwire('membership'),
      tripwire('broker'),
      tripwire('prisma'),
      link,
    );
    return { link, guard, controller };
  }

  const alice = {
    id: 'local-user',
    email: 'alice@example.com',
    keycloakId: ALICE,
  } as unknown as User;

  let passportDeferred: jest.SpyInstance;

  beforeAll(async () => {
    await kc.start();
    Browser.issuer = kc.issuer;
  });
  afterAll(() => kc.stop());

  beforeEach(() => {
    kc.reset();
    sensitiveCalls = [];
    logged = [];
    storedBefore = Buffer.from(storedRefreshToken);
    sinkSpies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      }),
    );
    sinkSpies.push(
      jest.spyOn(console, 'log').mockImplementation((...a) => void logged.push(a.join(' '))),
      jest.spyOn(console, 'warn').mockImplementation((...a) => void logged.push(a.join(' '))),
      jest.spyOn(console, 'error').mockImplementation((...a) => void logged.push(a.join(' '))),
    );
    // The sign-in strategy is not registered in a unit test: what the guard
    // would hand to passport is recorded instead.
    passportDeferred = jest
      .spyOn(Object.getPrototypeOf(KeycloakAuthGuard.prototype), 'canActivate')
      .mockReturnValue('PASSPORT' as never);
  });

  afterEach(() => {
    // Invariants of EVERY case: the stored offline refresh token is byte for
    // byte the same, nothing touched the sign-in / user / token-store code, and
    // no token, code, state or secret reached a log line.
    expect(Buffer.compare(storedRefreshToken, storedBefore)).toBe(0);
    expect(sensitiveCalls).toEqual([]);
    const text = logged.join('\n');
    for (const secret of [ACCESS, REFRESH, CLIENT_SECRET, JWT_SECRET, ...kc.issuedIdTokens]) {
      expect(text).not.toContain(secret);
    }
    sinkSpies.forEach((s) => s.mockRestore());
    passportDeferred.mockRestore();
  });

  /** Run the callback the way Nest does: the guard, then the controller. */
  async function callback(
    parts: ReturnType<typeof build>,
    browser: Browser,
    query: Record<string, string | undefined>,
  ) {
    const { res, out } = browser.res();
    const req: any = { query, headers: { cookie: browser.header() }, res };
    const ctx: any = { switchToHttp: () => ({ getRequest: () => req }) };
    const verdict = parts.guard.canActivate(ctx);
    if (verdict === 'PASSPORT') return { deferredToSignIn: true as const, redirect: undefined };
    await parts.controller.keycloakCallback(req, res);
    return { deferredToSignIn: false as const, redirect: out.redirect as string };
  }

  function start(
    parts: ReturnType<typeof build>,
    browser: Browser,
    user: User = alice,
    alias: any = 'google',
  ) {
    const { res } = browser.res();
    return parts.link.start(user, alias, res) as string;
  }

  /** Leg a for a browser whose sign-in server session is `sub`; returns the leg-b url. */
  async function legA(parts: ReturnType<typeof build>, browser: Browser, sub: string) {
    const url = start(parts, browser);
    const answer = await callback(parts, browser, kc.authorize(url, sub));
    return { url, answer };
  }

  it('walks a then b and ends at linked=gmail', async () => {
    const parts = build();
    const browser = new Browser();
    const urlA = start(parts, browser);

    const a = new URL(urlA);
    expect(`${a.origin}${a.pathname}`).toBe(`${kc.issuer}/protocol/openid-connect/auth`);
    expect(a.searchParams.get('scope')).toBe('openid');
    expect(a.searchParams.get('kc_action')).toBeNull();
    expect(a.searchParams.get('login_hint')).toBe('alice@example.com');
    expect(a.searchParams.get('code_challenge_method')).toBe('S256');
    expect(a.searchParams.get('response_type')).toBe('code');
    expect(a.searchParams.get('redirect_uri')).toBe(CALLBACK);
    expect(a.searchParams.get('state')).toMatch(/^eolk\.[A-Za-z0-9_-]{32}$/);
    expect(browser.setCookies).toEqual([COOKIE]);
    expect(browser.jar.get(COOKIE)).not.toContain(a.searchParams.get('state') as string);

    const stepA = await callback(parts, browser, kc.authorize(urlA, ALICE));
    expect(stepA.deferredToSignIn).toBe(false);
    const b = new URL(stepA.redirect as string);
    expect(b.searchParams.get('kc_action')).toBe('idp_link:google');
    expect(b.searchParams.get('scope')).toBe('openid');
    expect(b.searchParams.get('state')).not.toBe(a.searchParams.get('state'));
    expect(b.searchParams.get('nonce')).not.toBe(a.searchParams.get('nonce'));
    expect(b.searchParams.get('redirect_uri')).toBe(CALLBACK);

    const stepB = await callback(
      parts,
      browser,
      kc.authorize(stepA.redirect as string, ALICE, { kc_action_status: 'success' }),
    );
    expect(stepB.redirect).toBe(`${FRONTEND}/accounts?linked=gmail`);
    expect(kc.tokenCalls).toBe(2);
    expect(browser.jar.has(COOKIE)).toBe(false);
    // The sign-in cookie, the session and the sign-in code were never touched.
    expect(browser.setCookies).not.toContain('access_token');
    expect(browser.jar.get('access_token')).toBe(browser.session);
  });

  it('links microsoft with the microsoft alias', async () => {
    const parts = build();
    const browser = new Browser();
    const url = start(parts, browser, alice, 'microsoft');
    const next = (await callback(parts, browser, kc.authorize(url, ALICE))).redirect as string;
    expect(new URL(next).searchParams.get('kc_action')).toBe('idp_link:microsoft');
    const done = await callback(
      parts,
      browser,
      kc.authorize(next, ALICE, { kc_action_status: 'success' }),
    );
    expect(done.redirect).toBe(`${FRONTEND}/accounts?linked=microsoft`);
  });

  describe('other person', () => {
    it('in a: the browser at the sign-in server is somebody else; nothing is linked', async () => {
      const parts = build();
      const browser = new Browser();
      const { answer } = await legA(parts, browser, BOB);
      expect(answer.redirect).toBe(`${FRONTEND}/accounts?link_error=other_person`);
      expect(browser.jar.has(COOKIE)).toBe(false);
      expect(browser.setCookies).toEqual([COOKIE]); // only the start; leg b never issued
    });

    it('in b: the person changed between the legs; unconfirmed, with its own WARN line', async () => {
      const parts = build();
      const browser = new Browser();
      const { answer } = await legA(parts, browser, ALICE);
      const done = await callback(
        parts,
        browser,
        kc.authorize(answer.redirect as string, BOB, { kc_action_status: 'success' }),
      );
      // F1: after leg b the link may exist already, so this never says "nothing changed"
      expect(done.redirect).toBe(`${FRONTEND}/accounts?link_error=unconfirmed`);
      expect(logged.join('\n')).toContain('subject of leg b differs');
    });

    it('our own session is another person in leg a: other_person, no exchange', async () => {
      const parts = build();
      const browser = new Browser();
      const url = start(parts, browser);
      browser.jar.set('access_token', new Browser(BOB).session as string);
      const r = await callback(parts, browser, kc.authorize(url, ALICE));
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=other_person`);
      expect(kc.tokenCalls).toBe(0);
    });

    it('our own session is another person in leg b: unconfirmed, no exchange', async () => {
      const parts = build();
      const browser = new Browser();
      const { answer } = await legA(parts, browser, ALICE);
      browser.jar.set('access_token', new Browser(BOB).session as string);
      const before = kc.tokenCalls;
      const done = await callback(
        parts,
        browser,
        kc.authorize(answer.redirect as string, ALICE, { kc_action_status: 'success' }),
      );
      expect(done.redirect).toBe(`${FRONTEND}/accounts?link_error=unconfirmed`);
      expect(kc.tokenCalls).toBe(before);
    });

    it('our session ended before leg b: unconfirmed, not "not_logged_in"', async () => {
      const parts = build();
      const browser = new Browser();
      const { answer } = await legA(parts, browser, ALICE);
      browser.jar.delete('access_token');
      const before = kc.tokenCalls;
      const done = await callback(
        parts,
        browser,
        kc.authorize(answer.redirect as string, ALICE, { kc_action_status: 'success' }),
      );
      expect(done.redirect).toBe(`${FRONTEND}/accounts?link_error=unconfirmed`);
      expect(kc.tokenCalls).toBe(before);
    });

    it('a session of another issuer is no session (login_iss check)', async () => {
      const parts = build();
      const browser = new Browser(ALICE, 'https://other.example.com/realms/x');
      const url = start(parts, browser);
      const done = await callback(parts, browser, kc.authorize(url, ALICE));
      expect(done.redirect).toBe(`${FRONTEND}/accounts?link_error=not_logged_in`);
      expect(kc.tokenCalls).toBe(0);
    });

    it('a deactivated user is no session (active check)', async () => {
      const parts = build();
      const browser = new Browser();
      const url = start(parts, browser);
      inactiveUsers.add(`user-${ALICE}`);
      const done = await callback(parts, browser, kc.authorize(url, ALICE));
      expect(done.redirect).toBe(`${FRONTEND}/accounts?link_error=not_logged_in`);
      expect(kc.tokenCalls).toBe(0);
    });

    it('leg a: a database fault in the session lookup is failed, not not_logged_in', async () => {
      const parts = build();
      const browser = new Browser();
      const url = start(parts, browser);
      lookupFails = true;
      const done = await callback(parts, browser, kc.authorize(url, ALICE));
      expect(done.redirect).toBe(`${FRONTEND}/accounts?link_error=failed`);
      expect(kc.tokenCalls).toBe(0);
      expect(logged.join('\n')).toContain('session lookup failed');
    });

    it('leg a: a session whose sub has no user row is not_logged_in', async () => {
      const parts = build();
      const browser = new Browser();
      const url = start(parts, browser);
      browser.jar.set(
        'access_token',
        jsonwebtoken.sign({ sub: 'ghost', uc_uid: ALICE, login_sub: ALICE, login_iss: Browser.issuer }, JWT_SECRET, {
          algorithm: 'HS256',
          expiresIn: 3600,
        }),
      );
      const done = await callback(parts, browser, kc.authorize(url, ALICE));
      expect(done.redirect).toBe(`${FRONTEND}/accounts?link_error=not_logged_in`);
      expect(kc.tokenCalls).toBe(0);
    });

    it('leg b: a database fault in the session lookup is unconfirmed', async () => {
      const parts = build();
      const browser = new Browser();
      const { answer } = await legA(parts, browser, ALICE);
      lookupFails = true;
      const before = kc.tokenCalls;
      const done = await callback(
        parts,
        browser,
        kc.authorize(answer.redirect as string, ALICE, { kc_action_status: 'success' }),
      );
      expect(done.redirect).toBe(`${FRONTEND}/accounts?link_error=unconfirmed`);
      expect(kc.tokenCalls).toBe(before);
      expect(logged.join('\n')).toContain('session lookup failed');
    });

    it('no session of ours at all in leg a: not_logged_in, no exchange', async () => {
      const parts = build();
      const browser = new Browser();
      const url = start(parts, browser);
      browser.jar.delete('access_token');
      const done = await callback(parts, browser, kc.authorize(url, ALICE));
      expect(done.redirect).toBe(`${FRONTEND}/accounts?link_error=not_logged_in`);
      expect(kc.tokenCalls).toBe(0);
    });
  });

  describe('the state is used, old or foreign', () => {
    it('a used state is not a link answer any more (single use)', async () => {
      const parts = build();
      const browser = new Browser();
      const url = start(parts, browser);
      const query = kc.authorize(url, ALICE);
      const keep = browser.header();
      await callback(parts, browser, query);
      const replay = { ...browser, header: () => keep } as unknown as Browser;
      replay.res = browser.res.bind(browser);
      const again = await callback(parts, replay, { ...query, code: 'replayed' });
      expect(again.deferredToSignIn).toBe(false);
      expect(again.redirect).toBe(`${FRONTEND}/accounts?link_error=expired`);
      expect(kc.tokenCalls).toBe(1);
    });

    it('an old state (cookie expired) ends at expired, links nothing', async () => {
      const parts = build();
      const browser = new Browser();
      const url = start(parts, browser);
      const u = new URL(url);
      const expired = parts.link.store.seal({
        p: 'who',
        h: u.searchParams.get('state') as string,
        v: 'verifier',
        n: u.searchParams.get('nonce') as string,
        k: ALICE,
        a: 'google',
        e: Date.now() - 1000,
      });
      browser.jar.set(COOKIE, expired as string);
      const r = await callback(parts, browser, kc.authorize(url, ALICE));
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=expired`);
      expect(kc.tokenCalls).toBe(0);
    });

    it('a foreign state (another browser, or a guess) is not a link answer', async () => {
      const parts = build();
      const mine = new Browser();
      start(parts, mine);
      const other = new Browser();
      const otherUrl = start(parts, other);
      // an older tab: the state has the link prefix, no live cookie claims it
      const r = await callback(parts, mine, kc.authorize(otherUrl, ALICE));
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=expired`);
      const guess = await callback(parts, mine, { code: 'x', state: 'guessed-state' });
      expect(guess.deferredToSignIn).toBe(true);
      const none = await callback(parts, mine, { code: 'x' });
      expect(none.deferredToSignIn).toBe(true);
      expect(kc.tokenCalls).toBe(0);
    });

    it('a tampered cookie is not a link answer', async () => {
      const parts = build();
      const browser = new Browser();
      const url = start(parts, browser);
      const value = browser.jar.get(COOKIE) as string;
      browser.jar.set(COOKIE, `${value.slice(0, -2)}AA`);
      const r = await callback(parts, browser, kc.authorize(url, ALICE));
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=expired`);
      expect(kc.tokenCalls).toBe(0);
    });

    it('a late answer (nothing in the browser at all) ends at expired, never a bare 400', async () => {
      const parts = build();
      const browser = new Browser();
      const url = start(parts, browser);
      browser.jar.delete(COOKIE);
      const r = await callback(parts, browser, kc.authorize(url, ALICE));
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=expired`);
      expect(kc.tokenCalls).toBe(0);
    });

    it('a forged prefix leads only to the expired redirect and spares a sign-in beside it', async () => {
      const parts = build();
      const browser = new Browser();
      const si = (() => {
        const store = new OAuthStateCookieStore({ secret: () => JWT_SECRET, secure: () => true });
        let value = '';
        store.store(
          { res: { cookie: (_n: string, v: string) => (value = v) } } as any,
          'v',
          null,
          null,
          () => undefined,
        );
        return value;
      })();
      browser.jar.set('__Host-eo_oauth_state', si);
      const r = await callback(parts, browser, {
        code: 'forged',
        state: 'eolk.forged-by-somebody',
      });
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=expired`);
      expect(kc.tokenCalls).toBe(0);
      expect(browser.jar.get('__Host-eo_oauth_state')).toBe(si); // the sign-in cookie is untouched
      expect(browser.jar.has('access_token')).toBe(true);
    });
  });

  describe('a sign-in answer and a link answer are never mixed up', () => {
    const signIn = () =>
      new OAuthStateCookieStore({ secret: () => JWT_SECRET, secure: () => true });

    function beginSignIn() {
      let value = '';
      let handle = '';
      const req: any = { res: { cookie: (_n: string, v: string) => (value = v) } };
      signIn().store(req, 'verifier', null, null, (_e, h) => (handle = h as string));
      return { value, handle };
    }

    it('a sign-in state and cookie on the link callback go to the sign-in guard', async () => {
      const parts = build();
      const browser = new Browser();
      const si = beginSignIn();
      browser.jar.set('__Host-eo_oauth_state', si.value);
      const plain = await callback(parts, browser, { code: 'c', state: si.handle });
      expect(plain.deferredToSignIn).toBe(true);
      // even with the sign-in cookie value dressed up as the link cookie
      browser.jar.set(COOKIE, si.value);
      const dressed = await callback(parts, browser, { code: 'c', state: si.handle });
      expect(dressed.deferredToSignIn).toBe(true);
      expect(kc.tokenCalls).toBe(0);
    });

    it('a stale link cookie does not break a real sign-in answer', async () => {
      const parts = build();
      const browser = new Browser();
      start(parts, browser);
      const si = beginSignIn();
      browser.jar.set('__Host-eo_oauth_state', si.value);
      const r = await callback(parts, browser, { code: 'c', state: si.handle });
      expect(r.deferredToSignIn).toBe(true);
    });

    it('a link state and cookie are refused by the sign-in store', async () => {
      const parts = build();
      const browser = new Browser();
      const url = start(parts, browser);
      const state = new URL(url).searchParams.get('state') as string;
      const results: unknown[] = [];
      const req: any = {
        headers: { cookie: `__Host-eo_oauth_state=${browser.jar.get(COOKIE)}` },
        res: { clearCookie: () => undefined },
      };
      signIn().verify(req, state, (_e, ok, info) => results.push(ok, info));
      expect(results[0]).toBe(false);
    });

    it('content sealed for the sign-in purpose is refused by the link cookie', async () => {
      const parts = build();
      const browser = new Browser();
      const url = start(parts, browser);
      const u = new URL(url);
      const forged = parts.link.store.seal({
        p: 'signin' as never,
        h: u.searchParams.get('state') as string,
        v: 'v',
        n: u.searchParams.get('nonce') as string,
        k: ALICE,
        a: 'google',
        e: Date.now() + 60000,
      });
      browser.jar.set(COOKIE, forged as string);
      const r = await callback(parts, browser, kc.authorize(url, ALICE));
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=expired`);
    });
  });

  describe('nonce and ID token', () => {
    it.each(['a', 'b'])('a wrong nonce is refused (leg %s)', async (leg) => {
      const parts = build();
      const browser = new Browser();
      const urlA = start(parts, browser);
      let target = urlA;
      if (leg === 'b') {
        target = (await callback(parts, browser, kc.authorize(urlA, ALICE))).redirect as string;
      }
      kc.claimsOverride = { nonce: 'not-the-nonce' };
      const r = await callback(
        parts,
        browser,
        kc.authorize(target, ALICE, { kc_action_status: 'success' }),
      );
      expect(r.redirect).toBe(
        `${FRONTEND}/accounts?link_error=${leg === 'b' ? 'unconfirmed' : 'failed'}`,
      );
    });

    const bad: Array<[string, () => void]> = [
      ['signed with another key', () => (kc.signWith = kc.otherKey.privateKey)],
      [
        'another issuer',
        () => (kc.claimsOverride = { iss: 'https://evil.example.com/realms/uchub' }),
      ],
      ['another audience', () => (kc.claimsOverride = { aud: 'some-other-client' })],
      [
        'already expired',
        () => (kc.claimsOverride = { exp: Math.floor(Date.now() / 1000) - 3600 }),
      ],
      ['a different algorithm (RS384)', () => (kc.signAlg = 'RS384')],
      ['the public key used as an HMAC secret', () => (kc.signAlg = 'HS256')],
    ];
    it.each(bad)('an ID token %s is refused in leg a', async (_name, tamper) => {
      const parts = build();
      const browser = new Browser();
      const url = start(parts, browser);
      tamper();
      const r = await callback(parts, browser, kc.authorize(url, ALICE));
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=failed`);
    });

    it.each(bad)('an ID token %s is refused in leg b', async (_name, tamper) => {
      const parts = build();
      const browser = new Browser();
      const { answer } = await legA(parts, browser, ALICE);
      tamper();
      const r = await callback(
        parts,
        browser,
        kc.authorize(answer.redirect as string, ALICE, { kc_action_status: 'success' }),
      );
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=unconfirmed`);
    });
  });

  describe('what Keycloak answers in leg b', () => {
    async function inB(extra: Record<string, string>, omit: string[] = []) {
      const parts = build();
      const browser = new Browser();
      const { answer } = await legA(parts, browser, ALICE);
      const query: Record<string, any> = kc.authorize(answer.redirect as string, ALICE, extra);
      for (const key of omit) delete query[key];
      const before = kc.tokenCalls;
      const r = await callback(parts, browser, query);
      return { r, exchanged: kc.tokenCalls - before };
    }

    it('cancelled', async () => {
      const { r } = await inB({ kc_action_status: 'cancelled' });
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=cancelled`);
    });
    it('error status', async () => {
      const { r } = await inB({ kc_action_status: 'error' });
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=failed`);
    });
    it('no status at all is not a success and not a certain failure: unconfirmed', async () => {
      const { r } = await inB({});
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=unconfirmed`);
    });
    it('cancelled without a code says cancelled', async () => {
      const { r, exchanged } = await inB({ kc_action_status: 'cancelled' }, ['code']);
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=cancelled`);
      expect(exchanged).toBe(0);
    });
    it('an error without a code says failed', async () => {
      const { r, exchanged } = await inB({ error: 'server_error' }, ['code']);
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=failed`);
      expect(exchanged).toBe(0);
    });
    it('an error answer is failed and the code is not exchanged', async () => {
      const { r, exchanged } = await inB({ error: 'access_denied' });
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=failed`);
      expect(exchanged).toBe(0);
    });
    it('success without a code is unconfirmed and nothing is exchanged', async () => {
      const { r, exchanged } = await inB({ kc_action_status: 'success' }, ['code']);
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=unconfirmed`);
      expect(exchanged).toBe(0);
    });
  });

  describe('leg a answers with an error', () => {
    it('error param or no code: failed, nothing exchanged', async () => {
      for (const drop of [{ error: 'login_required' }, { code: undefined }]) {
        const parts = build();
        const browser = new Browser();
        const url = start(parts, browser);
        const query: Record<string, any> = { ...kc.authorize(url, ALICE), ...drop };
        if (query.code === undefined) delete query.code;
        const before = kc.tokenCalls;
        const r = await callback(parts, browser, query);
        expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=failed`);
        expect(kc.tokenCalls).toBe(before);
      }
    });
  });

  describe('the code exchange fails', () => {
    it.each(['fail', 'no-id-token', 'error-with-id-token'] as const)(
      '%s in leg a',
      async (mode) => {
        const parts = build();
        const browser = new Browser();
        const url = start(parts, browser);
        kc.tokenMode = mode;
        const r = await callback(parts, browser, kc.authorize(url, ALICE));
        expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=failed`);
      },
    );

    it.each(['fail', 'no-id-token', 'error-with-id-token'] as const)(
      '%s in leg b',
      async (mode) => {
        const parts = build();
        const browser = new Browser();
        const { answer } = await legA(parts, browser, ALICE);
        kc.tokenMode = mode;
        const r = await callback(
          parts,
          browser,
          kc.authorize(answer.redirect as string, ALICE, { kc_action_status: 'success' }),
        );
        expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=unconfirmed`);
      },
    );

    it('the sign-in server is unreachable: failed', async () => {
      const parts = build({ KEYCLOAK_URL: 'http://127.0.0.1:1', KEYCLOAK_TIMEOUT_MS: '500' });
      const browser = new Browser(ALICE, 'http://127.0.0.1:1/realms/uchub');
      const url = start(parts, browser);
      const query = {
        ...kc.authorize(url.replace('127.0.0.1:1', new URL(kc.issuer).host), ALICE),
      };
      const r = await callback(parts, browser, query);
      expect(r.redirect).toBe(`${FRONTEND}/accounts?link_error=failed`);
    });
  });

  describe('the start', () => {
    it('answers null without a keycloakId, an address, or Keycloak (self-hosted)', () => {
      const parts = build();
      const browser = new Browser();
      expect(start(parts, browser, { ...alice, keycloakId: null } as any)).toBeNull();
      expect(start(parts, browser, { ...alice, email: '' } as any)).toBeNull();
      const selfHosted = build({ KEYCLOAK_URL: '', KEYCLOAK_CLIENT_ID: '' });
      expect(start(selfHosted, browser)).toBeNull();
      const noSecret = build({ JWT_SECRET: '' });
      expect(start(noSecret, browser)).toBeNull();
    });

    it('the link-url service answer keeps its shape and refuses as today without Keycloak', async () => {
      const parts = build();
      const browser = new Browser();
      const { res } = browser.res();
      const svc = Object.create(ConnectedAccountsService.prototype) as any;
      svc.accountLink = parts.link;
      svc.logger = { warn: jest.fn() };
      const answer = await svc.getProviderLinkUrl(alice, 'gmail', res);
      expect(Object.keys(answer)).toEqual(['url']);
      expect(new URL(answer.url).searchParams.get('scope')).toBe('openid');
      svc.accountLink = build({ KEYCLOAK_URL: '' }).link;
      const refused = await svc.getProviderLinkUrl(alice, 'gmail', res).catch((e: any) => e);
      expect(refused.getStatus()).toBe(403);
      expect(refused.getResponse()).toMatchObject({
        code: 'link_unavailable',
        message: 'This account cannot be connected from here right now. Please contact support.',
      });
      expect(JSON.stringify(svc.logger.warn.mock.calls)).not.toContain('example.com');
    });
  });
});
