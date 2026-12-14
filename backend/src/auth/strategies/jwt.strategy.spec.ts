import { UnauthorizedException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { JsonWebTokenError } from 'jsonwebtoken';
import { JwtStrategy } from './jwt.strategy';
import { AuthService, __resetUserinfoCacheForTests } from '../auth.service';
import { PrismaService } from '../../prisma/prisma.service';
import { NoWorkspaceAccessException } from '../no-workspace-access.exception';
import { clearOrgEntitlementCacheForTests } from '../org-entitlements.client';
import { __resetAccessListCacheForTests } from '../access-list';

/**
 * The audience-binding fence (SUITE-IDENTITY §1/§9.4): Email-Ops only accepts a
 * Brigade federation token minted FOR email-ops. A token with aud for another
 * app is rejected even when its signature + issuer verify. Plus the tolerant
 * entitlement reader (the dual-SKU gate's input).
 */
describe('JwtStrategy.audienceMatches', () => {
  it('matches a string aud equal to expected', () => {
    expect(JwtStrategy.audienceMatches('email-ops', 'email-ops')).toBe(true);
  });
  it('matches when expected is in an aud array', () => {
    expect(JwtStrategy.audienceMatches(['x', 'email-ops'], 'email-ops')).toBe(true);
  });
  it('REJECTS a token minted for another app (aud=accounting-ops)', () => {
    expect(JwtStrategy.audienceMatches('accounting-ops', 'email-ops')).toBe(false);
    expect(JwtStrategy.audienceMatches('customer-ops', 'email-ops')).toBe(false);
  });
  it('rejects a missing/empty aud', () => {
    expect(JwtStrategy.audienceMatches(undefined, 'email-ops')).toBe(false);
    expect(JwtStrategy.audienceMatches([], 'email-ops')).toBe(false);
  });
});

describe('JwtStrategy.readEntitlements', () => {
  it('reads a flat entitlements array', () => {
    expect(JwtStrategy.readEntitlements({ entitlements: ['customer-ops', 'email-ops'] })).toEqual([
      'customer-ops',
      'email-ops',
    ]);
  });
  it('reads a space/comma-separated string', () => {
    expect(JwtStrategy.readEntitlements({ entitlements: 'customer-ops, email-ops' })).toEqual([
      'customer-ops',
      'email-ops',
    ]);
  });
  it('falls back to products, then subscription.products', () => {
    expect(JwtStrategy.readEntitlements({ products: ['email-ops'] })).toEqual(['email-ops']);
    expect(
      JwtStrategy.readEntitlements({ subscription: { products: ['customer-ops'] } }),
    ).toEqual(['customer-ops']);
  });
  it('reads {code, active} objects and drops inactive', () => {
    expect(
      JwtStrategy.readEntitlements({
        entitlements: [{ code: 'email-ops', active: true }, { code: 'x', active: false }],
      }),
    ).toEqual(['email-ops']);
  });
  it('returns [] for no claim', () => {
    expect(JwtStrategy.readEntitlements({})).toEqual([]);
  });
});

describe('JwtStrategy.validate ucUid resolution', () => {
  function makeStrategy(user: any) {
    const strategy = Object.create(JwtStrategy.prototype) as any;
    strategy.authService = {
      validateJwtPayload: jest.fn().mockResolvedValue(user),
    };
    strategy.brigadeTrustedIssuers = new Set<string>();
    strategy.brigadeExpectedAudience = 'email-ops';
    strategy.logger = { warn: jest.fn() };
    return strategy as JwtStrategy;
  }

  it('uses uc_uid from a new local session token', async () => {
    const user = { id: 'local-user-id', keycloakId: 'keycloak-user-id' };
    const strategy = makeStrategy(user);

    const validated = await strategy.validate({
      sub: user.id,
      uc_uid: user.keycloakId,
    });

    expect((validated as any).__ucUid).toBe(user.keycloakId);
  });

  it('resolves the stable subject for a pre-claim local session token', async () => {
    const user = { id: 'local-user-id', keycloakId: 'keycloak-user-id' };
    const strategy = makeStrategy(user);

    const validated = await strategy.validate({ sub: user.id });

    expect((validated as any).__ucUid).toBe(user.keycloakId);
  });

  it('falls back to the token subject when the user is not Keycloak-linked', async () => {
    const user = { id: 'local-user-id', keycloakId: null };
    const strategy = makeStrategy(user);

    const validated = await strategy.validate({ sub: user.id });

    expect((validated as any).__ucUid).toBe(user.id);
  });

  it('carries no client id for a person: a local session token or a verified human realm token', async () => {
    const strategy = makeStrategy({ id: 'local-user-id', keycloakId: 'kc-1' });
    const local = await strategy.validate({ sub: 'local-user-id' });
    expect((local as any).__clientId).toBeNull();
    const human = await strategy.validate({
      sub: 'kc-1',
      email: 'pat.example@example.com',
      email_verified: true,
      azp: 'email-ops-web',
    });
    expect((human as any).__clientId).toBeNull();
  });

  it('surfaces the verified org_id claim as __orgClaim (AUD-EO-5), null when absent', async () => {
    const strategy = makeStrategy({ id: 'federation:customer-ops', keycloakId: null });
    const withOrg = await strategy.validate({ act: { client_id: 'customer-ops' }, org_id: ' org-a ' });
    expect((withOrg as any).__orgClaim).toBe('org-a');
    const without = await strategy.validate({ act: { client_id: 'customer-ops' } });
    expect((without as any).__orgClaim).toBeNull();
  });

  it('surfaces the client id of a service-account (client credentials) token', async () => {
    const strategy = makeStrategy({ id: 'svc-user', keycloakId: 'svc-sub' });
    const byClaim = await strategy.validate({
      sub: 'svc-sub',
      client_id: 'legal-ops-service',
      preferred_username: 'service-account-legal-ops-service',
    });
    expect((byClaim as any).__clientId).toBe('legal-ops-service');
    const byActor = await strategy.validate({
      sub: 'svc-sub',
      act: { client_id: 'customer-ops' },
    });
    expect((byActor as any).__clientId).toBe('customer-ops');
    const byAzp = await strategy.validate({
      sub: 'svc-sub',
      azp: 'legal-ops-service',
      preferred_username: 'service-account-legal-ops-service',
    });
    expect((byAzp as any).__clientId).toBe('legal-ops-service');
  });

  it('gives a person token with no email claim no credential identity, even with azp', async () => {
    const strategy = makeStrategy({ id: 'person-user', keycloakId: 'kc-2' });
    const noEmail = await strategy.validate({
      sub: 'kc-2',
      azp: 'email-ops-web',
      preferred_username: 'pat.example',
    });
    expect((noEmail as any).__clientId).toBeNull();
    const bare = await strategy.validate({ sub: 'kc-2', azp: 'email-ops-web' });
    expect((bare as any).__clientId).toBeNull();
  });
});

describe('JwtStrategy.validate forwards the bearer for a no-email human realm session', () => {
  const REALM_ISSUER = 'https://auth.example.test/realms/uchub';
  const BEARER = 'fixture-bearer-token';
  const KC_SUB = 'kc-strategy-1';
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

  function makeStrategyForService() {
    const strategy = Object.create(JwtStrategy.prototype) as any;
    strategy.authService = service;
    strategy.brigadeTrustedIssuers = new Set<string>();
    strategy.brigadeExpectedAudience = 'email-ops';
    strategy.realmIssuer = REALM_ISSUER;
    strategy.keycloakEnforceAudience = false;
    strategy.keycloakExpectedAudiences = new Set(['email-ops']);
    strategy.logger = { warn: jest.fn(), log: jest.fn() };
    return strategy as JwtStrategy;
  }

  beforeEach(() => {
    originalFetch = global.fetch;
    fetchMock = jest.fn().mockImplementation(async (url: string) => {
      throw new Error(`unexpected fetch call in test: ${url}`);
    });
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

    __resetUserinfoCacheForTests();
    clearOrgEntitlementCacheForTests();
    __resetAccessListCacheForTests();
    process.env.EMAIL_OPS_ACCESS_LIST = `${TEST_EMAIL}:OWNER`;
    delete process.env.EMAIL_OPS_ENTITLEMENTS_ENABLED;
    delete process.env.UC_ENTITLEMENTS_URL;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    __resetUserinfoCacheForTests();
    clearOrgEntitlementCacheForTests();
    __resetAccessListCacheForTests();
    delete process.env.EMAIL_OPS_ACCESS_LIST;
    jest.restoreAllMocks();
  });

  it('forwards the bearer for a no-email human realm session so the userinfo fetch runs', async () => {
    // The strategy must forward the bearer for a human realm session token
    // WITHOUT an email claim — that is the connector first touch. The service
    // then fetches the userinfo endpoint and JITs the user with the fetched
    // email. Without the forward, the service would see no bearer and the
    // token would be denied (the F1 blocker).
    process.env.EMAIL_OPS_ACCESS_LIST = `fetched@example.com:OWNER`;
    __resetAccessListCacheForTests();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ sub: KC_SUB, email: 'fetched@example.com', email_verified: true }),
    });

    const strategy = makeStrategyForService();
    const user = await strategy.validate(
      { headers: { authorization: `Bearer ${BEARER}` } } as any,
      {
        iss: REALM_ISSUER,
        sub: KC_SUB,
        email_verified: true,
        // no email claim — the connector first touch
        exp: Math.floor(Date.now() / 1000) + 300,
      },
    );

    expect((user as any).id).toBe('new-user-id');
    expect((user as any).email).toBe('fetched@example.com');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `${REALM_ISSUER}/protocol/openid-connect/userinfo`,
      expect.objectContaining({
        method: 'GET',
        redirect: 'error',
        headers: expect.objectContaining({ Authorization: `Bearer ${BEARER}` }),
      }),
    );
  });

  it('forwards the bearer for an email-claim human realm session (existing behavior)', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ sub: KC_SUB, email: TEST_EMAIL, email_verified: true }),
    });

    const strategy = makeStrategyForService();
    const user = await strategy.validate(
      { headers: { authorization: `Bearer ${BEARER}` } } as any,
      {
        iss: REALM_ISSUER,
        sub: KC_SUB,
        email: TEST_EMAIL,
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 300,
      },
    );

    expect((user as any).id).toBe('new-user-id');
    expect((user as any).email).toBe(TEST_EMAIL);
    // The email claim is present, so the userinfo fetch is skipped.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does NOT forward the bearer for an act/client_id token', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ sub: KC_SUB, email: TEST_EMAIL, email_verified: true }),
    });

    const strategy = makeStrategyForService();
    await expect(
      strategy.validate(
        { headers: { authorization: `Bearer ${BEARER}` } } as any,
        {
          iss: REALM_ISSUER,
          sub: KC_SUB,
          act: { client_id: 'some-app' },
          exp: Math.floor(Date.now() / 1000) + 300,
        },
      ),
    ).rejects.toMatchObject({ status: 401 });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does NOT forward the bearer for a PAT-prefixed token', async () => {
    const strategy = makeStrategyForService();
    await expect(
      strategy.validate(
        { headers: { authorization: 'Bearer eo_pat_should_not_forward' } } as any,
        {
          iss: REALM_ISSUER,
          sub: KC_SUB,
          email_verified: true,
          exp: Math.floor(Date.now() / 1000) + 300,
        },
      ),
    ).rejects.toMatchObject({ status: 401 });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lets a retryable 503 through the strategy instead of collapsing it to 401', async () => {
    // The userinfo blip is answered with a 503 by the service. The strategy
    // must not collapse it into a 401 "Invalid token" (a web connector
    // sign-in loop): the 503 reaches the auth guard as-is, and the guard's
    // handleRequest throws it for Nest to answer as 503 (no 401 challenge).
    const strategy = makeStrategyForService();
    (strategy as any).authService = {
      validateJwtPayload: jest
        .fn()
        .mockRejectedValue(
          new ServiceUnavailableException(
            'Identity verification is temporarily unavailable. Retry shortly.',
          ),
        ),
    };

    let thrown: unknown;
    await strategy
      .validate(
        { headers: { authorization: `Bearer ${BEARER}` } } as any,
        {
          iss: REALM_ISSUER,
          sub: KC_SUB,
          email_verified: true,
          exp: Math.floor(Date.now() / 1000) + 300,
        },
      )
      .catch((error: unknown) => {
        thrown = error;
      });

    expect(thrown).toBeInstanceOf(ServiceUnavailableException);
    expect(thrown).not.toBeInstanceOf(UnauthorizedException);
    expect(thrown).not.toBeInstanceOf(NoWorkspaceAccessException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a verified no-email token whose userinfo blips gets a retryable 503 (not a cached 403)', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    fetchMock.mockRejectedValue(new Error('network error'));

    const strategy = makeStrategyForService();
    // A transient Keycloak failure during a first touch must be a retryable
    // 503 — not the 403 no-account answer (a sticky denial), and not the 401
    // invalid_token (a web connector sign-in loop). The strategy must let the
    // 503 propagate to the caller as-is.
    let thrown: unknown;
    await strategy
      .validate(
        { headers: { authorization: `Bearer ${BEARER}` } } as any,
        {
          iss: REALM_ISSUER,
          sub: KC_SUB,
          email_verified: true,
          exp: Math.floor(Date.now() / 1000) + 300,
        },
      )
      .catch((error: unknown) => {
        thrown = error;
      });

    expect(thrown).toBeDefined();
    expect((thrown as { status?: number }).status).toBe(503);
    expect(thrown).not.toBeInstanceOf(UnauthorizedException);
    expect(thrown).not.toBeInstanceOf(NoWorkspaceAccessException);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a verified no-email token with a definitive no-verified-email verdict gets 403 via the strategy', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'someone-else@example.com:OWNER';
    __resetAccessListCacheForTests();
    // The endpoint succeeds (matching sub) but has no verified email: the
    // definitive no-account answer is 403, and the strategy must NOT collapse
    // it into a 401 (it rethrows ForbiddenException as-is).
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ sub: KC_SUB, email_verified: false }),
    });

    const strategy = makeStrategyForService();
    await expect(
      strategy.validate(
        { headers: { authorization: `Bearer ${BEARER}` } } as any,
        {
          iss: REALM_ISSUER,
          sub: KC_SUB,
          email_verified: true,
          exp: Math.floor(Date.now() / 1000) + 300,
        },
      ),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});


