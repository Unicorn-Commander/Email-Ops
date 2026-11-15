import {
  ExecutionContext,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import * as jwt from 'jsonwebtoken';
import {
  OpsCenterServiceJwtGuard,
  ProvisioningEnabledGuard,
  ProvisioningJtiStore,
} from './workspace-provisioning.auth';

// Fixture only: 40 bytes, never a real credential.
const SECRET = 'fixture-provisioning-secret-0123456789ab';

function context(authorization?: string): ExecutionContext {
  const request: any = { headers: authorization ? { authorization } : {} };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function config(values: Record<string, string> = {}) {
  return new ConfigService({
    PROVISIONING_ENABLED: 'true',
    PROVISIONING_SERVICE_JWT_SECRET: SECRET,
    ...values,
  });
}

const now = () => Math.floor(Date.now() / 1000);

/** What Ops-Center sends: iss ops-center, aud email-ops, iat, exp = iat + 60, jti. */
function contractToken(overrides: Record<string, unknown> = {}, secret = SECRET, alg = 'HS256') {
  const iat = now();
  return jwt.sign(
    { iss: 'ops-center', aud: 'email-ops', iat, exp: iat + 60, jti: randomUUID(), ...overrides },
    secret,
    { algorithm: alg as jwt.Algorithm },
  );
}

function strip(claims: string[]) {
  const iat = now();
  const payload: Record<string, unknown> = {
    iss: 'ops-center',
    aud: 'email-ops',
    iat,
    exp: iat + 60,
    jti: randomUUID(),
  };
  for (const claim of claims) delete payload[claim];
  return jwt.sign(payload, SECRET, { algorithm: 'HS256', noTimestamp: true });
}

describe('ProvisioningEnabledGuard', () => {
  it('keeps the route invisible by default', () => {
    expect(() => new ProvisioningEnabledGuard(new ConfigService()).canActivate()).toThrow(
      NotFoundException,
    );
  });

  it('answers 404 when the flag is on but the secret is missing', () => {
    expect(() =>
      new ProvisioningEnabledGuard(
        new ConfigService({ PROVISIONING_ENABLED: 'true' }),
      ).canActivate(),
    ).toThrow(NotFoundException);
  });

  it('answers 404 when the secret is shorter than 32 bytes', () => {
    const guard = new ProvisioningEnabledGuard(
      config({ PROVISIONING_SERVICE_JWT_SECRET: 'x'.repeat(31) }),
    );
    expect(() => guard.canActivate()).toThrow(NotFoundException);
  });

  it('opens with the flag on and a 32-byte secret', () => {
    const guard = new ProvisioningEnabledGuard(
      config({ PROVISIONING_SERVICE_JWT_SECRET: 'x'.repeat(32) }),
    );
    expect(guard.canActivate()).toBe(true);
  });
});

describe('OpsCenterServiceJwtGuard', () => {
  it('accepts the token the control plane sends', () => {
    const ctx = context(`Bearer ${contractToken()}`);
    expect(new OpsCenterServiceJwtGuard(config()).canActivate(ctx)).toBe(true);
    expect((ctx.switchToHttp().getRequest() as any).provisioningPrincipal.iss).toBe('ops-center');
  });

  it('honours a configured audience and issuer value', () => {
    const guard = new OpsCenterServiceJwtGuard(
      config({
        PROVISIONING_SERVICE_JWT_AUDIENCE: 'email-ops-provisioning',
        PROVISIONING_SERVICE_JWT_ISSUER: 'ops-center-staging',
      }),
    );
    const good = contractToken({ aud: 'email-ops-provisioning', iss: 'ops-center-staging' });
    expect(guard.canActivate(context(`Bearer ${good}`))).toBe(true);
    const defaultIssuer = contractToken({ aud: 'email-ops-provisioning' });
    expect(() => guard.canActivate(context(`Bearer ${defaultIssuer}`))).toThrow(
      UnauthorizedException,
    );
  });

  it('answers 404 when the secret is too short, even with a valid-looking token', () => {
    const short = 'y'.repeat(16);
    const guard = new OpsCenterServiceJwtGuard(config({ PROVISIONING_SERVICE_JWT_SECRET: short }));
    expect(() => guard.canActivate(context(`Bearer ${contractToken({}, short)}`))).toThrow(
      NotFoundException,
    );
  });

  it.each<[string, () => string]>([
    ['no bearer', () => ''],
    ['wrong audience', () => contractToken({ aud: 'accounting-ops' })],
    ['wrong issuer', () => contractToken({ iss: 'someone-else' })],
    ['expired', () => contractToken({ iat: now() - 120, exp: now() - 60 })],
    ['iat more than 5 s ahead', () => contractToken({ iat: now() + 10, exp: now() + 30 })],
    ['lifetime over 60 s', () => contractToken({ iat: now(), exp: now() + 61 })],
    ['no iat', () => strip(['iat'])],
    ['no exp', () => strip(['exp'])],
    ['no jti', () => strip(['jti'])],
    ['no iss', () => strip(['iss'])],
    ['empty jti', () => contractToken({ jti: '' })],
    ['wrong secret', () => contractToken({}, 'z'.repeat(40))],
    ['HS512', () => contractToken({}, SECRET, 'HS512')],
    [
      'alg none',
      () => jwt.sign({ iss: 'ops-center', aud: 'email-ops', jti: 'j' }, '', { algorithm: 'none' }),
    ],
  ])('refuses a token with %s (401)', (_label, make) => {
    const token = make();
    const header = token ? `Bearer ${token}` : undefined;
    expect(() => new OpsCenterServiceJwtGuard(config()).canActivate(context(header))).toThrow(
      UnauthorizedException,
    );
  });

  it('accepts an iat up to 5 s ahead (clock skew)', () => {
    const iat = now() + 4;
    const token = contractToken({ iat, exp: iat + 60 });
    expect(new OpsCenterServiceJwtGuard(config()).canActivate(context(`Bearer ${token}`))).toBe(
      true,
    );
  });

  it('accepts a jti once and refuses the replay', () => {
    const guard = new OpsCenterServiceJwtGuard(config(), new ProvisioningJtiStore());
    const token = contractToken();
    expect(guard.canActivate(context(`Bearer ${token}`))).toBe(true);
    expect(() => guard.canActivate(context(`Bearer ${token}`))).toThrow(UnauthorizedException);
  });

  it('shares the replay store across guard instances given the same store', () => {
    const store = new ProvisioningJtiStore();
    const token = contractToken();
    expect(
      new OpsCenterServiceJwtGuard(config(), store).canActivate(context(`Bearer ${token}`)),
    ).toBe(true);
    expect(() =>
      new OpsCenterServiceJwtGuard(config(), store).canActivate(context(`Bearer ${token}`)),
    ).toThrow(UnauthorizedException);
  });

  it('fails closed with 503 when the replay store is full of live entries', () => {
    const guard = new OpsCenterServiceJwtGuard(config(), ProvisioningJtiStore.withCapacity(2));
    expect(guard.canActivate(context(`Bearer ${contractToken()}`))).toBe(true);
    expect(guard.canActivate(context(`Bearer ${contractToken()}`))).toBe(true);
    expect(() => guard.canActivate(context(`Bearer ${contractToken()}`))).toThrow(
      ServiceUnavailableException,
    );
  });
});

describe('ProvisioningJtiStore', () => {
  it('frees expired entries before refusing as full', () => {
    const store = ProvisioningJtiStore.withCapacity(2);
    expect(store.accept('a', 100, 50)).toBe('ok');
    expect(store.accept('b', 100, 50)).toBe('ok');
    expect(store.accept('c', 200, 50)).toBe('full');
    expect(store.accept('c', 200, 101)).toBe('ok');
    expect(store.size).toBe(1);
  });

  it('refuses a replay while the first token is live', () => {
    const store = new ProvisioningJtiStore();
    expect(store.accept('a', 100, 50)).toBe('ok');
    expect(store.accept('a', 100, 60)).toBe('replay');
  });
});
