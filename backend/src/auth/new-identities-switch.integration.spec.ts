import { randomUUID } from 'crypto';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { WorkspaceRole } from '@prisma/client';
import { __resetAccessListCacheForTests } from './access-list';
import { AuthService } from './auth.service';
import { NO_WORKSPACE_ACCESS_RESPONSE, NoWorkspaceAccessException } from './no-workspace-access.exception';
import { PatService } from './pat.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { PrismaService } from '../prisma/prisma.service';
import { MembershipService } from '../common/workspace/membership.service';
import { WorkspaceProvisioningService } from '../workspaces/workspace-provisioning.service';
import { WorkspaceProvisioningService as ControlPlaneProvisioningService } from '../provisioning/workspace-provisioning.service';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { WorkspacesController } from '../workspaces/workspaces.controller';
import { InvitesController } from '../workspaces/invites.controller';
import { clearOrgEntitlementCacheForTests } from './org-entitlements.client';
import { TEST_DATABASE_URL } from '../../test/test-db';

/**
 * EO-NEW-IDENTITIES-SWITCH-1: EMAIL_OPS_NEW_IDENTITIES_DISABLED (DEFAULT OFF,
 * only the exact string "true" turns it on) closes the ring. With it ON, every
 * first-login path that would CREATE a brand-new user row because both lookups
 * missed (no row for the token's subject AND no row for its email) is refused
 * with the app's usual 403 no_workspace_access and ZERO rows written:
 *   - the SSO entitlement first sign-in create (auth.service.ts :564-565),
 *   - the SSO access-list JIT create (auth.service.ts :605 gate, :629 create),
 *   - the Brigade gateway member JIT create (auth.service.ts :826).
 * Everything else keeps working with the flag ON: a subject match, a legacy
 * row linked by verified email, invitation admit and accept, Ops-Center
 * service-credential provisioning, admin/operator create. Flag OFF: unchanged.
 */

const FLAG = 'EMAIL_OPS_NEW_IDENTITIES_DISABLED';
const JIT_FLAG = 'EMAIL_OPS_GATEWAY_MEMBER_JIT_ENABLED';
const BRIGADE_ISSUER = 'https://brigade.example.com';
const DOMAIN = 'nids-itest.example';
const ENV_KEYS = [
  FLAG,
  JIT_FLAG,
  'EMAIL_OPS_ACCESS_LIST',
  'EMAIL_OPS_ENTITLEMENTS_ENABLED',
  'UC_ENTITLEMENTS_URL',
  'EMAIL_OPS_ENTITLEMENT_FEATURE_KEY',
  'BRIGADE_TRUSTED_ISSUERS',
];

