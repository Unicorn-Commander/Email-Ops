import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { JsonWebTokenError } from 'jsonwebtoken';
import { AuthService } from './auth.service';
import { NoWorkspaceAccessException } from './no-workspace-access.exception';
import { PrismaService } from '../prisma/prisma.service';
import { decrypt } from '../connected-accounts/crypto';

const KEY = Buffer.alloc(32, 19).toString('base64');

describe('AuthService.storeKcRefreshToken', () => {
  const mailboxAccount = {
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const prisma = {
    user: {
      update: jest.fn().mockResolvedValue({}),
    },
    mailboxAccount,
    systemClient: { mailboxAccount },
    withWorkspace: jest.fn(async (_ws: string, _key: string | null, run: (tx: unknown) => Promise<unknown>) =>
      run({ mailboxAccount }),
    ),
  } as unknown as PrismaService;

  const jwt = {
    sign: jest.fn(),
  } as any;

  const prevKey = process.env.CONNECTED_ACCOUNT_ENC_KEY;

  beforeEach(() => {
    process.env.CONNECTED_ACCOUNT_ENC_KEY = KEY;
    jest.clearAllMocks();
    (mailboxAccount.findMany as jest.Mock).mockResolvedValue([]);
    (mailboxAccount.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
  });

  afterEach(() => {
    if (prevKey === undefined) delete process.env.CONNECTED_ACCOUNT_ENC_KEY;
    else process.env.CONNECTED_ACCOUNT_ENC_KEY = prevKey;
  });

  function makeService() {
    return new AuthService(jwt, prisma);
  }

  it('encrypts and persists the Keycloak refresh token', async () => {
    const svc = makeService();
    await svc.storeKcRefreshToken({ id: 'u1' } as any, 'refresh-123');
    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    const arg = (prisma.user.update as jest.Mock).mock.calls[0][0];
    expect(arg.where).toEqual({ id: 'u1' });
    expect(arg.data.kcRefreshUpdatedAt).toBeInstanceOf(Date);
    const decrypted = decrypt<{ refresh_token: string }>(arg.data.kcRefreshTokenEnc);
    expect(decrypted).toEqual({ refresh_token: 'refresh-123' });
  });

  it('no-ops when the refresh token is empty', async () => {
    const svc = makeService();
    await svc.storeKcRefreshToken({ id: 'u1' } as any, '');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('no-ops when the encryption key is missing', async () => {
    delete process.env.CONNECTED_ACCOUNT_ENC_KEY;
    const svc = makeService();
    await svc.storeKcRefreshToken({ id: 'u1' } as any, 'refresh-123');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});

/**
 * EO-REFRESH-RECONNECT-1: a stored refresh token means the owner just signed
 * in again, so the needs-reconnect state the inbound sweep stamped on this
 * user's external mailboxes is stale and must be cleared (fenced per row,
 * cross-workspace enumeration on the sanctioned systemClient). Degrade-clean:
 * a clear failure never fails the sign-in.
 */
describe('AuthService.storeKcRefreshToken clears needs-reconnect (EO-REFRESH-RECONNECT-1)', () => {
  const mailboxAccount = {
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const prisma = {
    user: {
      update: jest.fn().mockResolvedValue({}),
    },
    mailboxAccount,
    systemClient: { mailboxAccount },
    withWorkspace: jest.fn(async (_ws: string, _key: string | null, run: (tx: unknown) => Promise<unknown>) =>
      run({ mailboxAccount }),
    ),
  } as unknown as PrismaService;

  const prevKey = process.env.CONNECTED_ACCOUNT_ENC_KEY;

  beforeEach(() => {
    process.env.CONNECTED_ACCOUNT_ENC_KEY = KEY;
    jest.clearAllMocks();
    (mailboxAccount.findMany as jest.Mock).mockResolvedValue([]);
    (mailboxAccount.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
  });

  afterEach(() => {
    if (prevKey === undefined) delete process.env.CONNECTED_ACCOUNT_ENC_KEY;
    else process.env.CONNECTED_ACCOUNT_ENC_KEY = prevKey;
  });

  function makeService() {
    return new AuthService({ sign: jest.fn() } as any, prisma);
  }

  it('clears the stamped state on every external mailbox owned by the user, fenced per workspace', async () => {
    (mailboxAccount.findMany as jest.Mock).mockResolvedValue([
      { id: 'mb-gmail', workspaceId: 'ws-a' },
      { id: 'mb-msft', workspaceId: 'ws-b' },
    ]);
    const svc = makeService();
    await svc.storeKcRefreshToken({ id: 'u1', keycloakId: 'kc-1' } as any, 'refresh-123');

    // The token was stored first...
    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    // ...and the enumeration scanned ONLY external providers with stamped state,
    // under BOTH owner-key flavors (the sub and the local User.id).
    expect(mailboxAccount.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          provider: { in: ['gmail', 'microsoft'] },
          needsReconnectAt: { not: null },
          ownerKey: { in: ['kc-1', 'u1'] },
        }),
      }),
    );
    // Every per-row mutation stays fenced through withWorkspace for THAT row's
    // workspace and re-checks the stamp (a concurrent sweep may have set it
    // again between enumeration and clear: only still-stamped rows clear).
    expect(prisma.withWorkspace).toHaveBeenCalledTimes(2);
    expect(prisma.withWorkspace).toHaveBeenNthCalledWith(1, 'ws-a', 'kc-1', expect.any(Function));
    expect(prisma.withWorkspace).toHaveBeenNthCalledWith(2, 'ws-b', 'kc-1', expect.any(Function));
    expect(mailboxAccount.updateMany).toHaveBeenCalledTimes(2);
    const [firstArg, secondArg] = (mailboxAccount.updateMany as jest.Mock).mock.calls.map(
      (call: unknown[]) => call[0],
    );
    expect(firstArg).toEqual({
      where: { id: 'mb-gmail', needsReconnectAt: { not: null } },
      data: { needsReconnectAt: null, needsReconnectReason: null },
    });
    expect(secondArg).toEqual({
      where: { id: 'mb-msft', needsReconnectAt: { not: null } },
      data: { needsReconnectAt: null, needsReconnectReason: null },
    });
  });

  it('writes nothing per-row when no mailbox carries stamped state', async () => {
    (mailboxAccount.findMany as jest.Mock).mockResolvedValue([]);
    const svc = makeService();
    await svc.storeKcRefreshToken({ id: 'u1', keycloakId: 'kc-1' } as any, 'refresh-123');
    expect(mailboxAccount.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.withWorkspace).not.toHaveBeenCalled();
    expect(mailboxAccount.updateMany).not.toHaveBeenCalled();
  });

  it('a clear failure never fails the sign-in (the token is still stored)', async () => {
    (mailboxAccount.findMany as jest.Mock).mockRejectedValue(
      new Error('connection to server lost'),
    );
    const svc = makeService();
    await expect(
      svc.storeKcRefreshToken({ id: 'u1', keycloakId: 'kc-1' } as any, 'refresh-123'),
    ).resolves.toBeUndefined();
    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    expect(prisma.withWorkspace).not.toHaveBeenCalled();
  });

  it('an unlinked local user (no keycloakId) still clears by the local User.id', async () => {
    (mailboxAccount.findMany as jest.Mock).mockResolvedValue([
      { id: 'mb-local', workspaceId: 'ws-a' },
    ]);
    const svc = makeService();
    await svc.storeKcRefreshToken({ id: 'u1', keycloakId: null } as any, 'refresh-123');
    expect(mailboxAccount.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ ownerKey: { in: ['u1'] } }),
      }),
    );
    expect(prisma.withWorkspace).toHaveBeenCalledTimes(1);
  });
});

