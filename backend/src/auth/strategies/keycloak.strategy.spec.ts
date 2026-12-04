import { ConfigService } from '@nestjs/config';
import { AuthService } from '../auth.service';
import { KEYCLOAK_USERINFO_TIMEOUT_MS, KeycloakStrategy } from './keycloak.strategy';

describe('KeycloakStrategy.validate', () => {
  const config = {
    get: (key: string, fallback?: string) => {
      const values: Record<string, string | undefined> = {
        KEYCLOAK_URL: 'https://auth.example.test',
        KEYCLOAK_REALM: 'uchub',
        KEYCLOAK_CALLBACK_URL: '/api/v1/auth/keycloak/callback',
        KEYCLOAK_CLIENT_ID: 'email-ops',
        KEYCLOAK_CLIENT_SECRET: 'client-secret',
      };
      return values[key] ?? fallback;
    },
  } as unknown as ConfigService;

  const authService = {
    validateKeycloakUser: jest.fn(),
    storeKcRefreshToken: jest.fn().mockResolvedValue(undefined),
  } as unknown as AuthService;

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
  });

  it('stores the refresh token after the user is resolved', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ sub: 'kc-sub', email: 'user@example.test', email_verified: true }),
    });
    (authService.validateKeycloakUser as jest.Mock).mockResolvedValue({ id: 'u1' });

    const strategy = new KeycloakStrategy(config, authService);
    await expect(
      strategy.validate('access-token', 'refresh-token', { sub: 'ignored' }),
    ).resolves.toEqual({ id: 'u1' });

    expect(authService.validateKeycloakUser).toHaveBeenCalledWith(
      'kc-sub',
      {
        sub: 'kc-sub',
        email: 'user@example.test',
        email_verified: true,
      },
      'access-token',
    );
    expect(authService.storeKcRefreshToken).toHaveBeenCalledWith({ id: 'u1' }, 'refresh-token');
  });

  it('retains ID-token picture claims while merging current userinfo attributes', async () => {
    const picture = 'https://cdn.example.test/avatars/user.png';
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ sub: 'kc-sub', email: 'user@example.test', email_verified: true }),
    });
    (authService.validateKeycloakUser as jest.Mock).mockResolvedValue({ id: 'u1' });

    const strategy = new KeycloakStrategy(config, authService);
    await strategy.validate('access-token', 'refresh-token', { picture });

    expect(authService.validateKeycloakUser).toHaveBeenCalledWith(
      'kc-sub',
      expect.objectContaining({ picture }),
      'access-token',
    );
  });

  it('returns the refreshed email and username from the browser callback path', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({
        sub: 'kc-sub',
        email: 'new.address@example.test',
        preferred_username: 'new-handle',
        email_verified: true,
      }),
    });
    (authService.validateKeycloakUser as jest.Mock).mockResolvedValue({
      id: 'u1',
      email: 'new.address@example.test',
      username: 'new-handle',
    });

    const strategy = new KeycloakStrategy(config, authService);
    await expect(
      strategy.validate('access-token', 'refresh-token', { sub: 'kc-sub' }),
    ).resolves.toMatchObject({
      id: 'u1',
      email: 'new.address@example.test',
      username: 'new-handle',
    });
  });

  it('boots when the self-host compose passes blank SSO settings', () => {
    // ConfigService.get returns '' (not the default) for a variable set to empty.
    const blank = { get: () => '' } as unknown as ConfigService;
    expect(() => new KeycloakStrategy(blank, authService)).not.toThrow();
  });

  it('EO-F92-13: aborts a never-resolving userinfo fetch on the module timeout', async () => {
    // Real AbortSignal.timeout machinery, shortened so the suite stays fast.
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms?: number) => realTimeout(Math.min(ms ?? 10, 10)));
    // A hung identity provider: the promise never settles on its own; it only
    // rejects when the request's signal aborts.
    (global.fetch as jest.Mock).mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          if (!signal) return;
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    (authService.validateKeycloakUser as jest.Mock).mockResolvedValue({ id: 'u1' });

    const strategy = new KeycloakStrategy(config, authService);
    // Same outcome as an unreachable identity provider today: the fetch error
    // is swallowed and the passport profile still resolves the user.
    await expect(
      strategy.validate('access-token', 'refresh-token', { sub: 'kc-sub' }),
    ).resolves.toEqual({ id: 'u1' });

    expect(timeoutSpy).toHaveBeenCalledWith(KEYCLOAK_USERINFO_TIMEOUT_MS);
    expect(authService.validateKeycloakUser).toHaveBeenCalledWith('kc-sub', { sub: 'kc-sub' });
    timeoutSpy.mockRestore();
  });
});
