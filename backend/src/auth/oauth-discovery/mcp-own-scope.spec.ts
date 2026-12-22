import { All, Controller, INestApplication, Req, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { generateKeyPairSync } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { AuthService } from '../auth.service';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import { JwtStrategy } from '../strategies/jwt.strategy';
import { PatService } from '../pat.service';
import { MembershipService } from '../../common/workspace/membership.service';
import { OAuthDiscoveryService } from './oauth-discovery.service';
import {
  MCP_OWN_SCOPE,
  isOa1ServiceAccountToken,
  mcpOwnScopeTokenClass,
  readMcpOwnScopeMode,
} from '../mcp-own-scope';

/**
 * EO-OA1-OWN-SCOPE-1: a sign-in (OAuth) token at the MCP door must carry
 * Email-Ops' own realm scope `mcp-email-ops`, behind EO_MCP_OWN_SCOPE_MODE
 * (off | log | enforce, default off). Personal API tokens, service tokens and
 * non-MCP routes are never touched.
 */

let jwksPublicKey = '';

jest.mock('jwks-rsa', () => ({
  __esModule: true,
  default: jest.fn(() => ({
    getSigningKey: (_kid: string, callback: (error: Error | null, key?: any) => void) =>
      callback(null, { getPublicKey: () => jwksPublicKey }),
  })),
}));

const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
jwksPublicKey = keyPair.publicKey.export({ format: 'pem', type: 'spki' }).toString();
const localSecret = 'synthetic-local-secret-for-own-scope-tests';
const realmIssuer = 'https://auth.example.test/realms/uchub';
const brigadeIssuer = 'https://brigade.example.test';

@Controller('mcp')
class McpProbeController {
  @All()
  @UseGuards(JwtAuthGuard)
  handle(@Req() request: any) {
    return { ok: Boolean(request.user) };
  }
}

@Controller('rest-probe')
class RestProbeController {
  @All()
  @UseGuards(JwtAuthGuard)
  handle(@Req() request: any) {
    return { ok: Boolean(request.user) };
  }
}

let baseUrl = '';

async function httpRequest(
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Record<string, string>; body: any }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers: options.headers,
    body: options.body,
  });
  const text = await response.text();
  let body: any = undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return { status: response.status, headers, body };
}

function mcpBody(): string {
  return JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
}

/** A signed realm sign-in token with the given space-separated `scope` claim (absent if null). */
function realmToken(scope: string | null, extra: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      sub: 'fictional-sub',
      email: 'tester@example.test',
      iss: realmIssuer,
      azp: 'email-ops',
      aud: 'account',
      iat: now - 10,
      exp: now + 300,
      ...(scope === null ? {} : { scope }),
      ...extra,
    },
    keyPair.privateKey,
    { algorithm: 'RS256', keyid: 'synthetic-jwks-key' },
  );
}

function metadataService(mode?: string): OAuthDiscoveryService {
  return new OAuthDiscoveryService({
    get: <T>(key: string) =>
      ({
        KEYCLOAK_URL: 'https://auth.example.test',
        KEYCLOAK_REALM: 'uchub',
        EMAIL_OPS_PUBLIC_BASE_URL: 'https://email-ops.example.test',
        ...(mode === undefined ? {} : { EO_MCP_OWN_SCOPE_MODE: mode }),
      })[key] as T,
  } as unknown as ConfigService);
}

function metadataScopes(mode?: string): string[] {
  return metadataService(mode).getMetadata({
    headers: {},
    protocol: 'http',
    get: () => 'localhost',
  } as any).scopes_supported;
}