describe('AuthService.generateTokenForUser', () => {
  const prisma = {} as PrismaService;
  const jwt = {
    sign: jest.fn().mockReturnValue('signed-session'),
  } as any;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('includes the stable Keycloak subject in local session tokens', async () => {
    const svc = new AuthService(jwt, prisma);
    const user = {
      id: 'local-user-id',
      keycloakId: 'keycloak-user-id',
      email: 'user@example.test',
      username: 'user',
      firstName: 'Test',
      lastName: 'User',
    } as any;

    const result = await svc.generateTokenForUser(user);

    expect(jwt.sign).toHaveBeenCalledWith({
      sub: 'local-user-id',
      uc_uid: 'keycloak-user-id',
      email: 'user@example.test',
      role: 'MEMBER',
      username: 'user',
    });
    expect(result.access_token).toBe('signed-session');
  });

  it('does not add an empty stable subject for an unlinked local user', async () => {
    const svc = new AuthService(jwt, prisma);
    const user = {
      id: 'local-user-id',
      keycloakId: null,
      email: 'user@example.test',
      username: 'user',
      firstName: 'Test',
      lastName: 'User',
    } as any;

    await svc.generateTokenForUser(user);

    expect(jwt.sign).toHaveBeenCalledWith({
      sub: 'local-user-id',
      email: 'user@example.test',
      role: 'MEMBER',
      username: 'user',
    });
  });
});

