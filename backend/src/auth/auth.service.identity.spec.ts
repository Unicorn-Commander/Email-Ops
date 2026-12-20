import { randomUUID } from 'crypto';
import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { User } from '@prisma/client';
import { __resetAccessListCacheForTests } from './access-list';
import { AuthService } from './auth.service';
import { NoWorkspaceAccessException } from './no-workspace-access.exception';
import { MembershipService } from '../common/workspace/membership.service';
import { PrismaService } from '../prisma/prisma.service';
import { TEST_DATABASE_URL } from '../../test/test-db';

/**
 * Identity-resolution locks for the SSO/federation auth path (SUITE-IDENTITY §D1/§D6).
 *
 * Proves the hardened `validateKeycloakUser` resolution semantics:
 *   - an UNLINKED local row (keycloakId == null) links to its first verified sub;
 *   - re-login by keycloakId short-circuits (email is never re-read);
 *   - a verified token whose email matches a row that already carries a DIFFERENT
 *     sub is REFUSED by default (no silent account-takeover / keycloakId rebind);
 *   - the historical auto-rebind is available only behind
 *     EMAIL_OPS_ALLOW_KEYCLOAK_REBIND (the Keycloak-migration escape hatch);
 * plus the issuer-normalization + federation-actor routing in `validateJwtPayload`
 * (mocked prisma — no DB) and the pure `normalizeIssuer` canonicalizer.
 *
 * All DB rows use an `@itest.test` email + `kc-i-…` sub so cleanup is total.
 */
// Integration DB URL (verify Postgres). Overridable via TEST_DATABASE_URL (CI service container);
// defaults to the historical verify DB so local runs are unchanged.
const DB_URL = TEST_DATABASE_URL;