describe('EO-NEW-IDENTITIES-SWITCH-1: closed-ring switch refuses new identities (integration)', () => {
  let prisma: PrismaService;
  let auth: AuthService;
  let authWithProvisioning: AuthService;
  let workspaces: WorkspacesService;
  let app: INestApplication;
  let origin: string;
  const jwt = new JwtService({ secret: 'isolated-test-signing-key-not-a-live-credential' });
  const previousEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  const previousFetch = global.fetch;

  let seq = 0;
  const email = (tag: string) => `${tag}-${(seq += 1)}@${DOMAIN}`;

  const trackedUserKeys = new Set<string>();
  const trackedWorkspaceIds = new Set<string>();

  const countUsers = () => prisma.user.count({ where: { email: { endsWith: `@${DOMAIN}` } } });
  const countMemberships = (keys: readonly string[]) =>
    prisma.membership.count({ where: { userKey: { in: [...keys] } } });
  const countWorkspaces = (ids: readonly string[]) =>
    prisma.workspace.count({ where: { id: { in: [...ids] } } });

  function setFlag(value: 'on' | 'off') {
    if (value === 'on') process.env[FLAG] = 'true';
    else delete process.env[FLAG];
  }

  function expectNoWorkspaceAccess(error: unknown) {
    expect(error).toBeInstanceOf(NoWorkspaceAccessException);
    expect((error as NoWorkspaceAccessException).getResponse()).toEqual(NO_WORKSPACE_ACCESS_RESPONSE);
  }

  function entitlementFetch(orgId: string, extra: Record<string, unknown> = {}) {
    return jest.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({
            org_id: orgId,
            org_name: 'Closed Ring Example',
            tier: 'shared',
            role: 'owner',
            entitlements: ['email_ops_access'],
            ...extra,
          }),
        }) as Response,
    );
  }

  function personToken(payload: Record<string, unknown>) {
    return { iss: BRIGADE_ISSUER, act: { client_id: 'brigade' }, ...payload };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.ADMIN_DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    const config = new ConfigService({
      JWT_SECRET: 'isolated-test-signing-key-not-a-live-credential',
      EMAIL_OPS_TENANCY_ENABLED: 'true',
    });
    auth = new AuthService(jwt, prisma);
    authWithProvisioning = new AuthService(jwt, prisma, new WorkspaceProvisioningService(prisma));
    const membership = new MembershipService(prisma, config);
    workspaces = new WorkspacesService(prisma, membership);
    const module = await Test.createTestingModule({
      controllers: [InvitesController, WorkspacesController],
      providers: [
        JwtStrategy,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: WorkspacesService, useValue: workspaces },
        { provide: MembershipService, useValue: membership },
        { provide: PatService, useValue: new PatService(prisma) },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    if (prisma) {
      await prisma.membership.deleteMany({ where: { userKey: { in: [...trackedUserKeys] } } });
      await prisma.invitation.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
      await prisma.workspace.deleteMany({ where: { id: { in: [...trackedWorkspaceIds] } } });
      await prisma.user.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
      await prisma.$disconnect();
    }
    for (const key of ENV_KEYS) {
      const prior = previousEnv.get(key);
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    }
    global.fetch = previousFetch;
    __resetAccessListCacheForTests();
    clearOrgEntitlementCacheForTests();
  });

  beforeEach(() => {
    // Every spec starts from the closed-ring baseline: no access list, no
    // entitlement lane, no Brigade issuer, JIT flag off. Individual specs add
    // only what their site needs.
    process.env.EMAIL_OPS_ACCESS_LIST = '';
    process.env.EMAIL_OPS_ENTITLEMENTS_ENABLED = 'false';
    delete process.env[FLAG];
    delete process.env[JIT_FLAG];
    delete process.env.BRIGADE_TRUSTED_ISSUERS;
    __resetAccessListCacheForTests();
    clearOrgEntitlementCacheForTests();
    global.fetch = previousFetch;
  });

  describe('flag semantics', () => {
    afterEach(() => setFlag('off'));

    it('is off unless the env equals the exact string "true"', () => {
      const read = () => (AuthService as any).newIdentitiesDisabled();
      delete process.env[FLAG];
      expect(read()).toBe(false);
      for (const raw of ['', '1', 'TRUE', 'True', ' true', 'yes', 'on']) {
        process.env[FLAG] = raw;
        expect(read()).toBe(false);
      }
      process.env[FLAG] = 'true';
      expect(read()).toBe(true);
    });
  });

  describe('(a) flag ON: every create site refuses a new identity with 403 and zero rows', () => {
    it('refuses the SSO access-list JIT create (auth.service.ts :605/:629) with the 403 body and zero rows', async () => {
      setFlag('on');
      const e = email('listed');
      const sub = `kc-nids-listed-${seq}`;
      trackedUserKeys.add(sub);
      process.env.EMAIL_OPS_ACCESS_LIST = `${e}:MEMBER`;
      __resetAccessListCacheForTests();

      const usersBefore = await countUsers();
      const membershipsBefore = await countMemberships([sub]);
      const refused = await auth
        .validateKeycloakUser(sub, { email: e, email_verified: true })
        .catch((error) => error);
      expectNoWorkspaceAccess(refused);

      expect(await countUsers()).toBe(usersBefore);
      expect(await countMemberships([sub])).toBe(membershipsBefore);
      expect(await prisma.user.findUnique({ where: { keycloakId: sub } })).toBeNull();
      expect(await prisma.user.findUnique({ where: { email: e } })).toBeNull();
    });

    it('refuses the SSO entitlement first sign-in create (auth.service.ts :564-565) with zero user, membership, workspace or org rows', async () => {
      setFlag('on');
      const orgId = randomUUID();
      trackedWorkspaceIds.add(orgId);
      const e = email('entitled');
      const sub = `kc-nids-entitled-${seq}`;
      trackedUserKeys.add(sub);
      // PRE-MAPPED ORG (FINISHER-458 FINDINGS 2 F-1): a workspace already
      // mapped to this Ops-Center org, carrying a sentinel entitlementCache.
      // `recordOrgEntitlements` runs `workspace.updateMany` on every workspace
      // whose opsCenterOrgId matches, so a refusal that let it run would leave
      // this row rewritten. A refused login must write ZERO rows, this one
      // included.
      const sentinel = { orgId, entitlements: ['pre-existing'], cachedAt: 'PRE-MAP-SENTINEL' };
      const mapped = await prisma.workspace.create({
        data: {
          id: randomUUID(),
          slug: `nids-premap-${orgId}`,
          displayName: 'nids pre-mapped',
          opsCenterOrgId: orgId,
          entitlementCache: sentinel,
        },
      });
      trackedWorkspaceIds.add(mapped.id);
      process.env.EMAIL_OPS_ENTITLEMENTS_ENABLED = 'true';
      process.env.UC_ENTITLEMENTS_URL = 'https://ops.example.test/api/v1/entitlements';
      process.env.EMAIL_OPS_ENTITLEMENT_FEATURE_KEY = 'email_ops_access';
      global.fetch = entitlementFetch(orgId) as unknown as typeof fetch;

      const usersBefore = await countUsers();
      const membershipsBefore = await countMemberships([sub]);
      const workspacesBefore = await countWorkspaces([orgId]);
      const refused = await authWithProvisioning
        .validateKeycloakUser(sub, { email: e, email_verified: true }, 'fixture-human-bearer')
        .catch((error) => error);
      expectNoWorkspaceAccess(refused);

      expect(await countUsers()).toBe(usersBefore);
      expect(await countMemberships([sub])).toBe(membershipsBefore);
      expect(await countWorkspaces([orgId])).toBe(workspacesBefore);
      expect(await prisma.user.findUnique({ where: { keycloakId: sub } })).toBeNull();
      // ZERO writes on a refusal: the pre-mapped org's entitlementCache is
      // exactly the sentinel it was before the login attempt.
      const after = await prisma.workspace.findUnique({ where: { id: mapped.id } });
      expect(after?.entitlementCache).toEqual(sentinel);
    });

    it('refuses the Brigade gateway member JIT create (auth.service.ts :826) with zero user and membership rows', async () => {
      setFlag('on');
      process.env[JIT_FLAG] = 'true';
      process.env.BRIGADE_TRUSTED_ISSUERS = BRIGADE_ISSUER;
      const orgId = randomUUID();
      const ws = await prisma.workspace.create({
        data: { id: orgId, slug: `nids-gw-${orgId}`, displayName: 'nids gateway', opsCenterOrgId: orgId },
      });
      trackedWorkspaceIds.add(ws.id);
      const sub = randomUUID();
      trackedUserKeys.add(sub);

      const usersBefore = await countUsers();
      const membershipsBefore = await countMemberships([sub]);
      const refused = await auth
        .validateJwtPayload(
          personToken({ sub, email: email('gateway'), workspace_id: ws.id, ops_center_org_id: orgId }),
        )
        .catch((error) => error);
      expectNoWorkspaceAccess(refused);

      expect(await countUsers()).toBe(usersBefore);
      expect(await countMemberships([sub])).toBe(membershipsBefore);
      expect(await prisma.user.findUnique({ where: { keycloakId: sub } })).toBeNull();
    });
  });

  describe('(b) flag ON: every existing identity keeps signing in unchanged', () => {
    it('a subject match resolves the same user id with the same memberships', async () => {
      setFlag('on');
      const e = email('existing');
      const sub = `kc-nids-existing-${seq}`;
      trackedUserKeys.add(sub);
      const wsId = randomUUID();
      trackedWorkspaceIds.add(wsId);
      await prisma.workspace.create({
        data: { id: wsId, slug: `nids-boot-${wsId}`, displayName: 'nids existing' },
      });
      const row = await prisma.user.create({
        data: { id: randomUUID(), email: e, username: e, keycloakId: sub },
      });
      await prisma.membership.create({
        data: { userKey: sub, workspaceId: wsId, role: WorkspaceRole.MEMBER },
      });
      const membershipsBefore = await prisma.membership.findMany({
        where: { userKey: sub },
        select: { userKey: true, workspaceId: true, role: true, status: true },
      });

      const resolved = await auth.validateKeycloakUser(sub, { email: e, email_verified: true });
      expect(resolved.id).toBe(row.id);
      const membershipsAfter = await prisma.membership.findMany({
        where: { userKey: sub },
        select: { userKey: true, workspaceId: true, role: true, status: true },
      });
      expect(membershipsAfter).toEqual(membershipsBefore);
    });

    it('a legacy unlinked row still links by its verified email', async () => {
      setFlag('on');
      const e = email('legacy');
      const sub = `kc-nids-legacy-${seq}`;
      trackedUserKeys.add(sub);
      const row = await prisma.user.create({
        data: { id: randomUUID(), email: e, username: e, keycloakId: null },
      });

      const resolved = await auth.validateKeycloakUser(sub, { email: e, email_verified: true });
      expect(resolved.id).toBe(row.id);
      expect((await prisma.user.findUnique({ where: { id: row.id } }))?.keycloakId).toBe(sub);
    });

    it('the gateway JIT site leaves an existing subject row untouched (membership grant only)', async () => {
      setFlag('on');
      process.env[JIT_FLAG] = 'true';
      process.env.BRIGADE_TRUSTED_ISSUERS = BRIGADE_ISSUER;
      const orgId = randomUUID();
      trackedWorkspaceIds.add(orgId);
      const e = email('gwexisting');
      const sub = randomUUID();
      trackedUserKeys.add(sub);
      const ws = await prisma.workspace.create({
        data: { id: orgId, slug: `nids-gw2-${orgId}`, displayName: 'nids gateway 2', opsCenterOrgId: orgId },
      });
      const row = await prisma.user.create({
        data: { id: randomUUID(), email: e, username: e, keycloakId: sub },
      });

      const usersBefore = await countUsers();
      const resolved = await auth.validateJwtPayload(
        personToken({ sub, email: e, workspace_id: ws.id, ops_center_org_id: orgId }),
      );
      expect(resolved.id).toBe(row.id);
      expect(await countUsers()).toBe(usersBefore);
      expect((await prisma.user.findUnique({ where: { id: row.id } }))?.keycloakId).toBe(sub);
    });
  });

  describe('(c) flag ON: invitation admit/accept and service provisioning still work', () => {
    async function invitationFixture() {
      const ownerEmail = email('owner');
      const owner = await prisma.user.create({
        data: { email: ownerEmail, username: ownerEmail, keycloakId: randomUUID() },
      });
      const org = await workspaces.createOrg(owner, { displayName: 'Closed ring fixture' });
      trackedWorkspaceIds.add(org.workspace_id);
      const invitedEmail = email('invited');
      const invite = await workspaces.invite(org.workspace_id, owner, {
        email: invitedEmail,
        role: WorkspaceRole.VIEWER,
      });
      return { owner, org, invitedEmail, invite };
    }

    it('a PENDING invitation admits a new email and the accept route still joins the workspace', async () => {
      setFlag('on');
      const f = await invitationFixture();
      const sub = `kc-nids-invited-${seq}`;
      trackedUserKeys.add(sub);

      // Admit: the invitation branch of the JIT create is NOT refused.
      const user = await auth.validateKeycloakUser(sub, {
        email: f.invitedEmail,
        email_verified: true,
      });
      expect(user.email).toBe(f.invitedEmail);

      // Accept: the real route, same as auth.invitation.integration.spec.
      const signed = (await auth.generateTokenForUser(user)).access_token;
      const response = await fetch(`${origin}/invites/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${signed}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: f.invite.token }),
      });
      expect(response.status).toBe(201);
      expect(await prisma.membership.count({ where: { userKey: sub, workspaceId: f.org.workspace_id } })).toBe(1);
    });

    it('Ops-Center service-credential workspace provisioning is unaffected', async () => {
      setFlag('on');
      const orgId = randomUUID();
      trackedWorkspaceIds.add(orgId);
      const controlPlane = new ControlPlaneProvisioningService(prisma);

      const view = await controlPlane.createOrGet({ orgId, displayName: 'Closed ring mirror' });
      expect(view.org_id).toBe(orgId);
      const stored = await prisma.workspace.findUnique({ where: { id: orgId } });
      expect(stored?.opsCenterOrgId).toBe(orgId);
    });
  });

  describe('(d) flag OFF: a new identity is created exactly as today', () => {
    it('the SSO access-list JIT create still creates the user row', async () => {
      setFlag('off');
      const e = email('off-listed');
      const sub = `kc-nids-off-${seq}`;
      trackedUserKeys.add(sub);
      process.env.EMAIL_OPS_ACCESS_LIST = `${e}:MEMBER`;
      __resetAccessListCacheForTests();

      const usersBefore = await countUsers();
      const resolved = await auth.validateKeycloakUser(sub, { email: e, email_verified: true });
      expect(await countUsers()).toBe(usersBefore + 1);
      expect(resolved.keycloakId).toBe(sub);
      expect(resolved.email).toBe(e);
    });

    it('the SSO entitlement first sign-in still creates user + workspace + OWNER membership', async () => {
      setFlag('off');
      const orgId = randomUUID();
      trackedWorkspaceIds.add(orgId);
      const e = email('off-entitled');
      const sub = `kc-nids-offent-${seq}`;
      trackedUserKeys.add(sub);
      process.env.EMAIL_OPS_ENTITLEMENTS_ENABLED = 'true';
      process.env.UC_ENTITLEMENTS_URL = 'https://ops.example.test/api/v1/entitlements';
      process.env.EMAIL_OPS_ENTITLEMENT_FEATURE_KEY = 'email_ops_access';
      global.fetch = entitlementFetch(orgId) as unknown as typeof fetch;

      const usersBefore = await countUsers();
      const resolved = await authWithProvisioning.validateKeycloakUser(
        sub,
        { email: e, email_verified: true },
        'fixture-human-bearer',
      );
      expect(await countUsers()).toBe(usersBefore + 1);
      expect(resolved.keycloakId).toBe(sub);
      expect(await countMemberships([sub])).toBe(1);
      const ws = await prisma.workspace.findUnique({ where: { id: orgId } });
      expect(ws?.opsCenterOrgId).toBe(orgId);
      expect(
        await prisma.membership.findFirst({ where: { userKey: sub, workspaceId: orgId } }),
      ).toMatchObject({ role: 'OWNER' });
    });

    it('the Brigade gateway member JIT create still creates user + MEMBER membership', async () => {
      setFlag('off');
      process.env[JIT_FLAG] = 'true';
      process.env.BRIGADE_TRUSTED_ISSUERS = BRIGADE_ISSUER;
      const orgId = randomUUID();
      trackedWorkspaceIds.add(orgId);
      const ws = await prisma.workspace.create({
        data: { id: orgId, slug: `nids-gw3-${orgId}`, displayName: 'nids gateway 3', opsCenterOrgId: orgId },
      });
      const sub = randomUUID();
      trackedUserKeys.add(sub);
      const e = email('off-gw');

      const usersBefore = await countUsers();
      const resolved = await auth.validateJwtPayload(
        personToken({ sub, email: e, workspace_id: ws.id, ops_center_org_id: orgId }),
      );
      expect(await countUsers()).toBe(usersBefore + 1);
      expect(resolved.keycloakId).toBe(sub);
      expect(await countMemberships([sub])).toBe(1);
    });
  });
});