describe('AuthService.validateKeycloakUser avatar upsert', () => {
  function makeService(existing: any, collisions: any[] = []) {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(existing),
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
          if (where.email?.equals) {
            const normalized = where.email.equals.trim().toLowerCase();
            return (
              collisions.find(
                (row) => row.email.trim().toLowerCase() === normalized,
              ) ?? null
            );
          }
          if (where.username) {
            return collisions.find((row) => row.username === where.username) ?? null;
          }
          return null;
        }),
        update: jest.fn().mockImplementation(async ({ data }: any) => ({ ...existing, ...data })),
      },
    } as unknown as PrismaService;
    return { service: new AuthService({} as any, prisma), prisma };
  }

  function existingUser(avatarUrl: string | null = null) {
    return {
      id: 'avatar-user-1',
      email: 'casey@example.test',
      username: 'casey',
      firstName: 'Casey',
      lastName: 'Example',
      keycloakId: 'kc-avatar-1',
      avatarUrl,
      isActive: true,
    };
  }

  it('stores the HTTPS picture claim on every SSO login', async () => {
    const { service, prisma } = makeService(existingUser());
    const avatarUrl = 'https://cdn.example.test/avatars/casey.png';

    const resolved = await service.validateKeycloakUser('kc-avatar-1', { picture: avatarUrl });

    expect(resolved.avatarUrl).toBe(avatarUrl);
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'avatar-user-1' },
      data: expect.objectContaining({ avatarUrl }),
    });
  });

  it('clears the stored URL when the current token has no avatar claim', async () => {
    const { service, prisma } = makeService(
      existingUser('https://cdn.example.test/avatars/old-casey.png'),
    );

    const resolved = await service.validateKeycloakUser('kc-avatar-1', {});

    expect(resolved.avatarUrl).toBeNull();
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'avatar-user-1' },
      data: expect.objectContaining({ avatarUrl: null }),
    });
  });

  it('rejects an oversized data URI instead of persisting it', async () => {
    const { service, prisma } = makeService(existingUser());
    const oversizedDataUri = `data:image/png;base64,${'A'.repeat(64 * 1024)}`;

    const resolved = await service.validateKeycloakUser('kc-avatar-1', {
      picture: oversizedDataUri,
    });

    expect(resolved.avatarUrl).toBeNull();
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'avatar-user-1' },
      data: expect.objectContaining({ avatarUrl: null }),
    });
  });

  it('accepts the flat Keycloak avatar_url attribute when picture is absent', async () => {
    const { service } = makeService(existingUser());
    const avatarUrl = 'https://cdn.example.test/avatars/casey-attribute.png';

    const resolved = await service.validateKeycloakUser('kc-avatar-1', {
      attributes: { avatar_url: [avatarUrl] },
    });

    expect(resolved.avatarUrl).toBe(avatarUrl);
  });
});