describe('AuthService.validateKeycloakUser — identity resolution (integration)', () => {
  let prisma: PrismaService;
  let service: AuthService;
  let seq = 0;
  const prevRebind = process.env.EMAIL_OPS_ALLOW_KEYCLOAK_REBIND;

  const email = (tag: string) => `${tag}-${(seq += 1)}@itest.test`;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    delete process.env.EMAIL_OPS_ALLOW_KEYCLOAK_REBIND; // default OFF (fail closed)
    prisma = new PrismaService();
    await prisma.$connect();
    service = new AuthService({} as any, prisma);
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.user.deleteMany({ where: { email: { endsWith: '@itest.test' } } });
    await prisma.$disconnect();
    if (prevRebind === undefined) delete process.env.EMAIL_OPS_ALLOW_KEYCLOAK_REBIND;
    else process.env.EMAIL_OPS_ALLOW_KEYCLOAK_REBIND = prevRebind;
  });

  it('links an UNLINKED local row (keycloakId == null) to its first verified sub', async () => {
    const e = email('link');
    const row = await prisma.user.create({
      data: { id: randomUUID(), email: e, username: e, keycloakId: null },
    });
    const sub = 'kc-i-link-' + seq;

    const resolved = await service.validateKeycloakUser(sub, { email: e, email_verified: true });
    expect(resolved.id).toBe(row.id);
    expect(resolved.keycloakId).toBe(sub);

    const reread = await prisma.user.findUnique({ where: { id: row.id } });
    expect(reread?.keycloakId).toBe(sub); // persisted
  });

  // EO-AUTH-1: an unlinked row (a local admin, a pre-provisioned user) belongs to
  // whoever PROVED the address, not to the first sub that claims it.
  it.each([
    ['false', false],
    ['absent', undefined],
    ['the string "true"', 'true'],
  ])('never links an UNLINKED row when email_verified is %s', async (_label, verified) => {
    const e = email('unverified');
    const row = await prisma.user.create({
      data: { id: randomUUID(), email: e, username: e, keycloakId: null },
    });
    const sub = 'kc-i-unverified-' + seq;

    // Same answer as an email with no row at all: no oracle for the local row.
    await expect(
      service.validateKeycloakUser(sub, { email: e, email_verified: verified }),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);
    await expect(
      service.validateKeycloakUser(sub, { email: email('norow'), email_verified: verified }),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);

    const reread = await prisma.user.findUnique({ where: { id: row.id } });
    expect(reread).toEqual(row); // untouched
    expect(await prisma.user.findUnique({ where: { keycloakId: sub } })).toBeNull();
  });

  it('never links an UNLINKED access-listed row to an unverified claim', async () => {
    const e = email('listed');
    const row = await prisma.user.create({
      data: { id: randomUUID(), email: e, username: e, keycloakId: null },
    });
    const sub = 'kc-i-listed-' + seq;
    process.env.EMAIL_OPS_ACCESS_LIST = `${e}:OWNER`;
    __resetAccessListCacheForTests();
    try {
      for (const verified of [false, undefined, 'true']) {
        await expect(
          service.validateKeycloakUser(sub, { email: e, email_verified: verified }),
        ).rejects.toBeInstanceOf(UnauthorizedException);
      }
    } finally {
      delete process.env.EMAIL_OPS_ACCESS_LIST;
      __resetAccessListCacheForTests();
    }
    expect(await prisma.user.findUnique({ where: { id: row.id } })).toEqual(row);
    expect(await prisma.user.findUnique({ where: { keycloakId: sub } })).toBeNull();
  });

  // EO-AUTH-1: a linked person's stored email drives access-list seeding and
  // invitation acceptance. Only a boolean true verification may replace it; the
  // browser strategy forwards whatever the provider sent, including nothing.
  describe('linked identity refresh: email sync needs email_verified === true', () => {
    const operatorDomain = 'itest.test';
    let membership: MembershipService;
    let bootstrapId: string;

    beforeAll(async () => {
      bootstrapId = randomUUID();
      await prisma.workspace.create({
        data: { id: bootstrapId, slug: `itest-boot-${bootstrapId}`, displayName: 'itest bootstrap' },
      });
      membership = new MembershipService(
        prisma,
        new ConfigService({
          EMAIL_OPS_TENANCY_ENABLED: 'true',
          DEFAULT_WORKSPACE_ID: bootstrapId,
          EMAIL_OPS_BOOTSTRAP_DOMAINS: operatorDomain,
        }),
      );
    });

    afterAll(async () => {
      await prisma.workspace.deleteMany({ where: { id: bootstrapId } });
      delete process.env.EMAIL_OPS_ACCESS_LIST;
      __resetAccessListCacheForTests();
    });

    // The new address is an allow-listed OWNER on the operator domain with no
    // membership: exactly what turns an email overwrite into an OWNER seat.
    async function linkedRowAndOwnerAddress(tag: string) {
      const e = `${tag}-${(seq += 1)}@elsewhere.example`;
      const sub = `kc-i-${tag}-${seq}`;
      const row = await prisma.user.create({
        data: { id: randomUUID(), email: e, username: e, keycloakId: sub },
      });
      const ownerAddress = email(`${tag}-owner`);
      process.env.EMAIL_OPS_ACCESS_LIST = `${ownerAddress}:OWNER`;
      __resetAccessListCacheForTests();
      return { row, sub, ownerAddress };
    }

    afterEach(async () => {
      await prisma.user.deleteMany({ where: { email: { endsWith: '@elsewhere.example' } } });
    });

    it.each([
      ['absent', undefined],
      ['null', null],
      ['the string "true"', 'true'],
      ['false', false],
    ])('keeps the stored email and seeds nothing when email_verified is %s', async (_l, verified) => {
      const { row, sub, ownerAddress } = await linkedRowAndOwnerAddress('sync');
      const profile: Record<string, unknown> = { email: ownerAddress };
      if (verified !== undefined) profile.email_verified = verified;

      const resolved = await service.validateKeycloakUser(sub, profile);
      expect(resolved.id).toBe(row.id);
      expect(resolved.email).toBe(row.email);
      expect((await prisma.user.findUnique({ where: { id: row.id } }))?.email).toBe(row.email);

      await membership.ensureSeededMembership(resolved);
      expect(await prisma.membership.findMany({ where: { userKey: sub } })).toEqual([]);
    });

    it('a verified changed email is stored, and only then reaches seeding', async () => {
      const { row, sub, ownerAddress } = await linkedRowAndOwnerAddress('syncok');

      const resolved = await service.validateKeycloakUser(sub, {
        email: ownerAddress,
        email_verified: true,
      });
      expect(resolved.id).toBe(row.id);
      expect(resolved.email).toBe(ownerAddress);

      // The fixture is live: the same address, verified, does get the OWNER seat.
      await membership.ensureSeededMembership(resolved);
      const seats = await prisma.membership.findMany({ where: { userKey: sub } });
      expect(seats.map((m) => [m.workspaceId, m.role])).toEqual([[bootstrapId, 'OWNER']]);
    });
  });

  it('re-login resolves by keycloakId FIRST and refreshes the verified email claim', async () => {
    const e = email('relogin');
    const sub = 'kc-i-relogin-' + seq;
    await prisma.user.create({ data: { id: randomUUID(), email: e, username: e, keycloakId: sub } });

    // A second login with the SAME sub and a *different* verified email claim
    // updates the identity fields on that row. The changed email is never used
    // to resolve a different user.
    const resolved = await service.validateKeycloakUser(sub, {
      email: 'spoofed@itest.test',
      email_verified: true,
      preferred_username: `relogin-handle-${seq}`,
    });
    expect(resolved.email).toBe('spoofed@itest.test');
    expect(resolved.username).toBe(`relogin-handle-${seq}`);
    expect(resolved.keycloakId).toBe(sub);
  });

  it('REFUSES to rebind a row that already carries a different sub (default — no takeover)', async () => {
    const e = email('victim');
    const originalSub = 'kc-i-original-' + seq;
    const row = await prisma.user.create({
      data: { id: randomUUID(), email: e, username: e, keycloakId: originalSub },
    });

    // An attacker token: new sub, same email → must be rejected, row untouched.
    await expect(
      service.validateKeycloakUser('kc-i-attacker-' + seq, { email: e }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    // A verified claim is refused the same way: the row is somebody else's.
    await expect(
      service.validateKeycloakUser('kc-i-attacker-' + seq, { email: e, email_verified: true }),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    const reread = await prisma.user.findUnique({ where: { id: row.id } });
    expect(reread?.keycloakId).toBe(originalSub); // unchanged — no silent rebind
    expect(reread).toEqual(row);
  });

  it('allows the rebind ONLY when EMAIL_OPS_ALLOW_KEYCLOAK_REBIND is set (migration window)', async () => {
    const e = email('migrate');
    const oldSub = 'kc-i-old-' + seq;
    const newSub = 'kc-i-new-' + seq;
    const row = await prisma.user.create({
      data: { id: randomUUID(), email: e, username: e, keycloakId: oldSub },
    });

    process.env.EMAIL_OPS_ALLOW_KEYCLOAK_REBIND = 'true';
    try {
      // EO-AUTH-1: even in the window an unverified email rebinds nothing.
      for (const verified of [false, undefined, 'true']) {
        await expect(
          service.validateKeycloakUser(newSub, { email: e, email_verified: verified }),
        ).rejects.toBeInstanceOf(UnauthorizedException);
      }
      expect(await prisma.user.findUnique({ where: { id: row.id } })).toEqual(row);

      const resolved = await service.validateKeycloakUser(newSub, {
        email: e,
        email_verified: true,
      });
      expect(resolved.id).toBe(row.id);
      expect(resolved.keycloakId).toBe(newSub);
    } finally {
      delete process.env.EMAIL_OPS_ALLOW_KEYCLOAK_REBIND;
    }

    const reread = await prisma.user.findUnique({ where: { id: row.id } });
    expect(reread?.keycloakId).toBe(newSub);
  });

  it('rejects an inactive user even on a valid keycloakId match', async () => {
    const e = email('inactive');
    const sub = 'kc-i-inactive-' + seq;
    await prisma.user.create({
      data: { id: randomUUID(), email: e, username: e, keycloakId: sub, isActive: false },
    });
    await expect(service.validateKeycloakUser(sub, { email: e })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});

describe('AuthService.validateJwtPayload — issuer normalization + federation routing (mocked)', () => {
  const prevIssuers = process.env.BRIGADE_TRUSTED_ISSUERS;
  const prevActors = process.env.EMAIL_OPS_FEDERATION_ACTORS;

  const makeService = (user: User | null) => {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(user),
        update: jest.fn().mockResolvedValue(user),
      },
    } as unknown as PrismaService;
    return { service: new AuthService({} as any, prisma), prisma };
  };

  beforeEach(() => {
    process.env.BRIGADE_TRUSTED_ISSUERS = 'https://brigade.unicorncommander.ai';
    process.env.EMAIL_OPS_FEDERATION_ACTORS = 'customer-ops';
  });

  afterAll(() => {
    if (prevIssuers === undefined) delete process.env.BRIGADE_TRUSTED_ISSUERS;
    else process.env.BRIGADE_TRUSTED_ISSUERS = prevIssuers;
    if (prevActors === undefined) delete process.env.EMAIL_OPS_FEDERATION_ACTORS;
    else process.env.EMAIL_OPS_FEDERATION_ACTORS = prevActors;
  });

  it('recognizes a federation token whose issuer carries a TRAILING SLASH (normalization)', async () => {
    // Issuer config has no slash; the token does. Pre-normalization this fell
    // through to the local-session branch (and 401'd); now it routes to the
    // federation-actor branch and resolves the synthetic principal.
    const { service } = makeService(null);
    const principal = await service.validateJwtPayload({
      iss: 'https://brigade.unicorncommander.ai/',
      // EO-BRIGADE-NOCLAIM-1: a Brigade token must carry a workspace claim.
      workspace_id: 'ws-brigade',
      act: { client_id: 'customer-ops' },
      // no email / human identity → federation-actor branch
    });
    expect(principal.id).toBe('federation:customer-ops');
  });

  it('routes a trailing-slash Brigade *human* token into the access-list path, not local-session', async () => {
    const human = {
      id: 'u-human',
      email: 'h@itest.test',
      keycloakId: 'kc-h',
      isActive: true,
    } as User;
    const { service, prisma } = makeService(human);
    const resolved = await service.validateJwtPayload({
      iss: 'https://brigade.unicorncommander.ai/',
      workspace_id: 'ws-brigade',
      sub: 'kc-h',
      email: 'h@itest.test',
    });
    expect(resolved.id).toBe('u-human');
    // Took the Keycloak/federation branch → looked the user up (by keycloakId),
    // rather than the local-session `findUnique({ id: sub })` path.
    expect((prisma.user.findUnique as jest.Mock)).toHaveBeenCalledWith({
      where: { keycloakId: 'kc-h' },
    });
  });

  it('rejects a federation actor that is NOT in EMAIL_OPS_FEDERATION_ACTORS', async () => {
    const { service } = makeService(null);
    // EO-BRIGADE-NOCLAIM-2: a denied actor is not an accepted federation
    // actor, so its Brigade token falls into the read-only human resolution;
    // a sub with no existing user is refused 403 no_workspace_access (was the
    // 401 legacy refusal) with zero rows written.
    await expect(
      service.validateJwtPayload({
        iss: 'https://brigade.unicorncommander.ai',
        workspace_id: 'ws-brigade',
        act: { client_id: 'rogue-app' },
      }),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);
  });
});

describe('AuthService.normalizeIssuer', () => {
  it('strips a trailing slash', () => {
    expect(AuthService.normalizeIssuer('https://brigade.unicorncommander.ai/')).toBe(
      'https://brigade.unicorncommander.ai',
    );
  });
  it('strips multiple trailing slashes and trims', () => {
    expect(AuthService.normalizeIssuer('  https://x.test///  ')).toBe('https://x.test');
  });
  it('returns null for empty / non-string', () => {
    expect(AuthService.normalizeIssuer('')).toBeNull();
    expect(AuthService.normalizeIssuer('   ')).toBeNull();
    expect(AuthService.normalizeIssuer(undefined)).toBeNull();
    expect(AuthService.normalizeIssuer(123 as unknown)).toBeNull();
  });
  it('leaves an already-canonical issuer untouched', () => {
    expect(AuthService.normalizeIssuer('https://brigade.unicorncommander.ai')).toBe(
      'https://brigade.unicorncommander.ai',
    );
  });
});
