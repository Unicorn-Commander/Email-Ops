import { generateKeyPairSync } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { User } from '@prisma/client';
import { CalendarCoreClient } from '../src/calendar/core.client';
import { CalendarIdentityError, KeycloakBrokerService } from '../src/auth/keycloak-broker.service';
import { AuthService } from '../src/auth/auth.service';
import { AuthController } from '../src/auth/auth.controller';
import { JwtService } from '@nestjs/jwt';
import { encrypt } from '../src/connected-accounts/crypto';

jest.mock('jwks-rsa', () => ({
  __esModule: true,
  default: jest.fn(() => ({
    getSigningKey: async () => ({ getPublicKey: () => (globalThis as any).__calendarPublicKey }),
  })),
}));

const issuer = 'https://auth.example.com/realms/test';
const subject = 'person-123';
const workspace = 'workspace-123';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = Buffer.alloc(32, 7).toString('base64');
const now = () => Math.floor(Date.now() / 1000);

function token(overrides: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  const claims = {
    iss: issuer,
    sub: subject,
    aud: 'calendar-ops',
    azp: 'email-ops',
    typ: 'Bearer',
    iat: now() - 1,
    exp: now() + 299,
    workspace_id: workspace,
    scopes: ['calendar:read'],
    ...overrides,
  };
  return jwt.sign(claims, privateKey, {
    algorithm: 'RS256',
    noTimestamp: false,
    header: { alg: 'RS256', typ: 'JWT', kid: 'fixture-key', ...header },
  });
}

function setup(options: { exchanged?: string; source?: string; user?: Partial<User> } = {}) {
  (globalThis as any).__calendarPublicKey = publicKey.export({ type: 'pkcs1', format: 'pem' });
  process.env.CONNECTED_ACCOUNT_ENC_KEY = key;
  const user = {
    id: 'local-person-123',
    keycloakId: subject,
    isActive: true,
    kcRefreshTokenEnc: encrypt({ refresh_token: 'fictional-refresh' }),
    kcRefreshUpdatedAt: new Date(),
    ...options.user,
  } as User;
  const auth = { calendarSessionUser: jest.fn().mockResolvedValue(user) } as any;
  const broker = {
    calendarConfiguration: () => ({
      issuer,
      clientId: 'email-ops',
      clientSecret: 'fictional-secret',
    }),
    refreshCalendarPerson: jest
      .fn()
      .mockResolvedValue(options.source ?? token({ aud: ['account'] })),
    exchangeCalendarPerson: jest
      .fn()
      .mockResolvedValue({ accessToken: options.exchanged ?? token(), expiresIn: 300 }),
  } as any;
  const membership = { isActiveMember: jest.fn().mockResolvedValue(true) } as any;
  const config = { get: () => 'https://calendar.example.com' } as any;
  const client = new CalendarCoreClient(config, auth, broker, membership);
  const request = { headers: { cookie: 'access_token=fictional-local-session' } };
  const operation = {
    method: 'GET' as const,
    path: '/v1/calendars',
    workspaceId: workspace,
    scope: 'calendar:read' as const,
    operationKey: 'fictional-operation',
  };
  global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '{}' });
  return { client, auth, broker, membership, request, operation, user };
}

afterEach(() => {
  delete process.env.CONNECTED_ACCOUNT_ENC_KEY;
  delete (globalThis as any).__calendarPublicKey;
  jest.restoreAllMocks();
});