describe('EO-OA1-OWN-SCOPE-1: Email-Ops own MCP scope on sign-in tokens', () => {
  let app: INestApplication;
  const configValues: Record<string, string | undefined> = {
    JWT_SECRET: localSecret,
    BRIGADE_TRUSTED_ISSUERS: brigadeIssuer,
    KEYCLOAK_URL: 'https://auth.example.test',
    KEYCLOAK_REALM: 'uchub',
    KEYCLOAK_CLIENT_ID: 'email-ops',
    KEYCLOAK_ENFORCE_AUDIENCE: 'true',
    EMAIL_OPS_PUBLIC_BASE_URL: 'https://email-ops.example.test',
  };
  const config = {
    get: <T>(key: string, fallback?: T) => (configValues[key] ?? fallback) as T,
  } as unknown as ConfigService;
  const authService = {
    validateJwtPayload: jest.fn().mockResolvedValue({
      id: 'fictional-user',
      email: 'tester@example.test',
      keycloakId: 'fictional-sub',
      isActive: true,
    }),
  } as unknown as AuthService;
  const patService = {
    resolvePatRecord: jest.fn(async (token: string) =>
      token.startsWith('eo_pat_')
        ? {
            id: 'fictional-pat-row',
            user: { id: 'fictional-pat-user', email: 'pat@example.test', isActive: true },
            scopes: ['mail:read'],
            mailboxIds: [],
            workspaceId: 'fictional-workspace',
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            revokedAt: null,
          }
        : null,
    ),
  } as unknown as PatService;
  const membershipServiceMock = {
    ensureSeededMembership: jest.fn(async () => undefined),
    listActiveMemberships: jest.fn(async () => [{ workspaceId: 'fictional-workspace' }]),
  };
  const membershipService = membershipServiceMock as unknown as MembershipService;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
      controllers: [McpProbeController, RestProbeController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: ConfigService, useValue: config },
        { provide: PatService, useValue: patService },
        { provide: MembershipService, useValue: membershipService },
        { provide: AuthService, useValue: authService },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    delete configValues.EO_MCP_OWN_SCOPE_MODE;
  });

  async function postMcp(token: string) {
    return httpRequest('/api/v1/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: mcpBody(),
    });
  }

  describe('RFC 9728 metadata per mode', () => {
    it('serves the unchanged list in off mode', () => {
      expect(metadataScopes('off')).toEqual([
        'openid',
        'profile',
        'email',
        'offline_access',
        'mcp',
      ]);
    });

    it('adds the own scope and keeps mcp in log mode', () => {
      expect(metadataScopes('log')).toEqual([
        'openid',
        'profile',
        'email',
        'offline_access',
        MCP_OWN_SCOPE,
        'mcp',
      ]);
    });

    it('drops mcp in enforce mode', () => {
      expect(metadataScopes('enforce')).toEqual([
        'openid',
        'profile',
        'email',
        'offline_access',
        MCP_OWN_SCOPE,
      ]);
    });

    it('defaults to off mode when the setting is unset, serving the off list', () => {
      expect(metadataScopes()).toEqual(['openid', 'profile', 'email', 'offline_access', 'mcp']);
    });

    it('treats an unknown value as off and warns only once, saying it uses off', () => {
      const warn = jest.fn();
      expect(readMcpOwnScopeMode(() => 'banana', warn)).toBe('off');
      expect(readMcpOwnScopeMode(() => 'banana', warn)).toBe('off');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('using off');
    });

    it('accepts log and enforce only as the exact word, trimmed, any letter case', () => {
      expect(readMcpOwnScopeMode(() => ' LOG ')).toBe('log');
      expect(readMcpOwnScopeMode(() => 'Enforce')).toBe('enforce');
      expect(readMcpOwnScopeMode(() => 'OFF')).toBe('off');
    });

    it('unset, blank and unknown values all resolve to off, each serving the off list', () => {
      const today = ['openid', 'profile', 'email', 'offline_access', 'mcp'];
      for (const value of [undefined, '', '   ', 'banana']) {
        expect(readMcpOwnScopeMode(() => value)).toBe('off');
        expect(metadataScopes(value)).toEqual(today);
      }
    });

    it('reads the mode at call time, not at construction', () => {
      const values: Record<string, string> = {
        KEYCLOAK_URL: 'https://auth.example.test',
        KEYCLOAK_REALM: 'uchub',
        EO_MCP_OWN_SCOPE_MODE: 'log',
      };
      const service = new OAuthDiscoveryService({
        get: <T>(key: string) => values[key] as T,
      } as unknown as ConfigService);
      const request = { headers: {}, protocol: 'http', get: () => 'localhost' } as any;
      expect(service.getMetadata(request).scopes_supported).toContain(MCP_OWN_SCOPE);
      values.EO_MCP_OWN_SCOPE_MODE = 'enforce';
      expect(service.getMetadata(request).scopes_supported).not.toContain('mcp');
      values.EO_MCP_OWN_SCOPE_MODE = 'off';
      expect(service.getMetadata(request).scopes_supported).not.toContain(MCP_OWN_SCOPE);
    });
  });

  describe('MCP door with a realm sign-in token', () => {
    it('accepts a token WITH the own scope in every mode', async () => {
      for (const mode of ['off', 'log', 'enforce', undefined]) {
        if (mode === undefined) delete configValues.EO_MCP_OWN_SCOPE_MODE;
        else configValues.EO_MCP_OWN_SCOPE_MODE = mode;
        const response = await postMcp(realmToken(`openid email ${MCP_OWN_SCOPE}`));
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ ok: true });
      }
    });

    it('accepts a token WITHOUT the own scope in off mode, silently', async () => {
      configValues.EO_MCP_OWN_SCOPE_MODE = 'off';
      const logSpy = jest.spyOn(Logger.prototype, 'log');
      const response = await postMcp(realmToken('openid email mcp'));
      expect(response.status).toBe(200);
      expect(
        logSpy.mock.calls.filter((call) => String(call[0]).includes('own MCP scope')),
      ).toHaveLength(0);
      logSpy.mockRestore();
    });

    it('log mode: a person token WITHOUT the own scope writes exactly one line naming its class, no ids', async () => {
      configValues.EO_MCP_OWN_SCOPE_MODE = 'log';
      const logSpy = jest.spyOn(Logger.prototype, 'log');
      const token = realmToken('openid email mcp');
      const response = await postMcp(token);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true });
      const ownScopeLines = logSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((message) => message.includes('own MCP scope'));
      expect(ownScopeLines).toHaveLength(1);
      // CLFT-1217A-410 item 3: the line carries the token CLASS only — this
      // fixture's azp is 'email-ops', so its absence proves no id rides along.
      expect(ownScopeLines[0]).toContain('class person');
      expect(ownScopeLines[0]).not.toContain('azp');
      expect(ownScopeLines[0]).not.toContain('email-ops');
      expect(ownScopeLines[0]).not.toContain('fictional-sub');
      expect(ownScopeLines[0]).not.toContain('tester@example.test');
      expect(JSON.stringify(ownScopeLines)).not.toContain(token);
      logSpy.mockRestore();
    });

    it('refuses a token WITHOUT the own scope in enforce mode with 401 insufficient_scope', async () => {
      configValues.EO_MCP_OWN_SCOPE_MODE = 'enforce';
      const warnSpy = jest.spyOn(Logger.prototype, 'warn');
      const response = await postMcp(realmToken('openid email mcp'));
      expect(response.status).toBe(401);
      expect(response.headers['www-authenticate']).toContain('error="insufficient_scope"');
      expect(response.headers['www-authenticate']).toContain(`scope="${MCP_OWN_SCOPE}"`);
      expect(response.headers['www-authenticate']).toContain(
        'resource_metadata="https://email-ops.example.test/.well-known/oauth-protected-resource/api/v1/mcp"',
      );
      expect(JSON.stringify(response.body)).not.toContain('Bearer');
      expect(authService.validateJwtPayload).not.toHaveBeenCalled();
      // CLFT-1217A-410 item 3: the refusal line says class person, no ids.
      const refuseLines = warnSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((message) => message.includes('own MCP scope'));
      expect(refuseLines).toHaveLength(1);
      expect(refuseLines[0]).toContain('class person');
      expect(refuseLines[0]).not.toContain('azp');
      expect(refuseLines[0]).not.toContain('email-ops');
      warnSpy.mockRestore();
    });

    it('refuses a token with no scope claim at all in enforce mode', async () => {
      configValues.EO_MCP_OWN_SCOPE_MODE = 'enforce';
      const response = await postMcp(realmToken(null));
      expect(response.status).toBe(401);
      expect(response.headers['www-authenticate']).toContain('error="insufficient_scope"');
    });

    it('does not let a scope claim embedded inside another word count', async () => {
      configValues.EO_MCP_OWN_SCOPE_MODE = 'enforce';
      const response = await postMcp(realmToken('openid mcp-email-ops-extra'));
      expect(response.status).toBe(401);
    });
  });

  describe('non-realm credentials and non-MCP routes are unaffected in enforce mode', () => {
    beforeEach(() => {
      configValues.EO_MCP_OWN_SCOPE_MODE = 'enforce';
    });

    it('accepts a personal access token (no OAuth scope claim) at MCP', async () => {
      const response = await httpRequest('/api/v1/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer eo_pat_fictionalplaintext',
          'Content-Type': 'application/json',
        },
        body: mcpBody(),
      });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true });
      expect(patService.resolvePatRecord).toHaveBeenCalled();
    });

    it('accepts a Brigade service token (aud=email-ops, client_id, no OAuth scope claim) at MCP', async () => {
      const now = Math.floor(Date.now() / 1000);
      const token = jwt.sign(
        {
          sub: 'fictional-service-sub',
          iss: brigadeIssuer,
          aud: 'email-ops',
          client_id: 'svc-fictional',
          iat: now - 10,
          exp: now + 300,
        },
        keyPair.privateKey,
        { algorithm: 'RS256', keyid: 'synthetic-jwks-key' },
      );
      const response = await httpRequest('/api/v1/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: mcpBody(),
      });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true });
    });

    it('accepts a realm service-account token (client_id + matching service-account-<client> username) at MCP', async () => {
      const response = await httpRequest('/api/v1/mcp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${realmToken(null, {
            client_id: 'svc-fictional',
            preferred_username: 'service-account-svc-fictional',
          })}`,
          'Content-Type': 'application/json',
        },
        body: mcpBody(),
      });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true });
    });

    it('accepts a realm token WITHOUT the own scope on a non-MCP route', async () => {
      const response = await httpRequest('/api/v1/rest-probe', {
        method: 'GET',
        headers: { Authorization: `Bearer ${realmToken('openid email mcp')}` },
      });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true });
    });
  });

  // CLFT-1217A-410 item 3 (launch seat, predicate round — one rule in all
  // seven OA-1 halves): a service-account realm token is EXACTLY a non-empty
  // string client_id claim whose preferred_username equals
  // "service-account-" + that client id lower-cased; nothing else qualifies.
  // In log mode EVERY realm token without the own scope writes one line
  // carrying its class only (person / service / exchanged); in enforce mode
  // only a person is refused. Each test below fails if the rule is loosened
  // back (see the PR comment for which assertion fails when).
  describe('predicate round: one rule, class-only lines, never narrowed by config', () => {
    it('enforce: client_id + matching service-account-<client_id> username is NOT refused (case-insensitive client id)', async () => {
      configValues.EO_MCP_OWN_SCOPE_MODE = 'enforce';
      const logSpy = jest.spyOn(Logger.prototype, 'log');
      const response = await postMcp(
        realmToken('openid email mcp', {
          client_id: 'Svc-Fictional',
          preferred_username: 'service-account-svc-fictional',
        }),
      );
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true });
      // exempt in enforce: no own-scope line at all
      expect(
        logSpy.mock.calls
          .map((call) => String(call[0]))
          .filter((message) => message.includes('own MCP scope')),
      ).toHaveLength(0);
      logSpy.mockRestore();
    });

    it('enforce: client_id with a NON-matching username is treated as a person and refused', async () => {
      // Fails if loosened back: the old predicate exempted ANY client_id claim.
      configValues.EO_MCP_OWN_SCOPE_MODE = 'enforce';
      const response = await postMcp(
        realmToken('openid email mcp', {
          client_id: 'svc-fictional',
          preferred_username: 'jane-doe',
        }),
      );
      expect(response.status).toBe(401);
      expect(response.headers['www-authenticate']).toContain('error="insufficient_scope"');
      expect(response.headers['www-authenticate']).toContain(`scope="${MCP_OWN_SCOPE}"`);
      expect(authService.validateJwtPayload).not.toHaveBeenCalled();
    });

    it('enforce: a service-account-* username WITHOUT client_id is treated as a person and refused', async () => {
      // Fails if loosened back: the old predicate exempted a
      // service-account-* preferred_username on its own.
      configValues.EO_MCP_OWN_SCOPE_MODE = 'enforce';
      const response = await postMcp(
        realmToken('openid email mcp', {
          preferred_username: 'service-account-svc-fictional',
        }),
      );
      expect(response.status).toBe(401);
      expect(response.headers['www-authenticate']).toContain('error="insufficient_scope"');
      expect(authService.validateJwtPayload).not.toHaveBeenCalled();
    });

    it('enforce: a person token WITHOUT the own scope is refused with the own-scope challenge', async () => {
      // Fails if the check is removed.
      configValues.EO_MCP_OWN_SCOPE_MODE = 'enforce';
      const response = await postMcp(realmToken('openid email mcp'));
      expect(response.status).toBe(401);
      expect(response.headers['www-authenticate']).toContain('error="insufficient_scope"');
      expect(response.headers['www-authenticate']).toContain(`scope="${MCP_OWN_SCOPE}"`);
      expect(authService.validateJwtPayload).not.toHaveBeenCalled();
    });

    it('enforce: a token-exchange token (non-empty act.client_id) WITHOUT the own scope is accepted', async () => {
      // This half already exempted token-exchange tokens; the exemption stays.
      // Fails if the act.client_id skip is removed.
      configValues.EO_MCP_OWN_SCOPE_MODE = 'enforce';
      const logSpy = jest.spyOn(Logger.prototype, 'log');
      const response = await postMcp(
        realmToken('openid email mcp', {
          act: { sub: 'fictional-actor-sub', client_id: 'svc-exchanger' },
        }),
      );
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true });
      expect(
        logSpy.mock.calls
          .map((call) => String(call[0]))
          .filter((message) => message.includes('own MCP scope')),
      ).toHaveLength(0);
      logSpy.mockRestore();
    });

    it('log: a person token WITHOUT the scope writes exactly one line containing "person" and no azp value', async () => {
      // Fails if loosened back to the old azp= line.
      configValues.EO_MCP_OWN_SCOPE_MODE = 'log';
      const logSpy = jest.spyOn(Logger.prototype, 'log');
      const response = await postMcp(realmToken('openid email mcp'));
      expect(response.status).toBe(200);
      const ownScopeLines = logSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((message) => message.includes('own MCP scope'));
      expect(ownScopeLines).toHaveLength(1);
      expect(ownScopeLines[0]).toContain('person');
      expect(ownScopeLines[0]).not.toContain('azp');
      expect(ownScopeLines[0]).not.toContain('email-ops');
      logSpy.mockRestore();
    });

    it('log: a service token WITHOUT the scope writes exactly one line containing "service"', async () => {
      // Fails if the class line is dropped for exempt tokens.
      configValues.EO_MCP_OWN_SCOPE_MODE = 'log';
      const logSpy = jest.spyOn(Logger.prototype, 'log');
      const response = await postMcp(
        realmToken('openid email mcp', {
          client_id: 'svc-fictional',
          preferred_username: 'service-account-svc-fictional',
        }),
      );
      expect(response.status).toBe(200);
      const ownScopeLines = logSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((message) => message.includes('own MCP scope'));
      expect(ownScopeLines).toHaveLength(1);
      expect(ownScopeLines[0]).toContain('service');
      expect(ownScopeLines[0]).not.toContain('azp');
      expect(ownScopeLines[0]).not.toContain('svc-fictional');
      expect(ownScopeLines[0]).not.toContain('service-account-svc-fictional');
      logSpy.mockRestore();
    });

    it('log: a token-exchange token WITHOUT the scope writes exactly one line containing "exchanged"', async () => {
      configValues.EO_MCP_OWN_SCOPE_MODE = 'log';
      const logSpy = jest.spyOn(Logger.prototype, 'log');
      const response = await postMcp(
        realmToken('openid email mcp', {
          act: { sub: 'fictional-actor-sub', client_id: 'svc-exchanger' },
        }),
      );
      expect(response.status).toBe(200);
      const ownScopeLines = logSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((message) => message.includes('own MCP scope'));
      expect(ownScopeLines).toHaveLength(1);
      expect(ownScopeLines[0]).toContain('exchanged');
      expect(ownScopeLines[0]).not.toContain('azp');
      expect(ownScopeLines[0]).not.toContain('svc-exchanger');
      logSpy.mockRestore();
    });
  });

  describe('isOa1ServiceAccountToken: the exact rule (no loosening, no narrowing)', () => {
    it('accepts a client_id claim + matching lower-cased service-account- username', () => {
      expect(
        isOa1ServiceAccountToken({
          client_id: 'Svc-Fictional',
          preferred_username: 'service-account-svc-fictional',
        }),
      ).toBe(true);
    });

    it('never accepts a username-only match, a clientId, an azp, a non-matching username, or an empty client_id', () => {
      expect(
        isOa1ServiceAccountToken({ preferred_username: 'service-account-svc-fictional' }),
      ).toBe(false);
      expect(
        isOa1ServiceAccountToken({
          clientId: 'svc-fictional',
          preferred_username: 'service-account-svc-fictional',
        }),
      ).toBe(false);
      expect(
        isOa1ServiceAccountToken({
          azp: 'svc-fictional',
          preferred_username: 'service-account-svc-fictional',
        }),
      ).toBe(false);
      expect(
        isOa1ServiceAccountToken({
          client_id: 'svc-fictional',
          preferred_username: 'jane-doe',
        }),
      ).toBe(false);
      expect(isOa1ServiceAccountToken({ client_id: 'svc-fictional' })).toBe(false);
      expect(
        isOa1ServiceAccountToken({ client_id: '', preferred_username: 'service-account-' }),
      ).toBe(false);
    });

    it('mcpOwnScopeTokenClass: exchanged (act.client_id) wins, then service, then person', () => {
      expect(
        mcpOwnScopeTokenClass({
          act: { client_id: 'svc-x' },
          client_id: 'svc-x',
          preferred_username: 'service-account-svc-x',
        }),
      ).toBe('exchanged');
      expect(
        mcpOwnScopeTokenClass({
          client_id: 'svc-x',
          preferred_username: 'service-account-svc-x',
        }),
      ).toBe('service');
      expect(mcpOwnScopeTokenClass({ email: 'tester@example.test' })).toBe('person');
    });
  });
});