describe('AuthService.validateKeycloakUser identity sync', () => {
  const currentUser = {
    id: 'human-user-1',
    email: 'old.address@example.test',
    username: 'old-handle',
    firstName: 'Casey',
    lastName: 'Example',
    keycloakId: 'kc-human-1',
    avatarUrl: null,
    isActive: true,
  };

  function makeService(existing: any = currentUser, collisions: any[] = []) {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(existing),
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
          if (where.email?.equals) {
            const normalized = where.email.equals.trim().toLowerCase();
            return (
              collisions.find(
                (row) => row.email.trim().toLowerCase() === normalized,
              ) ?? null
            );
          }
          if (where.username) {
            return collisions.find((row) => row.username === where.username) ?? null;
          }
          return null;
        }),
        update: jest.fn().mockImplementation(async ({ data }: any) => ({ ...existing, ...data })),
      },
      invitation: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    return { service: new AuthService({} as any, prisma), prisma };
  }

  it('refreshes email and preferred username by sub and returns the refreshed profile', async () => {
    const { service, prisma } = makeService();

    const resolved = await service.validateKeycloakUser('kc-human-1', {
      email: '  New.Address@Example.Test  ',
      email_verified: true,
      preferred_username: 'new-handle',
    });

    expect(resolved).toMatchObject({
      id: 'human-user-1',
      email: 'New.Address@Example.Test',
      username: 'new-handle',
    });
    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { keycloakId: 'kc-human-1' },
    });
    expect(prisma.user.findUnique).not.toHaveBeenCalledWith({
      where: { email: 'New.Address@Example.Test' },
    });
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'human-user-1' },
      data: expect.objectContaining({
        email: 'New.Address@Example.Test',
        username: 'new-handle',
      }),
    });
  });

  it('does not include identity fields in the login write when normalized claims are unchanged', async () => {
    const { service, prisma } = makeService();

    await service.validateKeycloakUser('kc-human-1', {
      email: ' OLD.ADDRESS@example.test ',
      email_verified: true,
      preferred_username: 'old-handle',
    });

    const update = (prisma.user.update as jest.Mock).mock.calls[0][0];
    expect(update.data).not.toHaveProperty('email');
    expect(update.data).not.toHaveProperty('username');
  });

  it('keeps both old values and signs in when new identity values collide', async () => {
    const conflictingUser = {
      id: 'human-user-2',
      email: 'new.address@example.test',
      username: 'new-handle',
    };
    const { service, prisma } = makeService(currentUser, [conflictingUser]);
    const warn = jest.spyOn((service as any).logger, 'warn');

    const resolved = await service.validateKeycloakUser('kc-human-1', {
      email: ' New.Address@Example.Test ',
      email_verified: true,
      preferred_username: 'new-handle',
    });

    expect(resolved).toMatchObject({
      id: 'human-user-1',
      email: 'old.address@example.test',
      username: 'old-handle',
    });
    const update = (prisma.user.update as jest.Mock).mock.calls[0][0];
    expect(update.data).not.toHaveProperty('email');
    expect(update.data).not.toHaveProperty('username');
    expect(warn).toHaveBeenCalledTimes(1);
    const warning = JSON.parse(String(warn.mock.calls[0][0]));
    expect(warning).toMatchObject({
      event: 'auth.identity_sync_collision',
      userId: 'human-user-1',
      conflictingUserIds: ['human-user-2'],
      fields: ['email', 'username'],
    });
    expect(String(warn.mock.calls[0][0])).not.toContain('new.address@example.test');
    expect(String(warn.mock.calls[0][0])).not.toContain('new-handle');
  });

  // EO-AUTH-1: only a boolean true verification lets a changed email claim replace
  // the stored one; the username still refreshes, and the user still signs in.
  it.each([
    ['absent', undefined],
    ['null', null],
    ['the string "true"', 'true'],
    ['false', false],
  ])('keeps the stored email when email_verified is %s', async (_label, verified) => {
    const { service, prisma } = makeService();
    const profile: Record<string, unknown> = {
      email: 'new.address@example.test',
      preferred_username: 'new-handle',
    };
    if (verified !== undefined) profile.email_verified = verified;

    const resolved = await service.validateKeycloakUser('kc-human-1', profile);

    expect(resolved).toMatchObject({
      id: 'human-user-1',
      email: 'old.address@example.test',
      username: 'new-handle',
    });
    const update = (prisma.user.update as jest.Mock).mock.calls[0][0];
    expect(update.data).not.toHaveProperty('email');
    expect(update.data.username).toBe('new-handle');
  });

  it('returns the synchronized values through the verified bearer path', async () => {
    const { service } = makeService();

    const resolved = await service.validateJwtPayload({
      iss: 'https://auth.example.test/realms/uchub',
      sub: 'kc-human-1',
      email: 'fresh.address@example.test',
      email_verified: true,
      preferred_username: 'fresh-handle',
    });

    expect(resolved).toMatchObject({
      id: 'human-user-1',
      email: 'fresh.address@example.test',
      username: 'fresh-handle',
    });
  });

  it('keeps the stored email through the bearer path when the token omits email_verified', async () => {
    const { service, prisma } = makeService();

    const resolved = await service.validateJwtPayload({
      iss: 'https://auth.example.test/realms/uchub',
      sub: 'kc-human-1',
      email: 'fresh.address@example.test',
      preferred_username: 'fresh-handle',
    });

    expect(resolved).toMatchObject({ email: 'old.address@example.test', username: 'fresh-handle' });
    const update = (prisma.user.update as jest.Mock).mock.calls[0][0];
    expect(update.data).not.toHaveProperty('email');
  });
});

