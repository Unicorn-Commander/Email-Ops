import { UnauthorizedException } from '@nestjs/common';
import { AuthService, __resetUserinfoCacheForTests } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { NoWorkspaceAccessException, NO_WORKSPACE_ACCESS_RESPONSE } from './no-workspace-access.exception';
import { clearOrgEntitlementCacheForTests } from './org-entitlements.client';
import { __resetAccessListCacheForTests } from './access-list';

/**
 * Tests for the "connector first touch" feature: a verified Keycloak realm
 * human-session token without an email claim triggers a userinfo fetch to
 * obtain the verified email, and the legacy JIT path requires email_verified
 * from a human session token.
 */
describe('AuthService connector first touch', () => {
  const REALM_ISSUER = 'https://auth.example.test/realms/uchub';
  const BEARER = 'fixture-bearer-token';
  const KC_SUB = 'kc-connector-1';
  const TEST_EMAIL = 'connector-test@example.com';

  let originalFetch: typeof global.fetch;
  let fetchMock: jest.Mock;
  let service: AuthService;
  let createdUser: any;
  let prisma: {
    user: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    invitation: { findFirst: jest.Mock };
  };

  beforeEach(() => {
    originalFetch = global.fetch;
    fetchMock = jest.fn();
    global.fetch = fetchMock as any;
    createdUser = null;

    prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          createdUser = {
            id: 'new-user-id',
            email: data.email,
            username: data.username || data.email,
            firstName: data.firstName || '',
            lastName: data.lastName || '',
            keycloakId: data.keycloakId,
            isActive: true,
          };
          return createdUser;
        }),
        update: jest.fn().mockImplementation(async ({ where, data }: any) => ({
          ...createdUser,
          ...data,
        })),
      },
      invitation: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    service = new AuthService({} as any, prisma as unknown as PrismaService);

    // Clear userinfo cache between tests
    __resetUserinfoCacheForTests();

    // Clear entitlement cache between tests
    clearOrgEntitlementCacheForTests();

    // Reset access list cache and set up a test access list
    __resetAccessListCacheForTests();
    process.env.EMAIL_OPS_ACCESS_LIST = `${TEST_EMAIL}:OWNER`;

    // Ensure entitlements are disabled for these tests
    delete process.env.EMAIL_OPS_ENTITLEMENTS_ENABLED;
    delete process.env.UC_ENTITLEMENTS_URL;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    __resetUserinfoCacheForTests();
    __resetAccessListCacheForTests();
    delete process.env.EMAIL_OPS_ACCESS_LIST;
    jest.restoreAllMocks();
  });

  function makeUserinfoResponse(email: string, emailVerified: boolean, sub = KC_SUB) {
    return {
      ok: true,
      status: 200,
      json: async () => ({ sub, email, email_verified: emailVerified }),
    };
  }

  it('fetches userinfo for a no-email human token and creates user with the fetched email', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = `fetched@example.com:OWNER`;
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue(makeUserinfoResponse('fetched@example.com', true));

    const user = await service.validateJwtPayload(
      {
        iss: REALM_ISSUER,
        sub: KC_SUB,
        email_verified: true,
        // no email claim
      },
      BEARER,
    );

    expect(user.id).toBe('new-user-id');
    expect(user.email).toBe('fetched@example.com');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `${REALM_ISSUER}/protocol/openid-connect/userinfo`,
      expect.objectContaining({
        method: 'GET',
        redirect: 'error',
        headers: expect.objectContaining({
          Authorization: `Bearer ${BEARER}`,
        }),
      }),
    );
  });

  it('does not fetch userinfo when the token already has an email claim', async () => {
    fetchMock.mockResolvedValue(makeUserinfoResponse('fetched@example.com', true));

    const user = await service.validateJwtPayload(
      {
        iss: REALM_ISSUER,
        sub: KC_SUB,
        email: TEST_EMAIL,
        email_verified: true,
      },
      BEARER,
    );

    expect(user.id).toBe('new-user-id');
    expect(user.email).toBe(TEST_EMAIL);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not fetch userinfo for an act/client_id token', async () => {
    fetchMock.mockResolvedValue(makeUserinfoResponse('fetched@example.com', true));

    await expect(
      service.validateJwtPayload(
        {
          iss: REALM_ISSUER,
          sub: KC_SUB,
          act: { client_id: 'some-app' },
        },
        BEARER,
      ),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses when userinfo sub does not match token sub', async () => {
    fetchMock.mockResolvedValue(makeUserinfoResponse('fetched@example.com', true, 'different-sub'));

    // A verified token with no local user and no access gets 403
    await expect(
      service.validateJwtPayload(
        {
          iss: REALM_ISSUER,
          sub: KC_SUB,
          email_verified: true,
        },
        BEARER,
      ),
    ).rejects.toMatchObject({
      status: 403,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns 403 (NoWorkspaceAccessException) for a verified token with no local user and no access', async () => {
    // Use an email NOT on the access list
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue(makeUserinfoResponse('nobody@example.com', true));

    await expect(
      service.validateJwtPayload(
        {
          iss: REALM_ISSUER,
          sub: KC_SUB,
          email_verified: true,
        },
        BEARER,
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: NO_WORKSPACE_ACCESS_RESPONSE,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns 401 for an unverifiable token (no bearer)', async () => {
    // Use an email NOT on the access list
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();

    await expect(
      service.validateJwtPayload({
        iss: REALM_ISSUER,
        sub: KC_SUB,
        email: 'nobody@example.com',
        email_verified: true,
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('caches userinfo per bearer digest: one fetch per bearer', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = `cached@example.com:OWNER`;
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue(makeUserinfoResponse('cached@example.com', true));

    await service.validateJwtPayload(
      { iss: REALM_ISSUER, sub: KC_SUB, email_verified: true },
      BEARER,
    );

    // Second call with the same bearer should hit the cache
    await service.validateJwtPayload(
      { iss: REALM_ISSUER, sub: KC_SUB, email_verified: true },
      BEARER,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not cache when ttl <= 0 (expired token)', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = `expired@example.com:OWNER`;
    __resetAccessListCacheForTests();
    const pastExp = Math.floor(Date.now() / 1000) - 100;
    fetchMock.mockResolvedValue(makeUserinfoResponse('expired@example.com', true));

    await service.validateJwtPayload(
      { iss: REALM_ISSUER, sub: KC_SUB, email_verified: true, exp: pastExp },
      BEARER,
    );

    // Second call should fetch again (no cache entry)
    await service.validateJwtPayload(
      { iss: REALM_ISSUER, sub: KC_SUB, email_verified: true, exp: pastExp },
      BEARER,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('handles userinfo fetch error gracefully (verified token with no email gets 403)', async () => {
    // Use an email NOT on the access list
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    fetchMock.mockRejectedValue(new Error('network error'));

    // No email from token, no email from userinfo (fetch failed) → verified token with no access → 403
    await expect(
      service.validateJwtPayload(
        {
          iss: REALM_ISSUER,
          sub: KC_SUB,
          email_verified: true,
        },
        BEARER,
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: NO_WORKSPACE_ACCESS_RESPONSE,
    });
  });

  it('handles userinfo non-2xx response gracefully (verified token with no email gets 403)', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });

    await expect(
      service.validateJwtPayload(
        {
          iss: REALM_ISSUER,
          sub: KC_SUB,
          email_verified: true,
        },
        BEARER,
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: NO_WORKSPACE_ACCESS_RESPONSE,
    });
  });

  it('ANDs userinfo email_verified with the machine guard for the invitation path', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = `invited@example.com:OWNER`;
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue(makeUserinfoResponse('invited@example.com', true));

    // Mock an invitation to exist
    prisma.invitation.findFirst.mockResolvedValue({ id: 'inv-1' });

    const user = await service.validateJwtPayload(
      {
        iss: REALM_ISSUER,
        sub: KC_SUB,
        email_verified: false,
      },
      BEARER,
    );

    // Should have been created via the invitation path
    expect(user.id).toBe('new-user-id');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses JIT when email_verified is false from a non-human token on the legacy path', async () => {
    // A Brigade federation token with an email-shaped sub on the access list
    // must not JIT a user without email_verified from a human session
    process.env.BRIGADE_TRUSTED_ISSUERS = 'https://brigade.unicorncommander.ai';
    process.env.EMAIL_OPS_ACCESS_LIST = 'fed@example.com:OWNER';
    __resetAccessListCacheForTests();

    try {
      await expect(
        service.validateJwtPayload({
          iss: 'https://brigade.unicorncommander.ai',
          sub: 'fed@example.com',
          // no email_verified, no act, no client_id
        }),
      ).rejects.toBeInstanceOf(UnauthorizedException);

      // No user should have been created
      expect(prisma.user.create).not.toHaveBeenCalled();
    } finally {
      delete process.env.BRIGADE_TRUSTED_ISSUERS;
      delete process.env.EMAIL_OPS_ACCESS_LIST;
      __resetAccessListCacheForTests();
    }
  });
});
