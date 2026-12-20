import { UnauthorizedException, ServiceUnavailableException } from '@nestjs/common';
import { Membership } from '@prisma/client';
import { attachMembershipSql } from '../../test/fake-membership-sql';
import { AuthService, __resetUserinfoCacheForTests } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  NoWorkspaceAccessException,
  NO_WORKSPACE_ACCESS_RESPONSE,
} from './no-workspace-access.exception';
import { clearOrgEntitlementCacheForTests } from './org-entitlements.client';
import { __resetAccessListCacheForTests } from './access-list';

/**
 * Tests for the "connector first touch" feature: a verified Keycloak realm
 * human-session token without an email claim triggers a userinfo fetch (only
 * when the sub is not already linked) to obtain the verified email, and the
 * legacy JIT path requires email_verified from a human session token.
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
  let memberships: Array<
    Pick<Membership, 'userKey' | 'workspaceId' | 'status' | 'role' | 'revokedAt' | 'isDefault'>
  >;
  let users: Array<{ id: string; keycloakId: string | null }>;
  let prisma: {
    user: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    invitation: { findFirst: jest.Mock; findMany: jest.Mock };
    systemClient: { invitation: { findFirst: jest.Mock; findMany: jest.Mock } };
    membership: { findMany: jest.Mock; updateMany: jest.Mock };
  };

  beforeEach(() => {
    originalFetch = global.fetch;
    fetchMock = jest.fn().mockImplementation(async (url: string) => {
      throw new Error(`unexpected fetch call in test: ${url}`);
    });
    global.fetch = fetchMock as any;
    createdUser = null;
    memberships = [];
    users = [];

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
        // EOREM-3: when an invitation exists, the gate reads every pending one
        // (with its creation moment) and the subject's membership rows.
        findMany: jest
          .fn()
          .mockResolvedValue([{ workspaceId: 'ws-invited', createdAt: new Date('2026-11-01') }]),
      },
      membership: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const moved = memberships.filter((row) => where.userKey.in.includes(row.userKey));
          const destinations = memberships.map((row) => ({
            ...row,
            userKey: moved.includes(row) ? data.userKey : row.userKey,
          }));
          const unique = new Set(destinations.map((row) => `${row.userKey}:${row.workspaceId}`));
          if (unique.size !== destinations.length) throw new Error('Membership key collision');
          moved.forEach((row) => {
            row.userKey = data.userKey;
          });
          return { count: moved.length };
        }),
      },
      systemClient: {
        invitation: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest
            .fn()
            .mockResolvedValue([{ workspaceId: 'ws-invited', createdAt: new Date('2026-11-01') }]),
        },
      },
    };
    // The identity link runs in a transaction that locks the User row and
    // reads the person's membership rows. Raw removal propagation and the
    // Prisma re-key write share the same tables, including revoked rows.
    attachMembershipSql(prisma, () => ({ membership: memberships, user: users }));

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
    delete process.env.BRIGADE_TRUSTED_ISSUERS;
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

  it('does not fetch userinfo when the sub is already linked to a local user', async () => {
    const linkedUser = {
      id: 'linked-user-id',
      email: 'linked@example.com',
      username: 'linked',
      keycloakId: KC_SUB,
      isActive: true,
    };
    prisma.user.findUnique.mockImplementation(async ({ where }: any) =>
      where.keycloakId === KC_SUB ? linkedUser : null,
    );
    // The final update write (lastLoginAt / avatar sync) returns the linked
    // row — the mock's spread of `createdUser` (null here) would otherwise
    // clobber the row's fields.
    prisma.user.update.mockImplementation(async ({ where, data }: any) => ({
      ...linkedUser,
      ...data,
    }));

    const user = await service.validateJwtPayload(
      { iss: REALM_ISSUER, sub: KC_SUB, email_verified: true },
      BEARER,
    );

    // The linked user is resolved by keycloakId and returned — no fetch, no
    // create, no link.
    expect(user.id).toBe('linked-user-id');
    expect(user.email).toBe('linked@example.com');
    expect(user.isActive).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(prisma.user.create).not.toHaveBeenCalled();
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
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('refuses when userinfo sub does not match token sub (403, not 401)', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue(makeUserinfoResponse('fetched@example.com', true, 'different-sub'));

    // A verified token whose userinfo names a DIFFERENT identity is a permanent
    // refusal for this bearer: 403 no_workspace_access, never the 401 that
    // makes a connector re-run sign-in.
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

  it('returns 403 (NoWorkspaceAccessException) for an unlisted email without a bearer', async () => {
    // Use an email NOT on the access list
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();

    // The email-claim 403-vs-401 split is byte-for-byte main behavior:
    // any non-empty email that is not listed -> 403 (regardless of bearer),
    // because the email claim itself is the "verified identity" signal.
    await expect(
      service.validateJwtPayload({
        iss: REALM_ISSUER,
        sub: KC_SUB,
        email: 'nobody@example.com',
        email_verified: true,
      }),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the email-claim 403 behavior byte-for-byte: unverified email not listed -> 403 with bearer', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();

    await expect(
      service.validateJwtPayload(
        {
          iss: REALM_ISSUER,
          sub: KC_SUB,
          email: TEST_EMAIL,
          email_verified: false,
        },
        BEARER,
      ),
    ).rejects.toMatchObject({
      status: 403,
      response: NO_WORKSPACE_ACCESS_RESPONSE,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the email-claim 403 behavior byte-for-byte: no bearer -> 403 (same as with bearer)', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();

    // The email-claim path is byte-for-byte main behavior: non-empty email
    // not listed -> 403 regardless of whether a bearer is forwarded.
    await expect(
      service.validateJwtPayload({
        iss: REALM_ISSUER,
        sub: KC_SUB,
        email: TEST_EMAIL,
        email_verified: false,
      }),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Brigade token with email, not listed: 403 byte-for-byte (with or without bearer)', async () => {
    process.env.BRIGADE_TRUSTED_ISSUERS = 'https://brigade.unicorncommander.ai';
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    const brigadePayload = {
      iss: 'https://brigade.unicorncommander.ai',
      workspace_id: 'ws-brigade',
      sub: 'brigade-sub-1',
      email: TEST_EMAIL,
      email_verified: false,
    };

    await expect(service.validateJwtPayload(brigadePayload, BEARER)).rejects.toMatchObject({
      status: 403,
      response: NO_WORKSPACE_ACCESS_RESPONSE,
    });

    await expect(service.validateJwtPayload(brigadePayload)).rejects.toMatchObject({
      status: 403,
      response: NO_WORKSPACE_ACCESS_RESPONSE,
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('caches userinfo per bearer digest: one fetch per bearer', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = `cached@example.com:OWNER`;
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue(makeUserinfoResponse('cached@example.com', true));

    // First call: the sub is unlinked, so the endpoint is fetched and the
    // user is JIT-created.
    await service.validateJwtPayload(
      { iss: REALM_ISSUER, sub: KC_SUB, email_verified: true },
      BEARER,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(prisma.user.create).toHaveBeenCalledTimes(1);

    // Second call with the same bearer: the sub is now linked, so the
    // endpoint must NOT be fetched again (F4).
    prisma.user.findUnique.mockImplementation(async ({ where }: any) =>
      where.keycloakId === KC_SUB ? { ...createdUser! } : null,
    );
    await service.validateJwtPayload(
      { iss: REALM_ISSUER, sub: KC_SUB, email_verified: true },
      BEARER,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(prisma.user.create).toHaveBeenCalledTimes(1);
  });

  it('does not fetch userinfo for a PAT-prefixed bearer', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = `pat@example.com:OWNER`;
    __resetAccessListCacheForTests();

    // A PAT bearer is never forwarded to the service for the userinfo fetch
    // (the strategy's forwardableBearer excludes PAT_PREFIX). The no-email
    // token is denied by the legacy path with the main 401 (the PAT bearer
    // is not a "verified human session" for the 403 split).
    await expect(
      service.validateJwtPayload(
        { iss: REALM_ISSUER, sub: KC_SUB, email_verified: true },
        'eo_pat_should_not_fetch',
      ),
    ).rejects.toMatchObject({ status: 401 });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('does not cache a raised userinfo failure: the blip is retried, not sticky', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    fetchMock.mockRejectedValue(new Error('network error'));

    // A transient network failure is answered retryable (503) — NOT the
    // "no account" 403 — and the failure is NOT cached, so the next
    // request re-tries the endpoint instead of inheriting the blip.
    await expect(
      service.validateJwtPayload({ iss: REALM_ISSUER, sub: KC_SUB, email_verified: true }, BEARER),
    ).rejects.toMatchObject({ status: 503 });
    await expect(
      service.validateJwtPayload({ iss: REALM_ISSUER, sub: KC_SUB, email_verified: true }, BEARER),
    ).rejects.toMatchObject({ status: 503 });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('caches a definitive endpoint 403 refusal: one fetch per bearer', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });

    // An endpoint 401/403 is a DEFINITIVE refusal of this bearer (cached,
    // answered 403): unlike a blip, the second call must not fetch again.
    await expect(
      service.validateJwtPayload({ iss: REALM_ISSUER, sub: KC_SUB, email_verified: true }, BEARER),
    ).rejects.toMatchObject({
      status: 403,
      response: NO_WORKSPACE_ACCESS_RESPONSE,
    });
    await expect(
      service.validateJwtPayload({ iss: REALM_ISSUER, sub: KC_SUB, email_verified: true }, BEARER),
    ).rejects.toMatchObject({
      status: 403,
      response: NO_WORKSPACE_ACCESS_RESPONSE,
    });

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

  it('caps the cache at 5,000 entries (oldest digest evicted)', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = `cap-list@example.com:OWNER`;
    __resetAccessListCacheForTests();
    // Each request carries the token sub IN the bearer, so the userinfo mock
    // can echo the correct sub back for each digest.
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      expect(url).toBe(`${REALM_ISSUER}/protocol/openid-connect/userinfo`);
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      const sub = auth.replace('Bearer ', '').replace(/-bearer$/, '');
      return makeUserinfoResponse('cap-list@example.com', true, sub);
    });

    for (let i = 0; i < 5000; i += 1) {
      const sub = `kc-cap-${i}`;
      await service.validateJwtPayload(
        { iss: REALM_ISSUER, sub, email_verified: true },
        `${sub}-bearer`,
      );
    }
    // The 5,001st bearer must still work: the oldest entry was evicted.
    await service.validateJwtPayload(
      { iss: REALM_ISSUER, sub: 'kc-cap-5000', email_verified: true },
      'kc-cap-5000-bearer',
    );

    expect(fetchMock).toHaveBeenCalledTimes(5001);
  });

  it('rejects redirects on the userinfo call (redirect: error, answered 503)', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    // With redirect: 'error', a redirect REJECTS the fetch (the real
    // fetch never resolves it): a raised failure, answered retryable.
    fetchMock.mockRejectedValue(new Error('redirect not allowed'));

    await expect(
      service.validateJwtPayload({ iss: REALM_ISSUER, sub: KC_SUB, email_verified: true }, BEARER),
    ).rejects.toMatchObject({ status: 503 });

    expect(fetchMock).toHaveBeenCalledWith(
      `${REALM_ISSUER}/protocol/openid-connect/userinfo`,
      expect.objectContaining({ redirect: 'error' }),
    );
  });

  it('aborts the userinfo call after the 3s timeout (raised failure)', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
      __resetAccessListCacheForTests();
      // The mock fetch never resolves; it only rejects when the AbortSignal
      // fires (the service's 3s deadline) — exactly like a hung endpoint.
      fetchMock.mockImplementation(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            (init?.signal as AbortSignal | undefined)?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          }),
      );

      const pending = service.validateJwtPayload(
        { iss: REALM_ISSUER, sub: KC_SUB, email_verified: true },
        BEARER,
      );
      const assertion = expect(pending).rejects.toMatchObject({ status: 503 });
      // Advance past the 3s deadline; the abort timer fires and the service
      // answers the raised failure retryable (503) without caching it.
      await jest.advanceTimersByTimeAsync(3_100);
      await assertion;

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        `${REALM_ISSUER}/protocol/openid-connect/userinfo`,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('answers a transient userinfo network failure retryable (503), not a no-account 403', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    fetchMock.mockRejectedValue(new Error('network error'));

    // A blip during a first touch must NOT tell the connector "signed in
    // but no access" (the sticky 403) — it is a retryable 503.
    await expect(
      service.validateJwtPayload(
        {
          iss: REALM_ISSUER,
          sub: KC_SUB,
          email_verified: true,
        },
        BEARER,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('answers a userinfo 5xx response retryable (503), not a no-account 403', async () => {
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
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('answers malformed userinfo JSON retryable (503), not a no-account 403', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json');
      },
    });

    await expect(
      service.validateJwtPayload({ iss: REALM_ISSUER, sub: KC_SUB, email_verified: true }, BEARER),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('does not link an unlinked local row when the userinfo email is unverified', async () => {
    // The access list allows the fetched email, but the userinfo reports the
    // email as UNVERIFIED: the email must not be used to link or JIT a row.
    process.env.EMAIL_OPS_ACCESS_LIST = `unverified@example.com:OWNER`;
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue(makeUserinfoResponse('unverified@example.com', false));

    // An unlinked local row with that email must NOT be linked to this sub.
    const unlinkedRow = {
      id: 'local-row-id',
      email: 'unverified@example.com',
      username: 'unverified',
      keycloakId: null,
      isActive: true,
    };
    prisma.user.findUnique.mockImplementation(async ({ where }: any) => {
      if (where.keycloakId !== undefined) return null;
      if (where.email === 'unverified@example.com') return unlinkedRow;
      return null;
    });

    // A definitive no-verified-email verdict on an unlinked sub is a 403
    // "no account" answer (never the 401 invalid_token sign-in loop).
    await expect(
      service.validateJwtPayload({ iss: REALM_ISSUER, sub: KC_SUB, email_verified: true }, BEARER),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);

    // The row must NOT have been linked (no keycloakId write on it) and no
    // user row must have been created.
    const linkCall = prisma.user.update.mock.calls.find(
      (call: any[]) => call[0]?.where?.id === 'local-row-id' && call[0]?.data?.keycloakId,
    );
    expect(linkCall).toBeUndefined();
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('links an unlinked local row when the userinfo email is verified', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = `verified@example.com:OWNER`;
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue(makeUserinfoResponse('verified@example.com', true));
    const unlinkedRow = {
      id: 'local-row-id',
      email: 'verified@example.com',
      username: 'verified',
      keycloakId: null,
      isActive: true,
    };
    users.push(unlinkedRow);
    memberships.push(
      {
        userKey: unlinkedRow.id,
        workspaceId: 'ws-active',
        status: 'ACTIVE',
        role: 'ADMIN',
        revokedAt: null,
        isDefault: true,
      },
      {
        userKey: unlinkedRow.id,
        workspaceId: 'ws-removed',
        status: 'REVOKED',
        role: 'VIEWER',
        revokedAt: new Date('2026-11-01T00:00:00Z'),
        isDefault: false,
      },
      {
        userKey: 'another-person',
        workspaceId: 'ws-active',
        status: 'ACTIVE',
        role: 'OWNER',
        revokedAt: null,
        isDefault: false,
      },
    );
    const before = memberships.map((row) => ({ ...row }));
    prisma.user.findUnique.mockImplementation(async ({ where }: any) => {
      if (where.keycloakId !== undefined) return null;
      if (where.email === 'verified@example.com') return unlinkedRow;
      return null;
    });
    // Model the persisted identity so the later last-login write sees the link.
    prisma.user.update.mockImplementation(async ({ where, data }: any) => {
      expect(where.id).toBe(unlinkedRow.id);
      Object.assign(unlinkedRow, data);
      return { ...unlinkedRow };
    });

    const user = await service.validateJwtPayload(
      { iss: REALM_ISSUER, sub: KC_SUB, email_verified: true },
      BEARER,
    );

    expect(user.id).toBe('local-row-id');
    expect(user.email).toBe('verified@example.com');
    expect(user.isActive).toBe(true);
    expect(user.keycloakId).toBe(KC_SUB);
    expect(prisma.membership.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.membership.updateMany).toHaveBeenCalledWith({
      where: { userKey: { in: [unlinkedRow.id] } },
      data: { userKey: KC_SUB },
    });
    expect(memberships).toEqual(
      before.map((row) => ({
        ...row,
        userKey: row.userKey === unlinkedRow.id ? KC_SUB : row.userKey,
      })),
    );
    expect(memberships.some((row) => row.userKey === unlinkedRow.id)).toBe(false);
    // The row was linked: a keycloakId write on exactly that row.
    const linkCall = prisma.user.update.mock.calls.find(
      (call: any[]) => call[0]?.where?.id === 'local-row-id' && call[0]?.data?.keycloakId,
    );
    expect(linkCall).toBeDefined();
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('ANDs userinfo email_verified for the invitation path: verified -> JIT, unverified -> refused', async () => {
    // The email is NOT on the access list, but a live invitation exists.
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();

    // Verified userinfo: the invitation gate (email_verified === true) admits
    // the JIT.
    prisma.systemClient.invitation.findFirst.mockResolvedValue({ id: 'inv-1' });
    fetchMock.mockResolvedValue(makeUserinfoResponse('invited@example.com', true));
    const user = await service.validateJwtPayload(
      { iss: REALM_ISSUER, sub: KC_SUB, email_verified: false },
      BEARER,
    );
    expect(user.id).toBe('new-user-id');
    expect(prisma.user.create).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Same setup, but the userinfo says the email is NOT verified: the
    // invitation gate (email_verified === true) must refuse the JIT. A new
    // sub + new bearer so the (negative) verdict is not served from cache.
    __resetUserinfoCacheForTests();
    prisma.systemClient.invitation.findFirst.mockResolvedValue({ id: 'inv-1' });
    fetchMock.mockResolvedValue(
      makeUserinfoResponse('invited@example.com', false, 'kc-connector-2'),
    );
    // A definitive no-verified-email verdict on an unlinked sub is a 403
    // "no access" answer (never the 401 invalid_token sign-in loop).
    await expect(
      service.validateJwtPayload(
        { iss: REALM_ISSUER, sub: 'kc-connector-2', email_verified: false },
        'fixture-bearer-token-2',
      ),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);
    expect(prisma.user.create).toHaveBeenCalledTimes(1);
  });

  it('an invitation issued before the subject was removed admits no identity (EOREM-3)', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    const issued = new Date('2026-11-01T00:00:00Z');
    const token = () => ({ iss: REALM_ISSUER, sub: KC_SUB, email_verified: false });
    prisma.systemClient.invitation.findFirst.mockResolvedValue({ id: 'inv-1' });
    prisma.systemClient.invitation.findMany.mockResolvedValue([
      { workspaceId: 'ws-invited', createdAt: issued },
    ]);
    fetchMock.mockResolvedValue(makeUserinfoResponse('invited@example.com', true));

    // Removed AFTER the invitation, at the same instant, or at an unknown
    // moment: the invitation is dead, no user row is created.
    for (const revokedAt of [new Date(issued.getTime() + 1), issued, null]) {
      prisma.membership.findMany.mockResolvedValue([
        { workspaceId: 'ws-invited', status: 'REVOKED', revokedAt },
      ]);
      await expect(service.validateJwtPayload(token(), BEARER)).rejects.toBeInstanceOf(
        NoWorkspaceAccessException,
      );
    }
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.membership.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { userKey: KC_SUB, workspaceId: { in: ['ws-invited'] } } }),
    );

    // A second, live invitation into another workspace still admits.
    prisma.systemClient.invitation.findMany.mockResolvedValue([
      { workspaceId: 'ws-invited', createdAt: issued },
      { workspaceId: 'ws-other', createdAt: issued },
    ]);
    await expect(service.validateJwtPayload(token(), BEARER)).resolves.toMatchObject({
      id: 'new-user-id',
    });

    // Removed BEFORE the invitation was issued: it is the way back.
    prisma.user.create.mockClear();
    prisma.systemClient.invitation.findMany.mockResolvedValue([
      { workspaceId: 'ws-invited', createdAt: issued },
    ]);
    prisma.membership.findMany.mockResolvedValue([
      { workspaceId: 'ws-invited', status: 'REVOKED', revokedAt: new Date(issued.getTime() - 1) },
    ]);
    await expect(service.validateJwtPayload(token(), BEARER)).resolves.toMatchObject({
      id: 'new-user-id',
    });
    expect(prisma.user.create).toHaveBeenCalledTimes(1);
  });

  it('answers a definitive no-email userinfo verdict with 403, not the 401 sign-in loop (N2)', async () => {
    // The endpoint succeeds with a MATCHING sub but carries no email at all:
    // the verified token still has "no verified email" and no local user.
    // That is a permanent 403 no-account answer — never 401 invalid_token,
    // which would make a web connector re-run sign-in in a loop.
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ sub: KC_SUB, email_verified: false }),
    });

    await expect(
      service.validateJwtPayload({ iss: REALM_ISSUER, sub: KC_SUB, email_verified: true }, BEARER),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);

    // The definitive "no email" verdict is cached: the second call does not
    // fetch again and still gets the 403 (not a 503 blip answer).
    await expect(
      service.validateJwtPayload({ iss: REALM_ISSUER, sub: KC_SUB, email_verified: true }, BEARER),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('still gets 401 (no account) for a no-email token with NO bearer (unverifiable)', async () => {
    // Without a forwarded bearer the token cannot be checked against the
    // endpoint: it keeps the legacy 401 refusal, byte-for-byte main behavior.
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();

    await expect(
      service.validateJwtPayload({ iss: REALM_ISSUER, sub: KC_SUB, email_verified: true }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('refuses JIT when email_verified is false from a non-human token on the legacy path', async () => {
    // A Brigade federation token with an email-shaped sub on the access list
    // must not JIT a user without email_verified from a human session.
    // EO-BRIGADE-NOCLAIM-2: a Brigade human token now resolves READ-ONLY, so
    // an unmatched sub is refused 403 no_workspace_access (was the 401 JIT
    // refusal); nothing is created either way.
    process.env.BRIGADE_TRUSTED_ISSUERS = 'https://brigade.unicorncommander.ai';
    process.env.EMAIL_OPS_ACCESS_LIST = 'fed@example.com:OWNER';
    __resetAccessListCacheForTests();

    await expect(
      service.validateJwtPayload({
        iss: 'https://brigade.unicorncommander.ai',
        workspace_id: 'ws-brigade',
        sub: 'fed@example.com',
        // no email_verified, no act, no client_id
      }),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);

    // No user should have been created
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses JIT for a realm service token (client_id) with an email-shaped sub on the list', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'svc@example.com:OWNER';
    __resetAccessListCacheForTests();

    await expect(
      service.validateJwtPayload(
        {
          iss: REALM_ISSUER,
          sub: 'svc@example.com',
          client_id: 'email-ops-service',
        },
        BEARER,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses JIT for an actor token (act) with an email-shaped sub on the list', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'actor@example.com:OWNER';
    __resetAccessListCacheForTests();

    await expect(
      service.validateJwtPayload(
        {
          iss: REALM_ISSUER,
          sub: 'actor@example.com',
          act: { client_id: 'customer-ops', sub: 'person-1' },
        },
        BEARER,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
