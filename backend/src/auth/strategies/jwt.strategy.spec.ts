import { JwtStrategy } from './jwt.strategy';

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