describe('AuthService.validateKeycloakUser local email linking', () => {
  const make = (keycloakId: string | null) => {
    const local = { id: 'local-1', email: 'person@example.com', keycloakId, isActive: true };
    const prisma = {
      user: {
        findUnique: jest.fn(async ({ where }: any) => (where.email ? local : null)),
        update: jest.fn(),
        create: jest.fn(),
      },
    } as unknown as PrismaService;
    return { prisma, service: new AuthService({} as any, prisma) };
  };

  it('never links an unverified email claim to an unlinked local user', async () => {
    const { prisma, service } = make(null);
    await expect(
      service.validateKeycloakUser('attacker-sub', {
        email: 'person@example.com',
        email_verified: false,
      }),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('refuses a Brigade token whose email belongs to another sub: read-only, 403 no_workspace_access (EO-BRIGADE-NOCLAIM-2)', async () => {
    const { prisma, service } = make('kc-owner');
    // A Brigade human token never links or rebinds: a row whose email matches
    // but that is linked to a DIFFERENT sub resolves to nobody. The pre-
    // NOCLAIM-2 shared validateKeycloakUser path answered this 401 identity
    // conflict; the read-only resolution answers 403 with zero rows written.
    await expect(
      service.validateJwtPayload({
        iss: 'https://brigade.unicorncommander.ai',
        // EO-BRIGADE-NOCLAIM-1: a workspace claim is mandatory for a Brigade
        // token; this test is about the identity resolution, not the claim gate.
        workspace_id: 'ws-brigade',
        sub: 'brigade-sub-1',
        email: 'person@example.com',
        email_verified: true,
      }),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.user.create).not.toHaveBeenCalled();
  });
});

describe('AuthService.validateJwtPayload avatar claims', () => {
  it('forwards picture and Keycloak attributes through the bearer upsert path', async () => {
    const prisma = { user: {} } as unknown as PrismaService;
    const service = new AuthService({} as any, prisma);
    const validateKeycloakUser = jest
      .spyOn(service, 'validateKeycloakUser')
      .mockResolvedValue({} as any);
    const avatarUrl = 'https://cdn.example.test/avatars/bearer.png';

    await service.validateJwtPayload(
      {
        iss: 'https://auth.example.test/realms/uchub',
        sub: 'kc-avatar-bearer',
        email: 'riley@example.test',
        email_verified: true,
        picture: avatarUrl,
        attributes: { picture: [avatarUrl] },
      },
      'signed-bearer-token',
    );

    expect(validateKeycloakUser).toHaveBeenCalledWith(
      'kc-avatar-bearer',
      expect.objectContaining({
        picture: avatarUrl,
        attributes: { picture: [avatarUrl] },
      }),
      'signed-bearer-token',
      expect.objectContaining({ cacheEntitlement: true }),
    );
  });
});

/**
 * EO-ERRMASK-FIX-1d: calendarSessionUser must keep null for the REAL negative
 * (bad signature / claim mismatch / no such user) but a DATABASE failure in
 * the user lookup is not "no session" - it answers a retryable 503.
 */
describe('AuthService.calendarSessionUser database honesty (EO-ERRMASK-FIX-1d)', () => {
  const ISSUER = 'https://auth.example.test/realms/uchub';
  const prisma = {
    user: {
      findUnique: jest.fn(),
    },
  } as unknown as PrismaService;

  function makeService(verifyImpl: () => any) {
    const jwt = { verify: jest.fn(verifyImpl) } as any;
    return new AuthService(jwt, prisma);
  }

  const goodPayload = {
    login_iss: ISSUER,
    login_sub: 'kc-1',
    uc_uid: 'kc-1',
    sub: 'u1',
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('a Prisma connection error in the lookup answers 503, not null', async () => {
    (prisma.user.findUnique as jest.Mock).mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Can't reach database server at `db:5432`", {
        code: 'P1001',
        clientVersion: '5.22.0',
      }),
    );
    const svc = makeService(() => goodPayload);
    await expect(svc.calendarSessionUser('session-jwt', ISSUER)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('a bad signature stays null (unchanged auth-negative)', async () => {
    const svc = makeService(() => {
      throw new JsonWebTokenError('invalid signature');
    });
    await expect(svc.calendarSessionUser('forged-jwt', ISSUER)).resolves.toBeNull();
  });

  it('an unknown user (lookup resolves null) stays null (unchanged)', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
    const svc = makeService(() => goodPayload);
    await expect(svc.calendarSessionUser('session-jwt', ISSUER)).resolves.toBeNull();
  });

  it('a real active session user still resolves (unchanged happy path)', async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: 'u1',
      isActive: true,
      keycloakId: 'kc-1',
    });
    const svc = makeService(() => goodPayload);
    await expect(svc.calendarSessionUser('session-jwt', ISSUER)).resolves.toMatchObject({
      id: 'u1',
    });
  });
});
