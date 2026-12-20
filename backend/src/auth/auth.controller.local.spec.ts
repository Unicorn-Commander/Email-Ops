import { AuthController, LocalLoginDto } from './auth.controller';
import { AuthService } from './auth.service';

describe('AuthController local login', () => {
  it('sets a non-secure cookie for an HTTP self-host frontend', async () => {
    const authService = {
      localLogin: jest.fn().mockResolvedValue({
        access_token: 'local-session',
        user: { id: 'user-1', email: 'admin@example.test' },
      }),
      isLocalLoginEnabled: jest.fn().mockReturnValue(true),
    } as unknown as AuthService;
    const config = {
      get: jest.fn((key: string, fallback?: string) => {
        const values: Record<string, string> = {
          AUTH_COOKIE_SECURE: 'false',
          FRONTEND_URL: 'http://127.0.0.1:3000',
          JWT_EXPIRES_IN: '1d',
        };
        return values[key] ?? fallback;
      }),
    } as any;
    const response = {
      cookie: jest.fn(),
      json: jest.fn((body) => body),
    } as any;
    const controller = new AuthController(authService, config, {} as any, {} as any, {} as any);

    const result = await controller.localLogin(
      { email: 'admin@example.test', password: 'correct horse battery staple' } as LocalLoginDto,
      response,
    );

    expect(result.access_token).toBe('local-session');
    expect(response.cookie).toHaveBeenCalledWith(
      'access_token',
      'local-session',
      expect.objectContaining({ httpOnly: true, secure: false, sameSite: 'lax' }),
    );
  });

  it('reports whether local login is enabled without exposing credentials', () => {
    const authService = {
      isLocalLoginEnabled: jest.fn().mockReturnValue(true),
    } as unknown as AuthService;
    const controller = new AuthController(authService, {} as any, {} as any, {} as any, {} as any);

    expect(controller.localLoginEnabled()).toEqual({ enabled: true });
    expect(authService.isLocalLoginEnabled).toHaveBeenCalledTimes(1);
  });

  it('reports disabled when the backend has no local bootstrap credentials', () => {
    const authService = {
      isLocalLoginEnabled: jest.fn().mockReturnValue(false),
    } as unknown as AuthService;
    const controller = new AuthController(authService, {} as any, {} as any, {} as any, {} as any);

    expect(controller.localLoginEnabled()).toEqual({ enabled: false });
  });
});

describe('AuthController current-user profile', () => {
  it('returns the avatarUrl field from /auth/me', async () => {
    const controller = new AuthController(
      {} as any,
      {} as any,
      {} as any,
      { getUserAvatarUrl: jest.fn() } as any,
      { user: { update: jest.fn() } } as any,
    );
    const user = {
      id: 'avatar-user-1',
      email: 'casey@example.test',
      username: 'casey',
      firstName: 'Casey',
      lastName: 'Example',
      avatarUrl: 'https://cdn.example.test/avatars/casey.png',
      isActive: true,
      lastLoginAt: null,
      createdAt: new Date('2026-11-05T12:00:00.000Z'),
    } as any;

    const response = await controller.getMe(user);

    expect(response).toEqual(
      expect.objectContaining({
        id: 'avatar-user-1',
        email: 'casey@example.test',
        avatarUrl: 'https://cdn.example.test/avatars/casey.png',
      }),
    );
    expect(response).not.toHaveProperty('picture');
  });

  it('EO-SWALLOWED-EMPTY-FIX-1 (F6): a FAILED broker avatar read is surfaced, not silently swallowed', async () => {
    const controller = new AuthController(
      {} as any,
      {} as any,
      {} as any,
      { getUserAvatarUrl: jest.fn().mockRejectedValue(new Error('userinfo 503')) } as any,
      { user: { update: jest.fn() } } as any,
    );
    const user = {
      id: 'avatar-user-2',
      email: 'casey@example.test',
      username: 'casey',
      firstName: 'Casey',
      lastName: 'Example',
      avatarUrl: null,
      isActive: true,
      lastLoginAt: null,
      createdAt: new Date('2026-11-05T12:00:00.000Z'),
    } as any;

    const response = await controller.getMe(user);

    // Still a 200 profile (the sign-in decision is untouched), but the failed
    // avatar read is now an explicit signal instead of a silent null.
    expect(response.avatarUrl).toBeNull();
    expect(response).toHaveProperty('avatarUnavailable', true);
  });

  it('EO-SWALLOWED-EMPTY-FIX-1 (F6): a successful avatar resolve stays the old shape (no new field)', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    const controller = new AuthController(
      {} as any,
      {} as any,
      {} as any,
      { getUserAvatarUrl: jest.fn().mockResolvedValue('https://cdn.example.test/avatars/casey.png') } as any,
      { user: { update } } as any,
    );
    const user = {
      id: 'avatar-user-3',
      email: 'casey@example.test',
      username: 'casey',
      firstName: 'Casey',
      lastName: 'Example',
      avatarUrl: null,
      isActive: true,
      lastLoginAt: null,
      createdAt: new Date('2026-11-05T12:00:00.000Z'),
    } as any;

    const response = await controller.getMe(user);

    expect(response.avatarUrl).toBe('https://cdn.example.test/avatars/casey.png');
    expect(update).toHaveBeenCalledWith({
      where: { id: 'avatar-user-3' },
      data: { avatarUrl: 'https://cdn.example.test/avatars/casey.png' },
    });
    expect(response).not.toHaveProperty('avatarUnavailable');
  });
});