/**
 * EO-ERRMASK-FIX-1a: a database/driver failure inside the user lookup is
 * neither "invalid token" nor "none found". Every real auth failure keeps its
 * exact 401; an outage answers a retryable 503 (fail closed: still no user,
 * but clients retry instead of re-signing-in and monitoring sees 5xx).
 */
describe('JwtStrategy.validate database failures (EO-ERRMASK-FIX-1a)', () => {
  function makeStrategy(lookup: jest.Mock) {
    const strategy = Object.create(JwtStrategy.prototype) as any;
    strategy.authService = { validateJwtPayload: lookup };
    strategy.brigadeTrustedIssuers = new Set<string>();
    strategy.brigadeExpectedAudience = 'email-ops';
    strategy.logger = { warn: jest.fn(), log: jest.fn() };
    return strategy as JwtStrategy;
  }

  it('a Prisma connection error in the user lookup answers 503, not 401 "Invalid token"', async () => {
    const lookup = jest.fn().mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Can't reach database server at `db:5432`", {
        code: 'P1001',
        clientVersion: '5.22.0',
      }),
    );
    const strategy = makeStrategy(lookup);
    let thrown: unknown;
    await strategy.validate({ sub: 'u-1' }).catch((error: unknown) => {
      thrown = error;
    });
    expect(thrown).toBeInstanceOf(ServiceUnavailableException);
    expect(thrown).not.toBeInstanceOf(UnauthorizedException);
  });

  it('client init / unknown-request / rust-panic errors answer 503', async () => {
    const errors = [
      new Prisma.PrismaClientInitializationError('Failed to connect to the database', '5.22.0'),
      new Prisma.PrismaClientUnknownRequestError('unknown engine failure', {
        clientVersion: '5.22.0',
      }),
      new Prisma.PrismaClientRustPanicError('panic in query engine', '5.22.0'),
    ];
    for (const error of errors) {
      const strategy = makeStrategy(jest.fn().mockRejectedValue(error));
      let thrown: unknown;
      await strategy.validate({ sub: 'u-1' }).catch((e: unknown) => {
        thrown = e;
      });
      expect(thrown).toBeInstanceOf(ServiceUnavailableException);
      expect(thrown).not.toBeInstanceOf(UnauthorizedException);
    }
  });

  it('a pg/driver connection error answers 503 (undici cause chain too)', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), {
      code: 'ECONNREFUSED',
    });
    const wrapped = Object.assign(new TypeError('fetch failed'), { cause: refused });
    for (const error of [refused, wrapped]) {
      const strategy = makeStrategy(jest.fn().mockRejectedValue(error));
      let thrown: unknown;
      await strategy.validate({ sub: 'u-1' }).catch((e: unknown) => {
        thrown = e;
      });
      expect(thrown).toBeInstanceOf(ServiceUnavailableException);
    }
  });

  it('an unknown user (lookup resolves null) stays 401 exactly as today', async () => {
    const strategy = makeStrategy(jest.fn().mockResolvedValue(null));
    await expect(strategy.validate({ sub: 'ghost' })).rejects.toMatchObject({
      status: 401,
      message: 'Invalid token',
    });
  });

  it('a bad signature stays 401 "Invalid token" exactly as today', async () => {
    const strategy = makeStrategy(jest.fn().mockRejectedValue(new JsonWebTokenError('invalid signature')));
    await expect(strategy.validate({ sub: 'u-1' })).rejects.toMatchObject({
      status: 401,
      message: 'Invalid token',
    });
  });
});