describe('calendar person exchange', () => {
  it('verified_calendar_audience', async () => {
    const x = setup();
    await expect(x.client.request(x.request, x.operation)).resolves.toEqual({});
    expect(global.fetch).toHaveBeenCalledWith(
      'https://calendar.example.com/v1/calendars',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: expect.stringMatching(/^Bearer /),
          'X-Workspace-Id': workspace,
        }),
      }),
    );
  });

  it('accepts a source access token with account audience', async () => {
    const x = setup({ source: token({ aud: ['account'] }) });
    await expect(x.client.request(x.request, x.operation)).resolves.toEqual({});
    expect(x.broker.exchangeCalendarPerson).toHaveBeenCalledWith(
      expect.any(String),
      'calendar:read',
    );
  });

  it('source subject mismatch requires reauthentication without exchange', async () => {
    const x = setup({ source: token({ sub: 'other-person', aud: ['account'] }) });
    await expect(x.client.request(x.request, x.operation)).rejects.toMatchObject({ status: 401 });
    expect(x.broker.exchangeCalendarPerson).not.toHaveBeenCalled();
  });

  it('accepts an exchanged token without workspace_id and sends the selected workspace', async () => {
    const x = setup({ exchanged: token({ workspace_id: undefined }) });
    await expect(x.client.request(x.request, x.operation)).resolves.toEqual({});
    expect((global.fetch as jest.Mock).mock.calls[0][1].headers['X-Workspace-Id']).toBe(workspace);
  });

  it('reuses one JWKS client for source and exchanged tokens', async () => {
    const x = setup();
    (jest.requireMock('jwks-rsa').default as jest.Mock).mockClear();
    await x.client.request(x.request, x.operation);
    expect(jest.requireMock('jwks-rsa').default as jest.Mock).toHaveBeenCalledTimes(1);
  });

  it('source expiry requires reauthentication while invalid exchange claims mean identity unavailable', async () => {
    const source = setup({ source: token({ aud: ['account'], exp: now() }) });
    await expect(source.client.request(source.request, source.operation)).rejects.toMatchObject({
      status: 401,
      code: 'calendar_reauthentication_required',
    });
    expect(source.broker.exchangeCalendarPerson).not.toHaveBeenCalled();
    const exchanged = setup({ exchanged: token({ aud: ['calendar-ops'] }) });
    await expect(
      exchanged.client.request(exchanged.request, exchanged.operation),
    ).rejects.toMatchObject({ status: 503, code: 'calendar_identity_unavailable' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('local_session_is_not_core_bearer', async () => {
    const x = setup();
    await x.client.request(x.request, x.operation);
    const sent = (global.fetch as jest.Mock).mock.calls[0][1].headers.Authorization;
    expect(sent).not.toContain('fictional-local-session');
  });

  it.each([
    ['issuer', { iss: 'https://other.example.com/realms/test' }],
    ['audience', { aud: 'other-app' }],
  ])('wrong_issuer_signature_or_audience %s', async (_name, claims) => {
    const x = setup({ exchanged: token(claims) });
    await expect(x.client.request(x.request, x.operation)).rejects.toBeInstanceOf(
      CalendarIdentityError,
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('array_audience_is_rejected', async () => {
    const x = setup({ exchanged: token({ aud: ['calendar-ops'] }) });
    await expect(x.client.request(x.request, x.operation)).rejects.toBeInstanceOf(
      CalendarIdentityError,
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('wrong_issuer_signature_or_audience signature', async () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const forged = jwt.sign(
      {
        iss: issuer,
        sub: subject,
        aud: 'calendar-ops',
        azp: 'email-ops',
        typ: 'Bearer',
        iat: now() - 1,
        exp: now() + 299,
        scopes: ['calendar:read'],
        workspace_id: workspace,
      },
      other.privateKey,
      { algorithm: 'RS256', header: { alg: 'RS256', kid: 'fixture-key', typ: 'JWT' } },
    );
    const x = setup({ exchanged: forged });
    await expect(x.client.request(x.request, x.operation)).rejects.toMatchObject({ status: 503 });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong client', { azp: 'other-client' }],
    ['missing scopes', { scopes: [] }],
  ])('id_token_wrong_client_or_missing_scopes %s', async (_name, claims) => {
    const x = setup({ exchanged: token(claims) });
    await expect(x.client.request(x.request, x.operation)).rejects.toBeInstanceOf(
      CalendarIdentityError,
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['expired', { exp: now() - 1 }],
    ['workspace', { workspace_id: 'other-workspace' }],
  ])('expired_or_wrong_workspace %s', async (_name, claims) => {
    const x = setup({ exchanged: token(claims) });
    await expect(x.client.request(x.request, x.operation)).rejects.toBeInstanceOf(
      CalendarIdentityError,
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('session_subject_binding', async () => {
    const x = setup({ exchanged: token({ sub: 'someone-else' }) });
    await expect(x.client.request(x.request, x.operation)).rejects.toBeInstanceOf(
      CalendarIdentityError,
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('local session issuer and raw subject bind to the stored user', async () => {
    const jwtService = new JwtService({ secret: 'fictional-local-signing-key' });
    const user = setup().user;
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(user) } } as any;
    const auth = new AuthService(jwtService, prisma);
    const signed = jwtService.sign({
      sub: user.id,
      uc_uid: user.keycloakId,
      login_sub: 'other-person',
      login_iss: issuer,
    });
    await expect(auth.calendarSessionUser(signed, issuer)).resolves.toBeNull();
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('missing_key_or_token_requires_reauthentication', async () => {
    const x = setup({ user: { kcRefreshTokenEnc: null } });
    await expect(x.client.request(x.request, x.operation)).rejects.toMatchObject({ status: 401 });
    expect(global.fetch).not.toHaveBeenCalled();
    const withToken = setup();
    delete process.env.CONNECTED_ACCOUNT_ENC_KEY;
    const realBroker = new KeycloakBrokerService(
      {
        get: (name: string) =>
          ({
            KEYCLOAK_URL: 'https://auth.example.com',
            KEYCLOAK_REALM: 'test',
            KEYCLOAK_CLIENT_ID: 'email-ops',
            KEYCLOAK_CLIENT_SECRET: 'fictional-secret',
          })[name],
      } as any,
      {} as any,
    );
    await expect(
      realBroker.refreshCalendarPerson(withToken.user.id, async () => withToken.user),
    ).rejects.toMatchObject({ status: 401 });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('undecryptable_refresh_token_requires_reauthentication', async () => {
    const x = setup();
    const realBroker = new KeycloakBrokerService(
      {
        get: (name: string) =>
          (
            ({
              KEYCLOAK_URL: 'https://auth.example.com',
              KEYCLOAK_REALM: 'test',
              KEYCLOAK_CLIENT_ID: 'email-ops',
              KEYCLOAK_CLIENT_SECRET: 'fictional-secret',
            }) as Record<string, string>
          )[name],
      } as any,
      {} as any,
    );
    await expect(
      realBroker.refreshCalendarPerson(x.user.id, async () => ({
        ...x.user,
        kcRefreshTokenEnc: 'bad-ciphertext',
      })),
    ).rejects.toMatchObject({ status: 401 });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('agent_cannot_use_person_exchange', async () => {
    const x = setup();
    x.auth.calendarSessionUser.mockResolvedValue(null);
    await expect(x.client.request(x.request, x.operation)).rejects.toMatchObject({ status: 401 });
    expect(x.broker.refreshCalendarPerson).not.toHaveBeenCalled();
  });

  it('exchange_failure_has_no_fallback', async () => {
    const x = setup();
    x.broker.exchangeCalendarPerson.mockRejectedValue(
      new CalendarIdentityError(503, 'calendar_identity_unavailable'),
    );
    await expect(x.client.request(x.request, x.operation)).rejects.toMatchObject({ status: 503 });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('bearers_are_redacted', async () => {
    const secret = 'fictional-bearer-private';
    const x = setup({ exchanged: token() });
    (global.fetch as jest.Mock).mockRejectedValue(new Error(secret));
    await expect(x.client.request(x.request, x.operation)).rejects.toMatchObject({
      message: 'calendar_identity_unavailable',
    });
  });

  it('retry_preserves_operation_key_and_person', async () => {
    const x = setup();
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({ status: 401, ok: false })
      .mockResolvedValueOnce({ status: 200, ok: true, text: async () => '{}' });
    await x.client.request(x.request, x.operation);
    expect(x.broker.refreshCalendarPerson).toHaveBeenCalledTimes(2);
    expect(
      (global.fetch as jest.Mock).mock.calls.map((c) => c[1].headers['Idempotency-Key']),
    ).toEqual(['fictional-operation', 'fictional-operation']);
    expect(x.auth.calendarSessionUser).toHaveBeenCalled();
  });

  it('consumed_delegated_bearer_is_not_reused', async () => {
    const x = setup();
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({ status: 401, ok: false })
      .mockResolvedValueOnce({ status: 200, ok: true, text: async () => '{}' });
    await x.client.request(x.request, x.operation);
    expect(x.broker.exchangeCalendarPerson).toHaveBeenCalledTimes(2);
  });

  it('one_clock_at_expiry_boundary', async () => {
    const x = setup({ exchanged: token({ exp: now() }) });
    await expect(x.client.request(x.request, x.operation)).rejects.toMatchObject({ status: 503 });
  });

  it('two core calls in one request use one refresh and exchange', async () => {
    const x = setup();
    await Promise.all([
      x.client.request(x.request, x.operation),
      x.client.request(x.request, { ...x.operation, path: '/v1/calendars/second' }),
    ]);
    expect(x.broker.refreshCalendarPerson).toHaveBeenCalledTimes(1);
    expect(x.broker.exchangeCalendarPerson).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('logout_clears_token_for_all_sessions', async () => {
    const x = setup();
    const jwtService = new JwtService({ secret: 'fictional-local-signing-key' });
    const prisma = {
      user: {
        findUnique: jest.fn().mockImplementation(async () => x.user),
        updateMany: jest.fn().mockImplementation(async ({ data }) => {
          x.user.kcRefreshTokenEnc = data.kcRefreshTokenEnc;
          x.user.kcRefreshUpdatedAt = data.kcRefreshUpdatedAt;
          return { count: 1 };
        }),
      },
    } as any;
    const auth = new AuthService(jwtService, prisma);
    const sessionA = jwtService.sign({
      sub: x.user.id,
      uc_uid: subject,
      login_sub: subject,
      login_iss: issuer,
    });
    const sessionB = jwtService.sign({
      sub: x.user.id,
      uc_uid: subject,
      login_sub: subject,
      login_iss: issuer,
    });
    const controller = new AuthController(
      auth,
      {
        get: (name: string) =>
          (
            ({
              KEYCLOAK_URL: 'https://auth.example.com',
              KEYCLOAK_REALM: 'test',
            }) as Record<string, string>
          )[name],
      } as any,
      {} as any,
      {} as any,
      prisma,
    );
    const res = { clearCookie: jest.fn(), json: jest.fn((body) => body) };
    await expect(
      controller.logout({ headers: { cookie: `access_token=${sessionA}` } }, res),
    ).resolves.toEqual({ ok: true });
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1);
    expect(x.user.kcRefreshTokenEnc).toBeNull();
    expect(res.clearCookie).toHaveBeenCalledWith('access_token', { path: '/' });
    expect(await auth.calendarSessionUser(sessionB, issuer)).not.toBeNull();
    expect(x.user.kcRefreshTokenEnc).toBeNull();
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('fictional-refresh');
  });

  it('invalid logout cookie still clears cookies and answers ok', async () => {
    const auth = { clearKcRefreshTokenForSession: jest.fn().mockResolvedValue(undefined) } as any;
    const controller = new AuthController(
      auth,
      { get: () => undefined } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const res = { clearCookie: jest.fn(), json: jest.fn((body) => body) };
    await expect(
      controller.logout({ headers: { cookie: 'access_token=invalid' } }, res),
    ).resolves.toEqual({ ok: true });
    expect(res.clearCookie).toHaveBeenCalledTimes(2);
  });

  it('exchange sends only the configured RFC 8693 fields', async () => {
    setup();
    const broker = new KeycloakBrokerService(
      {
        get: (name: string) =>
          (
            ({
              KEYCLOAK_URL: 'https://auth.example.com',
              KEYCLOAK_REALM: 'test',
              KEYCLOAK_CLIENT_ID: 'email-ops',
              KEYCLOAK_CLIENT_SECRET: 'fictional-secret',
            }) as Record<string, string>
          )[name],
      } as any,
      {} as any,
    );
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          access_token: 'fictional-exchanged-token',
          issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          token_type: 'Bearer',
          expires_in: 300,
        }),
    });
    await expect(
      broker.exchangeCalendarPerson('fictional-source-token', 'calendar:read'),
    ).resolves.toEqual({
      accessToken: 'fictional-exchanged-token',
      expiresIn: 300,
    });
    const [url, options] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe(`${issuer}/protocol/openid-connect/token`);
    expect(options.redirect).toBe('error');
    expect(options.headers.Authorization).toMatch(/^Basic /);
    const params = new URLSearchParams(options.body);
    expect(Object.fromEntries(params)).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: 'fictional-source-token',
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      audience: 'calendar-ops',
      scope: 'calendar:read',
    });
  });

  it('http issuer keeps broker refresh callers and configured timeout while calendar stays unavailable', async () => {
    const x = setup();
    const auth = { readKcRefreshState: jest.fn().mockResolvedValue(x.user) } as any;
    const broker = new KeycloakBrokerService(
      {
        get: (name: string) =>
          (
            ({
              KEYCLOAK_URL: 'http://auth.example.com',
              KEYCLOAK_REALM: 'test',
              KEYCLOAK_CLIENT_ID: 'email-ops',
              KEYCLOAK_CLIENT_SECRET: 'fictional-secret',
              KEYCLOAK_TIMEOUT_MS: '12000',
            }) as Record<string, string>
          )[name],
      } as any,
      auth,
    );
    const source = token({ session_state: 'fictional-session', aud: ['account'] });
    global.fetch = jest.fn(async (url: string) => {
      if (url.endsWith('/protocol/openid-connect/token'))
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ access_token: source }),
        };
      if (url.endsWith('/broker/google/token'))
        return { ok: true, status: 200, text: async () => 'fictional-provider-access' };
      if (url.endsWith('/account/linked-accounts/google')) return { ok: true, status: 204 };
      if (url.includes('/account/linked-accounts?'))
        return { ok: true, status: 200, json: async () => [] };
      if (url.endsWith('/userinfo'))
        return {
          ok: true,
          status: 200,
          json: async () => ({ picture: 'https://images.example.com/a.png' }),
        };
      throw new Error('unexpected stub URL');
    }) as any;
    const timer = jest.spyOn(global, 'setTimeout');
    await expect(broker.getProviderAccessToken(x.user, 'google')).resolves.toBe(
      'fictional-provider-access',
    );
    await expect(
      broker.buildAccountLinkUrl(x.user, 'google', 'https://email.example.com/callback'),
    ).resolves.toMatch(/^http:\/\/auth\.example\.com\/realms\/test\/broker\/google\/link\?/);
    await expect(broker.unlinkBrokerIdentity(x.user, 'google')).resolves.toMatchObject({
      ok: true,
    });
    await expect(broker.getUserAvatarUrl(x.user)).resolves.toBe('https://images.example.com/a.png');
    expect(timer.mock.calls.some((call) => call[1] === 12000)).toBe(true);
    expect(
      (global.fetch as jest.Mock).mock.calls.filter(([url]) =>
        url.endsWith('/protocol/openid-connect/token'),
      ),
    ).toHaveLength(4);
    (global.fetch as jest.Mock).mockClear();
    await expect(broker.refreshCalendarPerson(x.user.id, async () => x.user)).rejects.toMatchObject(
      { status: 503, code: 'calendar_identity_unavailable' },
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
