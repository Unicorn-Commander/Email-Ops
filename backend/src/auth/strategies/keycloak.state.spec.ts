import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { AuthService } from '../auth.service';
import { KeycloakAuthGuard } from '../guards/keycloak-auth.guard';
import { KeycloakStrategy } from './keycloak.strategy';
import { OAUTH_STATE_FAILURE, OAuthStateCookieStore } from './oauth-state-cookie.store';

/**
 * Sign-in `state` + PKCE (Kit F86). The strategy is driven directly with a
 * request that carries ONLY a raw Cookie header: nothing in this app populates
 * req.cookies, so a test that set req.cookies would prove nothing.
 */
describe('Keycloak sign-in state + PKCE', () => {
  function config(values: Record<string, string | undefined> = {}) {
    const all: Record<string, string | undefined> = {
      KEYCLOAK_URL: 'https://auth.example.com',
      KEYCLOAK_REALM: 'uchub',
      KEYCLOAK_CLIENT_ID: 'email-ops',
      KEYCLOAK_CLIENT_SECRET: 'client-secret',
      JWT_SECRET: 'unit-test-signing-secret',
      FRONTEND_URL: 'https://mail.example.com',
      ...values,
    };
    return { get: (key: string, fallback?: string) => all[key] ?? fallback } as ConfigService;
  }
  const authService = {
    validateKeycloakUser: jest.fn().mockResolvedValue({ id: 'u1' }),
    storeKcRefreshToken: jest.fn().mockResolvedValue(undefined),
  } as unknown as AuthService;

  type Outcome = {
    redirect?: string;
    fail?: { info: any; status?: number };
    error?: Error;
    success?: unknown;
    setCookies: Array<{ name: string; value: string; options: any }>;
    cleared: string[];
    tokenParams?: Record<string, string>;
  };

  /** Run one strategy.authenticate() and capture how passport would end it. */
  function run(
    strategy: any,
    request: { query?: Record<string, string>; cookie?: string },
  ): Promise<Outcome> {
    return new Promise((resolve) => {
      const out: Outcome = { setCookies: [], cleared: [] };
      const res = {
        cookie: (name: string, value: string, options: any) =>
          out.setCookies.push({ name, value, options }),
        clearCookie: (name: string) => out.cleared.push(name),
      };
      const req: any = {
        method: 'GET',
        url: '/api/v1/auth/keycloak',
        query: request.query ?? {},
        headers: { host: 'mail.example.com', ...(request.cookie ? { cookie: request.cookie } : {}) },
        connection: { encrypted: true },
        res,
      };
      const instance = Object.create(strategy);
      instance.redirect = (url: string) => resolve({ ...out, redirect: url });
      instance.fail = (info: any, status?: number) => resolve({ ...out, fail: { info, status } });
      instance.error = (error: Error) => resolve({ ...out, error });
      instance.success = (user: unknown) => resolve({ ...out, success: user });
      instance._oauth2 = Object.create(strategy._oauth2);
      instance._oauth2.getOAuthAccessToken = (_code: string, params: any, cb: any) => {
        out.tokenParams = params;
        cb(null, 'access-token', 'refresh-token', {});
      };
      instance.authenticate(req, {});
    });
  }

  async function beginLogin(strategy: any) {
    const started = await run(strategy, {});
    const url = new URL(started.redirect as string);
    const cookie = started.setCookies[0];
    return { url, cookie, header: `other=1; ${cookie.name}=${cookie.value}; access_token=x` };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ sub: 'kc-sub', email: 'ada@example.com' }),
    }) as never;
  });

  it('starts a login with a random state, a PKCE S256 challenge and a sealed cookie', async () => {
    const strategy = new KeycloakStrategy(config(), authService);
    const first = await beginLogin(strategy);
    const second = await beginLogin(strategy);

    expect(first.url.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(first.url.searchParams.get('state')).not.toBe(second.url.searchParams.get('state'));
    expect(first.url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(first.url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.cookie.name).toBe('__Host-eo_oauth_state');
    expect(first.cookie.options).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 600000,
    });
    // Sealed: neither the state nor anything readable is in the cookie value.
    expect(first.cookie.value).not.toContain(first.url.searchParams.get('state') as string);
  });

  it('completes the callback with the matching state and sends the PKCE verifier', async () => {
    const strategy = new KeycloakStrategy(config(), authService);
    const { url, header, cookie } = await beginLogin(strategy);

    const done = await run(strategy, {
      query: { code: 'auth-code', state: url.searchParams.get('state') as string },
      cookie: header,
    });

    expect(done.success).toEqual({ id: 'u1' });
    const verifier = done.tokenParams?.code_verifier as string;
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(
      url.searchParams.get('code_challenge'),
    );
    expect(done.cleared).toEqual([cookie.name]);
  });

  it('is single use: replaying the same state + cookie is refused', async () => {
    const strategy = new KeycloakStrategy(config(), authService);
    const { url, header } = await beginLogin(strategy);
    const query = { code: 'auth-code', state: url.searchParams.get('state') as string };

    expect((await run(strategy, { query, cookie: header })).success).toBeDefined();
    const replay = await run(strategy, { query, cookie: header });
    expect(replay.success).toBeUndefined();
    expect(replay.fail?.info.code).toBe(OAUTH_STATE_FAILURE);
    expect(replay.tokenParams).toBeUndefined();
  });

  it.each([
    ['a mismatched state', (state: string) => ({ code: 'c', state: `${state}x` }), true],
    ['an attacker state of another login', () => ({ code: 'c', state: 'A'.repeat(32) }), true],
    ['a missing state parameter', () => ({ code: 'c' }), true],
    ['a missing cookie', (state: string) => ({ code: 'c', state }), false],
  ])('refuses %s without exchanging the code', async (_name, query, withCookie) => {
    const strategy = new KeycloakStrategy(config(), authService);
    const { url, header } = await beginLogin(strategy);

    const done = await run(strategy, {
      query: query(url.searchParams.get('state') as string) as Record<string, string>,
      cookie: withCookie ? header : 'access_token=x',
    });

    expect(done.fail?.info.code).toBe(OAUTH_STATE_FAILURE);
    expect(done.tokenParams).toBeUndefined();
    expect(authService.validateKeycloakUser).not.toHaveBeenCalled();
  });

  it('ignores req.cookies: only the raw Cookie header counts', async () => {
    const strategy: any = new KeycloakStrategy(config(), authService);
    const { url, cookie } = await beginLogin(strategy);
    const store: OAuthStateCookieStore = strategy._stateStore;
    const result = await new Promise<unknown>((resolve) =>
      store.verify(
        { headers: {}, cookies: { [cookie.name]: cookie.value }, res: { clearCookie: jest.fn() } },
        url.searchParams.get('state'),
        (_err, ok) => resolve(ok),
      ),
    );
    expect(result).toBe(false);
  });

  it('refuses a forged cookie, a cookie sealed with another secret, and an expired one', async () => {
    const strategy: any = new KeycloakStrategy(config(), authService);
    const { url, cookie } = await beginLogin(strategy);
    const state = url.searchParams.get('state') as string;

    const tampered = cookie.value.slice(0, -2) + (cookie.value.endsWith('AA') ? 'BB' : 'AA');
    const forged = await run(strategy, {
      query: { code: 'c', state },
      cookie: `${cookie.name}=${tampered}`,
    });
    expect(forged.fail?.info.code).toBe(OAUTH_STATE_FAILURE);

    const other = new KeycloakStrategy(config({ JWT_SECRET: 'a-different-secret' }), authService);
    const foreign = await run(other, {
      query: { code: 'c', state },
      cookie: `${cookie.name}=${cookie.value}`,
    });
    expect(foreign.fail?.info.code).toBe(OAUTH_STATE_FAILURE);

    let now = 1_000_000;
    const store = new OAuthStateCookieStore({ secret: () => 's', secure: () => false, now: () => now });
    const set: string[] = [];
    let handle = '';
    store.store({ res: { cookie: (_n: string, v: string) => set.push(v) } }, 'verifier', null, null, (_e, h) => {
      handle = h as string;
    });
    now += 10 * 60 * 1000;
    const expired = await new Promise<unknown>((resolve) =>
      store.verify({ headers: { cookie: `eo_oauth_state=${set[0]}` } }, handle, (_e, ok) => resolve(ok)),
    );
    expect(expired).toBe(false);
  });

  it('fails closed (error, no redirect) when no signing secret is configured', async () => {
    const strategy = new KeycloakStrategy(config({ JWT_SECRET: undefined }), authService);
    const started = await run(strategy, {});
    expect(started.redirect).toBeUndefined();
    expect(started.error).toBeInstanceOf(Error);
    const callback = await run(strategy, { query: { code: 'c', state: 's' } });
    expect(callback.error).toBeInstanceOf(Error);
    expect(callback.tokenParams).toBeUndefined();
  });

  it('the guard answers 400 for a state failure and 401 for any other failure', () => {
    const guard = new KeycloakAuthGuard();
    expect(() =>
      guard.handleRequest(null, false, { code: OAUTH_STATE_FAILURE }, {} as never),
    ).toThrow(BadRequestException);
    expect(() => guard.handleRequest(null, false, { message: 'denied' }, {} as never)).toThrow(
      UnauthorizedException,
    );
    expect(guard.handleRequest(null, { id: 'u1' }, undefined, {} as never)).toEqual({ id: 'u1' });
  });
});
