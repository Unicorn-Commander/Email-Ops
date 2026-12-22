import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { User } from '@prisma/client';
import { encrypt } from '../connected-accounts/crypto';
import { AuthService } from './auth.service';
import { KeycloakBrokerService } from './keycloak-broker.service';

const KEY = Buffer.alloc(32, 23).toString('base64');

describe('KeycloakBrokerService', () => {
  const prev = {
    CONNECTED_ACCOUNT_ENC_KEY: process.env.CONNECTED_ACCOUNT_ENC_KEY,
    KEYCLOAK_URL: process.env.KEYCLOAK_URL,
    KEYCLOAK_REALM: process.env.KEYCLOAK_REALM,
    KEYCLOAK_CLIENT_ID: process.env.KEYCLOAK_CLIENT_ID,
    KEYCLOAK_CLIENT_SECRET: process.env.KEYCLOAK_CLIENT_SECRET,
    KEYCLOAK_TIMEOUT_MS: process.env.KEYCLOAK_TIMEOUT_MS,
  };

  const authService = {
    storeKcRefreshToken: jest.fn().mockResolvedValue(undefined),
  } as unknown as AuthService;

  const config = {
    get: (key: string, fallback?: string) => {
      const value = process.env[key];
      return value === undefined ? fallback : value;
    },
  } as unknown as ConfigService;

  beforeEach(() => {
    process.env.CONNECTED_ACCOUNT_ENC_KEY = KEY;
    process.env.KEYCLOAK_URL = 'https://auth.example.test';
    process.env.KEYCLOAK_REALM = 'uchub';
    process.env.KEYCLOAK_CLIENT_ID = 'email-ops';
    process.env.KEYCLOAK_CLIENT_SECRET = 'client-secret';
    process.env.KEYCLOAK_TIMEOUT_MS = '1000';
    process.env.JEST_WORKER_ID = process.env.JEST_WORKER_ID || '1';
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function makeService() {
    return new KeycloakBrokerService(config, authService);
  }

  function makeUser(): User {
    return {
      id: 'u1',
      kcRefreshTokenEnc: encrypt({ refresh_token: 'kc-refresh-token' }),
    } as User;
  }

  function refreshResponse(body: Record<string, unknown>) {
    return {
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as any;
  }

  function okTextResponse(body: string) {
    return {
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('json not expected');
      },
      text: async () => body,
    } as any;
  }

  it('returns null when the user has no stored refresh token', async () => {
    const svc = makeService();
    await expect(
      svc.getProviderAccessToken({ id: 'u1', kcRefreshTokenEnc: null } as User, 'google'),
    ).resolves.toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('refreshes the KC token, re-stores rotated refresh tokens, and fetches the broker token', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(
        refreshResponse({ access_token: 'kc-access', refresh_token: 'rotated' }),
      )
      .mockResolvedValueOnce(okTextResponse('provider-access-token'));

    const svc = makeService();
    const user = makeUser();
    await expect(svc.getProviderAccessToken(user, 'google')).resolves.toBe('provider-access-token');

    expect(authService.storeKcRefreshToken).toHaveBeenCalledWith(user, 'rotated');
    expect(global.fetch).toHaveBeenNthCalledWith(
      1,
      'https://auth.example.test/realms/uchub/protocol/openid-connect/token',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/x-www-form-urlencoded',
        }),
      }),
    );
    expect(global.fetch).toHaveBeenNthCalledWith(
      2,
      'https://auth.example.test/realms/uchub/broker/google/token',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Authorization: 'Bearer kc-access',
        }),
      }),
    );
  });

  it('parses broker JSON payloads with access_token', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
      .mockResolvedValueOnce(okTextResponse(JSON.stringify({ access_token: 'provider-json' })));

    const svc = makeService();
    await expect(svc.getProviderAccessToken(makeUser(), 'microsoft')).resolves.toBe(
      'provider-json',
    );
  });

  it('parses broker JSON payloads with token', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
      .mockResolvedValueOnce(okTextResponse(JSON.stringify({ token: 'provider-token' })));

    const svc = makeService();
    await expect(svc.getProviderAccessToken(makeUser(), 'google')).resolves.toBe('provider-token');
  });

  it('accepts a raw broker body token', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
      .mockResolvedValueOnce(okTextResponse('raw-provider-token'));

    const svc = makeService();
    await expect(svc.getProviderAccessToken(makeUser(), 'google')).resolves.toBe(
      'raw-provider-token',
    );
  });

  it('returns null on broker HTTP failures', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        text: async () => 'forbidden',
      });

    const svc = makeService();
    await expect(svc.getProviderAccessToken(makeUser(), 'google')).resolves.toBeNull();
  });

  function statusResponse(status: number, body?: unknown) {
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => (body === undefined ? '' : JSON.stringify(body)),
    };
  }

  function collectLogs() {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    return {
      warn,
      debug,
      log,
      text: () => JSON.stringify([...warn.mock.calls, ...debug.mock.calls, ...log.mock.calls]),
      restore: () => {
        warn.mockRestore();
        debug.mockRestore();
        log.mockRestore();
      },
    };
  }

  it('unlinks only the requested provider for the user whose token was refreshed', async () => {
    const logs = collectLogs();
    const userA = makeUser();
    const userB = {
      id: 'u2',
      kcRefreshTokenEnc: encrypt({ refresh_token: 'other-user-refresh' }),
    } as User;
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(
        refreshResponse({ access_token: 'access-a', refresh_token: 'rotated-a' }),
      )
      .mockResolvedValueOnce(statusResponse(204))
      .mockResolvedValueOnce(statusResponse(200, [{ providerAlias: 'microsoft', connected: true }]))
      .mockResolvedValueOnce(
        refreshResponse({ access_token: 'access-b', refresh_token: 'rotated-b' }),
      )
      .mockResolvedValueOnce(statusResponse(204))
      .mockResolvedValueOnce(statusResponse(200, []));

    const svc = makeService();
    const first = await svc.unlinkBrokerIdentity(userA, 'google');
    const second = await svc.unlinkBrokerIdentity(userB, 'microsoft');

    expect(first).toEqual({
      ok: true,
      alreadyAbsent: false,
      remainingAliases: ['microsoft'],
    });
    expect(second).toEqual({ ok: true, alreadyAbsent: false, remainingAliases: [] });
    expect(JSON.stringify(first)).not.toMatch(/access-a|rotated-a|kc-refresh-token/);
    expect(JSON.stringify(second)).not.toMatch(/access-b|rotated-b|other-user-refresh/);

    const calls = (global.fetch as jest.Mock).mock.calls;
    expect(String(calls[0][1].body)).toContain('refresh_token=kc-refresh-token');
    expect(String(calls[0][1].body)).not.toContain('other-user-refresh');
    expect(calls[1][0]).toBe(
      'https://auth.example.test/realms/uchub/account/linked-accounts/google',
    );
    expect(calls[1][1]).toEqual(
      expect.objectContaining({
        method: 'DELETE',
        headers: expect.objectContaining({ Authorization: 'Bearer access-a' }),
      }),
    );
    expect(String(calls[3][1].body)).toContain('refresh_token=other-user-refresh');
    expect(String(calls[3][1].body)).not.toContain('kc-refresh-token');
    expect(calls[4][0]).toBe(
      'https://auth.example.test/realms/uchub/account/linked-accounts/microsoft',
    );
    expect(calls[4][1].headers.Authorization).toBe('Bearer access-b');
    expect(
      calls
        .slice(3)
        .map((call) => String(call[0]))
        .join('\n'),
    ).not.toContain('google');
    expect(authService.storeKcRefreshToken).toHaveBeenNthCalledWith(1, userA, 'rotated-a');
    expect(authService.storeKcRefreshToken).toHaveBeenNthCalledWith(2, userB, 'rotated-b');
    expect(logs.text()).not.toMatch(
      /kc-refresh-token|other-user-refresh|access-a|access-b|rotated-a|rotated-b/,
    );
    logs.restore();
  });

  it('treats a broker outage as a typed failure and does not read another account', async () => {
    const logs = collectLogs();
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(refreshResponse({ access_token: 'access-a' }))
      .mockResolvedValueOnce(statusResponse(503));

    const svc = makeService();
    await expect(svc.unlinkBrokerIdentity(makeUser(), 'google')).resolves.toEqual({
      ok: false,
      reason: 'broker_down',
    });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(logs.text()).not.toMatch(/kc-refresh-token|access-a/);
    logs.restore();
  });

  it('reports the link already gone only after the list confirms it is absent', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(refreshResponse({ access_token: 'access-a' }))
      .mockResolvedValueOnce(statusResponse(400))
      .mockResolvedValueOnce(
        statusResponse(200, [{ providerAlias: 'microsoft', connected: true }]),
      );

    const svc = makeService();
    await expect(svc.unlinkBrokerIdentity(makeUser(), 'google')).resolves.toEqual({
      ok: true,
      alreadyAbsent: true,
      remainingAliases: ['microsoft'],
    });
  });

  it('keeps a refused unlink as rejected when the provider is still linked', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(refreshResponse({ access_token: 'access-a' }))
      .mockResolvedValueOnce(statusResponse(400))
      .mockResolvedValueOnce(statusResponse(200, [{ providerAlias: 'google', connected: true }]));

    const svc = makeService();
    await expect(svc.unlinkBrokerIdentity(makeUser(), 'google')).resolves.toEqual({
      ok: false,
      reason: 'rejected',
    });
  });

  it('does not call Keycloak when this user has no stored refresh token', async () => {
    const svc = makeService();
    await expect(
      svc.unlinkBrokerIdentity({ id: 'u1', kcRefreshTokenEnc: null } as User, 'microsoft'),
    ).resolves.toEqual({ ok: false, reason: 'no_session' });
    expect(global.fetch).not.toHaveBeenCalled();
  });
  /**
   * EO-ERRMASK-FIX-1c: a broker OUTAGE must be distinguishable from "no token /
   * not linked". getProviderAccessTokenOutcome carries the three-way verdict;
   * getProviderAccessToken keeps its exact null surface (unchanged for the
   * engine-mail-provider P3 lane and every existing caller).
   */
  describe('KeycloakBrokerService.getProviderAccessTokenOutcome (EO-ERRMASK-FIX-1c)', () => {
    function failResponse(status: number) {
      return { ok: false, status, text: async () => 'upstream error' } as any;
    }

    it('a transport failure on the broker token fetch reports unavailable', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockRejectedValueOnce(
          Object.assign(new Error('fetch failed'), { cause: new Error('ECONNREFUSED') }),
        );
      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'unavailable',
      });
    });

    it('a broker HTTP 5xx reports unavailable', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockResolvedValueOnce(failResponse(503));
      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'microsoft')).resolves.toEqual({
        status: 'unavailable',
      });
    });

    it('a broker HTTP 400 (alias refused) reports not-linked, unchanged behavior', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockResolvedValueOnce(failResponse(400));
      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'not-linked',
        cause: 'not_linked',
      });
    });

    it('a broker HTTP 404 reports not-linked', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockResolvedValueOnce(failResponse(404));
      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'not-linked',
        cause: 'not_linked',
      });
    });

    it('a broker HTTP 401 is about OUR broker token: unavailable, never not-linked (G2)', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockResolvedValueOnce(failResponse(401));
      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'unavailable',
      });
    });

    it('a broker HTTP 403 is about OUR client: unavailable, never not-linked (G2)', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockResolvedValueOnce(failResponse(403));
      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'unavailable',
      });
    });

    it('no stored refresh token reports not-linked (the real negative, no fetch)', async () => {
      const svc = makeService();
      await expect(
        svc.getProviderAccessTokenOutcome({ id: 'u1', kcRefreshTokenEnc: null } as User, 'google'),
      ).resolves.toEqual({ status: 'not-linked', cause: 'no_session' });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('a fetched provider token reports { status: token }', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockResolvedValueOnce(okTextResponse('provider-access-token'));
      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'token',
        token: 'provider-access-token',
      });
    });

    it('getProviderAccessToken keeps its null surface on an outage (unchanged)', async () => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockRejectedValueOnce(new Error('socket hang up'));
      const svc = makeService();
      await expect(svc.getProviderAccessToken(makeUser(), 'google')).resolves.toBeNull();
    });
  });

  /**
   * EO-BROKER-WARN-1 + G2: a 400/404 on the broker token endpoint is the
   * ordinary "not linked" answer, so it logs at debug; a refusal of OUR
   * token or client (401/403), like the outage paths (5xx, 408, 429, thrown
   * fetch), reports unavailable and keeps the warn.
   */
  describe('KeycloakBrokerService broker token log levels (EO-BROKER-WARN-1 + G2)', () => {
    it('a broker HTTP 400 reports not-linked and logs at debug, not warn', async () => {
      const logs = collectLogs();
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockResolvedValueOnce(statusResponse(400));

      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'not-linked',
        cause: 'not_linked',
      });
      expect(logs.debug).toHaveBeenCalledWith('Keycloak broker token fetch failed with HTTP 400');
      expect(logs.warn).not.toHaveBeenCalled();
      logs.restore();
    });

    it('a broker HTTP 429 is NOT an answer about the link: unavailable (F4)', async () => {
      const logs = collectLogs();
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockResolvedValueOnce(statusResponse(429));

      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'unavailable',
      });
      expect(logs.warn).toHaveBeenCalledWith('Keycloak broker token fetch failed with HTTP 429');
      logs.restore();
    });

    it('a broker HTTP 401 (our broker token refused) reports unavailable with the existing warn (G2)', async () => {
      const logs = collectLogs();
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockResolvedValueOnce(statusResponse(401));

      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'unavailable',
      });
      expect(logs.warn).toHaveBeenCalledWith('Keycloak broker token fetch failed with HTTP 401');
      expect(logs.debug).not.toHaveBeenCalled();
      logs.restore();
    });

    it('a broker HTTP 403 (our client refused) reports unavailable with the existing warn (G2)', async () => {
      const logs = collectLogs();
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockResolvedValueOnce(statusResponse(403));

      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'unavailable',
      });
      expect(logs.warn).toHaveBeenCalledWith('Keycloak broker token fetch failed with HTTP 403');
      expect(logs.debug).not.toHaveBeenCalled();
      logs.restore();
    });

    it('a 200 whose body does not parse is not an answer about the owner: unavailable (H3)', async () => {
      const logs = collectLogs();
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockResolvedValueOnce(okTextResponse('{"access_token": broken'));

      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'unavailable',
      });
      expect(logs.warn).toHaveBeenCalledWith('Keycloak broker token fetch failed with HTTP 200');
      expect(logs.debug).not.toHaveBeenCalled();
      logs.restore();
    });

    it('a broker HTTP 503 reports unavailable and logs at warn', async () => {
      const logs = collectLogs();
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockResolvedValueOnce(statusResponse(503));

      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'unavailable',
      });
      expect(logs.warn).toHaveBeenCalledWith('Keycloak broker token fetch failed with HTTP 503');
      expect(logs.debug).not.toHaveBeenCalled();
      logs.restore();
    });

    it('a thrown broker fetch reports unavailable and logs at warn', async () => {
      const logs = collectLogs();
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(refreshResponse({ access_token: 'kc-access' }))
        .mockRejectedValueOnce(
          Object.assign(new Error('fetch failed'), { cause: new Error('ECONNREFUSED') }),
        );

      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'unavailable',
      });
      expect(logs.warn).toHaveBeenCalledWith('Keycloak broker token fetch failed: Error');
      expect(logs.debug).not.toHaveBeenCalled();
      logs.restore();
    });
  });

  /**
   * EO-REFRESH-RECONNECT-1: a DEFINITIVE refresh-grant denial (OAuth
   * invalid_grant: the owner's session is gone) must stay distinguishable from
   * an outage (5xx / network), which is retryable. unlinkBrokerIdentity
   * surfaces the raw BrokerUnlinkReason, so it pins the distinction; the
   * getProviderAccessTokenOutcome contract (the engine provider's surface)
   * maps the denial to the definitive not-linked.
   */
  describe('KeycloakBrokerService refresh grant denied vs outage (EO-REFRESH-RECONNECT-1)', () => {
    function refreshFailure(status: number, body: string) {
      return { ok: false, status, text: async () => body } as any;
    }

    it('a 400 with error=invalid_grant is the definitive grant_denied verdict', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        refreshFailure(
          400,
          JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid refresh token' }),
        ),
      );
      const svc = makeService();
      await expect(svc.unlinkBrokerIdentity(makeUser(), 'google')).resolves.toEqual({
        ok: false,
        reason: 'grant_denied',
      });
    });

    it('a 400 WITHOUT invalid_grant is the retryable rejected (an our-side fault, F1)', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        refreshFailure(400, JSON.stringify({ error: 'invalid_request' })),
      );
      const svc = makeService();
      await expect(svc.unlinkBrokerIdentity(makeUser(), 'google')).resolves.toEqual({
        ok: false,
        reason: 'rejected',
      });
    });

    it('an unparseable 401 body is the retryable rejected (never a session verdict, F1)', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(refreshFailure(401, 'gateway says no'));
      const svc = makeService();
      await expect(svc.unlinkBrokerIdentity(makeUser(), 'google')).resolves.toEqual({
        ok: false,
        reason: 'rejected',
      });
    });

    it('a 401 invalid_client (a changed client secret) is rejected, not a session verdict (F1)', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        refreshFailure(401, JSON.stringify({ error: 'invalid_client' })),
      );
      const svc = makeService();
      await expect(svc.unlinkBrokerIdentity(makeUser(), 'google')).resolves.toEqual({
        ok: false,
        reason: 'rejected',
      });
    });

    it('a 5xx refresh failure stays the retryable broker_down (never grant_denied)', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(refreshFailure(503, 'upstream error'));
      const svc = makeService();
      await expect(svc.unlinkBrokerIdentity(makeUser(), 'google')).resolves.toEqual({
        ok: false,
        reason: 'broker_down',
      });
    });

    it('a network throw on the refresh stays broker_down', async () => {
      (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('socket hang up'));
      const svc = makeService();
      await expect(svc.unlinkBrokerIdentity(makeUser(), 'google')).resolves.toEqual({
        ok: false,
        reason: 'broker_down',
      });
    });

    it('the denial verdict never leaks the token or the body into the logs', async () => {
      const logs = collectLogs();
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        refreshFailure(
          400,
          JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid refresh token' }),
        ),
      );
      const svc = makeService();
      await expect(svc.unlinkBrokerIdentity(makeUser(), 'google')).resolves.toEqual({
        ok: false,
        reason: 'grant_denied',
      });
      expect(logs.text()).not.toMatch(/kc-refresh-token|Invalid refresh token/);
      logs.restore();
    });

    it('getProviderAccessTokenOutcome: invalid_grant is definitive not-linked; a 5xx is unavailable', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce(
        refreshFailure(400, JSON.stringify({ error: 'invalid_grant' })),
      );
      const svc = makeService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'not-linked',
        cause: 'grant_denied',
      });

      (global.fetch as jest.Mock).mockClear();
      (global.fetch as jest.Mock).mockResolvedValueOnce(refreshFailure(500, 'upstream error'));
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'microsoft')).resolves.toEqual({
        status: 'unavailable',
      });
    });
  });

  /**
   * EO-REFRESH-RECONNECT-1 (F1) through the path the app really uses:
   * authService.readKcRefreshState present, so refreshForBroker goes through
   * refreshCalendarPerson (the calendar/broker shared refresh), not the
   * compatibility branch. A 401 invalid_client (a changed client secret) is
   * a fault on OUR side and must report unavailable (retryable), while a 400
   * invalid_grant is the definitive denial and reports not-linked with the
   * grant_denied cause.
   */
  describe('KeycloakBrokerService refresh verdicts via readKcRefreshState (F1)', () => {
    function makeAppService() {
      const appAuth = {
        readKcRefreshState: jest.fn().mockResolvedValue(makeUser()),
        rotateKcRefreshToken: jest.fn().mockResolvedValue(false),
        storeKcRefreshToken: jest.fn().mockResolvedValue(undefined),
      } as unknown as AuthService;
      return new KeycloakBrokerService(config, appAuth);
    }

    it('a 401 invalid_client reports unavailable (an our-side fault, never a session verdict)', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ error: 'invalid_client' }),
      } as any);
      const svc = makeAppService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'unavailable',
      });
    });

    it('a 400 invalid_grant reports the definitive denial with the grant_denied cause', async () => {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'invalid_grant' }),
      } as any);
      const svc = makeAppService();
      await expect(svc.getProviderAccessTokenOutcome(makeUser(), 'google')).resolves.toEqual({
        status: 'not-linked',
        cause: 'grant_denied',
      });
    });
  });

  /**
   * EO-REFRESH-RECONNECT-1 (G1): loadRefreshToken used to return null both for
   * "no token stored" and for "stored but cannot be decrypted" (a missing,
   * changed or wrong key, damaged text). A decrypt failure is a fault on OUR
   * side: it is unavailable (the retryable 503 path), never the no_session
   * verdict, and it raises the rate-limited "stored sign-in token unreadable"
   * alarm with no id, no token and no crypto error text.
   */
  describe('KeycloakBrokerService unreadable stored token (G1)', () => {
    const FOREIGN_KEY = Buffer.alloc(32, 77).toString('base64');
    const DAMAGED_TEXT = Buffer.from(
      'this is definitely not a valid aes-gcm ciphertext blob',
      'utf8',
    ).toString('base64');

    function serviceForUser(user: User) {
      const appAuth = {
        readKcRefreshState: jest.fn().mockResolvedValue(user),
        rotateKcRefreshToken: jest.fn().mockResolvedValue(false),
        storeKcRefreshToken: jest.fn().mockResolvedValue(undefined),
      } as unknown as AuthService;
      return new KeycloakBrokerService(config, appAuth);
    }

    it('a stored token encrypted under a different key reports unavailable (never no_session)', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const previousKey = process.env.CONNECTED_ACCOUNT_ENC_KEY;
      process.env.CONNECTED_ACCOUNT_ENC_KEY = FOREIGN_KEY;
      const user = {
        id: 'u1',
        kcRefreshTokenEnc: encrypt({ refresh_token: 'kc-refresh-token' }),
      } as User;
      process.env.CONNECTED_ACCOUNT_ENC_KEY = previousKey;

      const svc = serviceForUser(user);
      await expect(svc.getProviderAccessTokenOutcome(user, 'google')).resolves.toEqual({
        status: 'unavailable',
      });
      // No token-endpoint call: the read failed before Keycloak was asked.
      expect(global.fetch).not.toHaveBeenCalled();
      // The alarm: fixed words only, once, no id, no token, no crypto text.
      expect(error.mock.calls.map((c) => String(c[0]))).toEqual([
        'stored sign-in token unreadable',
      ]);
      error.mockRestore();
    });

    it('a stored token with damaged text reports unavailable (never no_session)', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const user = { id: 'u1', kcRefreshTokenEnc: DAMAGED_TEXT } as User;

      const svc = serviceForUser(user);
      await expect(svc.getProviderAccessTokenOutcome(user, 'google')).resolves.toEqual({
        status: 'unavailable',
      });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(error.mock.calls.map((c) => String(c[0]))).toEqual([
        'stored sign-in token unreadable',
      ]);
      error.mockRestore();
    });

    it('a second unreadable read in the same hour raises no second alarm (rate-limited)', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const user = { id: 'u1', kcRefreshTokenEnc: DAMAGED_TEXT } as User;
      const svc = serviceForUser(user);

      await svc.getProviderAccessTokenOutcome(user, 'google');
      await svc.getProviderAccessTokenOutcome(user, 'google');
      expect(error.mock.calls.map((c) => String(c[0]))).toEqual([
        'stored sign-in token unreadable',
      ]);
      error.mockRestore();
    });

    it('the compatibility branch (no readKcRefreshState) maps an unreadable token to broker_down', async () => {
      const svc = new KeycloakBrokerService(config, authService);
      await expect(
        svc.getProviderAccessTokenOutcome({ id: 'u1', kcRefreshTokenEnc: DAMAGED_TEXT } as User, 'google'),
      ).resolves.toEqual({ status: 'unavailable' });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('no stored token at all still reports the definitive no_session (G1 keeps the split)', async () => {
      const user = { id: 'u1', kcRefreshTokenEnc: null } as User;
      const svc = serviceForUser(user);
      await expect(svc.getProviderAccessTokenOutcome(user, 'google')).resolves.toEqual({
        status: 'not-linked',
        cause: 'no_session',
      });
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });
});
