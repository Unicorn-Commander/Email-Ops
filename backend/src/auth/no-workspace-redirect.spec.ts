import { Controller, Get, INestApplication, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { KeycloakBrokerService } from './keycloak-broker.service';
import { KeycloakAuthGuard } from './guards/keycloak-auth.guard';
import { NoWorkspaceAccessException, NO_WORKSPACE_ACCESS_RESPONSE } from './no-workspace-access.exception';
import { NoWorkspaceRedirectFilter } from './no-workspace-redirect.filter';
import { KeycloakStrategy } from './strategies/keycloak.strategy';
import { PatService } from './pat.service';
import { PrismaService } from '../prisma/prisma.service';
import { MembershipService } from '../common/workspace/membership.service';

/**
 * EO-NOACCESS-PAGE-1: a verified user with no Email-Ops workspace hits the SSO
 * callback as a browser navigation. The guard cannot answer it with a 302
 * itself (@nestjs/passport runs the controller whenever handleRequest
 * resolves), so the guard throws as before and a filter on the callback
 * handler answers the redirect. Proven end to end: a REAL Nest/Express app with
 * the REAL AuthController, KeycloakAuthGuard and KeycloakStrategy (no DB, no
 * network: the OAuth token exchange is stubbed on the strategy instance and
 * the userinfo fetch is answered by a local stub; the strategy error is the
 * real NoWorkspaceAccessException). Fictional data only (example.com).
 *
 * A test-only route guarded by the SAME KeycloakAuthGuard (and no filter) pins
 * the other half of the change: every route except the callback keeps the JSON
 * 403 byte-for-byte.
 */

// Test-only route: a regular API route guarded by KeycloakAuthGuard with no
// filter on it. The strategy error must reach it as the unchanged JSON 403.
@Controller('no-workspace-echo')
class NoWorkspaceEchoController {
  @Get()
  @UseGuards(KeycloakAuthGuard)
  hit() {
    return { reached: 'unreachable' };
  }
}

const FRONTEND_URL = 'https://mail.example.com';

describe('EO-NOACCESS-PAGE-1: no-workspace sign-in redirect', () => {
  describe('through the real controller + guard + strategy chain', () => {
    let app: INestApplication;
    let base: string;
    const realFetch = globalThis.fetch;
    const validateKeycloakUser = jest.fn().mockRejectedValue(new NoWorkspaceAccessException());

    const configValues: Record<string, string> = {
      KEYCLOAK_URL: 'https://auth.example.com',
      KEYCLOAK_REALM: 'uchub',
      KEYCLOAK_CLIENT_ID: 'email-ops',
      KEYCLOAK_CLIENT_SECRET: 'test-client-secret',
      JWT_SECRET: 'unit-test-signing-secret',
      FRONTEND_URL,
    };

    beforeAll(async () => {
      const module = await Test.createTestingModule({
        imports: [PassportModule.register({ defaultStrategy: 'keycloak' })],
        controllers: [AuthController, NoWorkspaceEchoController],
        providers: [
          KeycloakStrategy,
          KeycloakAuthGuard,
          { provide: ConfigService, useValue: { get: (key: string, fallback?: string) => configValues[key] ?? fallback } },
          {
            provide: AuthService,
            useValue: { validateKeycloakUser, storeKcRefreshToken: jest.fn().mockResolvedValue(undefined) },
          },
          { provide: MembershipService, useValue: {} },
          { provide: KeycloakBrokerService, useValue: {} },
          { provide: PatService, useValue: {} },
          { provide: PrismaService, useValue: {} },
        ],
      }).compile();
      // Hermetic: the real strategy would POST to the Keycloak token URL.
      const strategy = module.get(KeycloakStrategy);
      (strategy as any)._oauth2.getOAuthAccessToken = (code: string, params: any, cb: any) =>
        cb(null, 'test-access-token', 'test-refresh-token', {});
      app = module.createNestApplication();
      app.setGlobalPrefix('api/v1');
      await app.init();
      await app.listen(0, '127.0.0.1');
      base = (await app.getUrl()) as string;
    });

    afterAll(async () => {
      globalThis.fetch = realFetch;
      await app?.close();
    });

    beforeEach(() => {
      jest.clearAllMocks();
      validateKeycloakUser.mockRejectedValue(new NoWorkspaceAccessException());
      // Only the Keycloak userinfo call is stubbed; the app's own HTTP on
      // 127.0.0.1 goes through the real fetch.
      globalThis.fetch = ((input: any, init?: any) => {
        if (typeof input === 'string' && input.startsWith('http://127.0.0.1')) {
          return realFetch(input, init);
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ sub: 'kc-sub', email: 'ada@example.com', email_verified: true }),
        });
      }) as typeof fetch;
    });

    // redirect: 'manual' keeps undici from following the SSO 302 to Keycloak
    // (a network call) and reading the Location header instead.
    const noRedirect = { redirect: 'manual' as const };

    /** Start a real SSO login: the strategy answers 302 + the sealed state cookie. */
    async function beginLogin() {
      const res = await fetch(`${base}/api/v1/auth/keycloak`, { ...noRedirect });
      expect(res.status).toBe(302);
      const state = new URL(res.headers.get('location') as string).searchParams.get('state') as string;
      const cookie = (res.headers.get('set-cookie') as string).split(';')[0];
      expect(cookie).toMatch(/^__Host-eo_oauth_state=.+/);
      return { state, cookie };
    }

    it('callback: a strategy error of NoWorkspaceAccessException answers 302 to FRONTEND_URL + /auth/no-workspace', async () => {
      const { state, cookie } = await beginLogin();
      const res = await fetch(
        `${base}/api/v1/auth/keycloak/callback?code=auth-code&state=${encodeURIComponent(state)}`,
        { ...noRedirect, headers: { cookie } },
      );

      expect(res.status).toBe(302);
      const location = res.headers.get('location');
      // Exactly the frontend no-workspace page: no token, no cookie, no user id.
      expect(location).toBe(`${FRONTEND_URL}/auth/no-workspace`);
      expect(location).not.toMatch(/[?&](access_)?token|user|id=/);
      // Express writes a short "Found. Redirecting to ..." body; it must leak nothing.
      expect(await res.text()).not.toMatch(/token|sub=|Bearer|ada@example\.com/);
      expect(validateKeycloakUser).toHaveBeenCalledTimes(1);
      // No session is established: the controller never ran.
      expect((res.headers.get('set-cookie') ?? '').toLowerCase()).not.toContain('access_token');
    });

    it('callback: the OAuth state failure still answers its 400', async () => {
      const { state, cookie } = await beginLogin();
      const res = await fetch(
        `${base}/api/v1/auth/keycloak/callback?code=auth-code&state=${encodeURIComponent(`${state}x`)}`,
        { ...noRedirect, headers: { cookie } },
      );

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.message).toBe(
        'Sign-in could not be verified (missing or invalid state). Please start sign-in again.',
      );
      expect(validateKeycloakUser).not.toHaveBeenCalled();
    });

    it('a regular API route with the same strategy error still answers the unchanged JSON 403', async () => {
      const { state, cookie } = await beginLogin();
      const res = await fetch(
        `${base}/api/v1/no-workspace-echo?code=auth-code&state=${encodeURIComponent(state)}`,
        { ...noRedirect, headers: { cookie } },
      );

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ ...NO_WORKSPACE_ACCESS_RESPONSE });
    });
  });

  describe('NoWorkspaceRedirectFilter', () => {
    function config(frontendUrl?: string) {
      return {
        get: (key: string, fallback?: string) =>
          key === 'FRONTEND_URL' && frontendUrl !== undefined ? frontendUrl : fallback,
      } as ConfigService;
    }
    function context(res: Record<string, unknown>) {
      return { switchToHttp: () => ({ getResponse: () => res }) } as never;
    }

    it('answers 302 to FRONTEND_URL + /auth/no-workspace (no token, cookie or user id in the URL)', () => {
      const redirect = jest.fn();
      new NoWorkspaceRedirectFilter(config(FRONTEND_URL)).catch(
        new NoWorkspaceAccessException(),
        context({ headersSent: false, redirect }),
      );
      expect(redirect).toHaveBeenCalledWith(302, `${FRONTEND_URL}/auth/no-workspace`);
    });

    it('trims a trailing slash on a configured FRONTEND_URL', () => {
      const redirect = jest.fn();
      new NoWorkspaceRedirectFilter(config('https://mail.example.com/')).catch(
        new NoWorkspaceAccessException(),
        context({ headersSent: false, redirect }),
      );
      expect(redirect).toHaveBeenCalledWith(302, `${FRONTEND_URL}/auth/no-workspace`);
    });

    it('uses the same FRONTEND_URL default the callback handler uses', () => {
      const redirect = jest.fn();
      new NoWorkspaceRedirectFilter(config(undefined)).catch(
        new NoWorkspaceAccessException(),
        context({ headersSent: false, redirect }),
      );
      expect(redirect).toHaveBeenCalledWith(302, 'https://emailops.unicorncommander.ai/auth/no-workspace');
    });

    it('ends an already-sent response instead of writing a second one', () => {
      const end = jest.fn();
      const redirect = jest.fn();
      new NoWorkspaceRedirectFilter(config(FRONTEND_URL)).catch(
        new NoWorkspaceAccessException(),
        context({ headersSent: true, end, redirect }),
      );
      expect(end).toHaveBeenCalled();
      expect(redirect).not.toHaveBeenCalled();
    });
  });
});
