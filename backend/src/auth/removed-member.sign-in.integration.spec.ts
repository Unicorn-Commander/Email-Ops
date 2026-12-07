import { randomUUID } from 'crypto';
import { ForbiddenException, INestApplication, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { AgentsService } from '../agents/agents.service';
import { CalendarBridgeClient } from '../calendar/calendar-bridge.client';
import { MembershipService } from '../common/workspace/membership.service';
import { EmailOpsTools } from '../mcp/mcp.tools';
import { PrismaService } from '../prisma/prisma.service';
import { MemberRemovalService } from '../provisioning/member-removal.service';
import { InvitesController } from '../workspaces/invites.controller';
import { WorkspaceProvisioningService } from '../workspaces/workspace-provisioning.service';
import { WorkspacesController } from '../workspaces/workspaces.controller';
import { WorkspacesService } from '../workspaces/workspaces.service';
import {
  background,
  Harness,
  openHarness,
  waitUntilBlockedBy,
  whileHolding,
} from '../../test/removed-member-harness';
import { __resetAccessListCacheForTests } from './access-list';
import { AuthService, __resetUserinfoCacheForTests } from './auth.service';
import { clearOrgEntitlementCacheForTests } from './org-entitlements.client';
import { PatService } from './pat.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { KeycloakStrategy } from './strategies/keycloak.strategy';

/**
 * EOREM-2 and EOREM-6 on a real PostgreSQL, as the runtime role.
 *
 * EOREM-2: after a removal, an ENTITLED sign-in on every path (the web
 * callback, an MCP bearer, the connector's userinfo fallback, and the
 * self-host local sign-in) leaves the membership REVOKED, creates no ACTIVE
 * row, and the person gets the 403 for that workspace while their other
 * workspaces keep working.
 *
 * EOREM-6: the removed member's personal access token and session reach
 * nothing of the removed workspace, over REST and through the MCP tools, while
 * they stay a member elsewhere; and the old token stays dead when the person
 * is added back.
 */
describe('a removed member cannot sign back in (EOREM-2, EOREM-6)', () => {
  const SECRET = 'isolated-test-signing-key-not-a-live-credential';
  const ISSUER = 'https://auth.example.test/realms/uchub';
  const ENTITLEMENTS_URL = 'https://ops.example.test/api/v1/entitlements';
  const ENV = [
    'EMAIL_OPS_ENTITLEMENTS_ENABLED',
    'UC_ENTITLEMENTS_URL',
    'EMAIL_OPS_ENTITLEMENT_FEATURE_KEY',
    'BRIGADE_TRUSTED_ISSUERS',
    'EMAIL_OPS_ACCESS_LIST',
    'BOOTSTRAP_ADMIN_EMAIL',
    'BOOTSTRAP_ADMIN_PASSWORD',
    'BOOTSTRAP_WORKSPACE_SLUG',
    'DEFAULT_WORKSPACE_ID',
  ];
  const savedEnv = new Map(ENV.map((name) => [name, process.env[name]]));
  const realFetch = global.fetch;

  let h: Harness;
  let prisma: PrismaService;
  let auth: AuthService;
  let membership: MembershipService;
  let removal: MemberRemovalService;
  let workspaces: WorkspacesService;
  let provisioning: WorkspaceProvisioningService;
  let pats: PatService;
  let app: INestApplication;
  let origin: string;
  const config = new ConfigService({
    JWT_SECRET: SECRET,
    EMAIL_OPS_TENANCY_ENABLED: 'true',
    KEYCLOAK_URL: 'https://auth.example.test',
    KEYCLOAK_REALM: 'uchub',
  });
  const jwt = new JwtService({ secret: SECRET });

  /** What Ops-Center answers for a bearer: `bearer -> { org, role }`. */
  const entitled = new Map<string, { org: string; role: string }>();
  /** What Keycloak's userinfo answers for a bearer. */
  const userinfo = new Map<string, { sub: string; email: string }>();
  const bearerOf = (init?: RequestInit) =>
    String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '').replace(
      /^Bearer /,
      '',
    );
  const json = (status: number, body: unknown) =>
    ({ ok: status < 400, status, json: async () => body }) as Response;

  beforeAll(async () => {
    h = await openHarness('si');
    prisma = await h.runtime('UTC');
    process.env.EMAIL_OPS_ENTITLEMENTS_ENABLED = 'true';
    process.env.UC_ENTITLEMENTS_URL = ENTITLEMENTS_URL;
    process.env.EMAIL_OPS_ENTITLEMENT_FEATURE_KEY = 'email_ops_access';
    process.env.BRIGADE_TRUSTED_ISSUERS = '';
    process.env.EMAIL_OPS_ACCESS_LIST = 'nobody@not-on-the-list.example:OWNER';
    __resetAccessListCacheForTests();

    // Only the two identity endpoints are answered here; everything else
    // (this suite's own HTTP calls to the app) goes to the real fetch.
    global.fetch = (async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(ENTITLEMENTS_URL)) {
        const answer = entitled.get(bearerOf(init));
        return answer
          ? json(200, {
              org_id: answer.org,
              org_name: 'Lantern Harbor Advisory',
              tier: 'shared',
              role: answer.role,
              entitlements: ['email_ops_access'],
            })
          : json(403, {});
      }
      if (url.endsWith('/protocol/openid-connect/userinfo')) {
        const answer = userinfo.get(bearerOf(init));
        return answer ? json(200, { ...answer, email_verified: true }) : json(401, {});
      }
      return realFetch(input, init);
    }) as typeof fetch;

    provisioning = new WorkspaceProvisioningService(prisma);
    auth = new AuthService(jwt, prisma, provisioning);
    membership = new MembershipService(prisma, config);
    removal = new MemberRemovalService(
      prisma,
      { revokeKey: jest.fn() } as unknown as CalendarBridgeClient,
      config,
    );
    workspaces = new WorkspacesService(prisma, membership, removal);
    pats = new PatService(prisma);

    const module = await Test.createTestingModule({
      controllers: [WorkspacesController, InvitesController],
      providers: [
        JwtStrategy,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: WorkspacesService, useValue: workspaces },
        { provide: MembershipService, useValue: membership },
        { provide: PatService, useValue: pats },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    origin = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    global.fetch = realFetch;
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    __resetAccessListCacheForTests();
    clearOrgEntitlementCacheForTests();
    __resetUserinfoCacheForTests();
    await app?.close();
    await h?.close();
  });

  beforeEach(() => {
    clearOrgEntitlementCacheForTests();
    __resetUserinfoCacheForTests();
  });

  // ── the three hosted sign-in paths, each with its real entry point ─────────

  /** A person as the identity provider knows them; nothing in this app yet. */
  function person(name: string, org: string, role = 'owner') {
    const sub = `kc-${h.tag}-${name}-${randomUUID().slice(0, 8)}`;
    const email = `${name}-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`;
    const bearer = `bearer-${randomUUID()}`;
    entitled.set(bearer, { org, role });
    userinfo.set(bearer, { sub, email });
    return { sub, email, bearer };
  }
  type Person = ReturnType<typeof person>;

  function strategy(): JwtStrategy {
    // The verified-token half of JwtStrategy (signature/JWKS is not under test).
    const s = Object.create(JwtStrategy.prototype) as any;
    s.authService = auth;
    s.realmIssuer = ISSUER;
    s.brigadeTrustedIssuers = new Set<string>();
    s.brigadeExpectedAudience = 'email-ops';
    s.keycloakEnforceAudience = false;
    s.keycloakExpectedAudiences = new Set(['email-ops']);
    s.logger = { warn: jest.fn(), log: jest.fn() };
    return s as JwtStrategy;
  }
  const exp = () => Math.floor(Date.now() / 1000) + 300;

  const signIn: Record<string, (p: Person) => Promise<User>> = {
    // keycloak.strategy.ts: the browser callback (userinfo, then the entitlement).
    'the web callback': (p) =>
      new KeycloakStrategy(config, auth).validate(p.bearer, '', {}) as Promise<User>,
    // jwt.strategy.ts: a realm bearer carrying a verified email (the MCP client).
    'an MCP bearer': (p) =>
      strategy().validate({ headers: { authorization: `Bearer ${p.bearer}` } } as any, {
        iss: ISSUER,
        sub: p.sub,
        email: p.email,
        email_verified: true,
        exp: exp(),
      }),
    // auth.service.ts validateJwtPayload: a connector token with NO email
    // claim; the verified email comes from the userinfo endpoint.
    'the connector userinfo fallback': (p) =>
      strategy().validate({ headers: { authorization: `Bearer ${p.bearer}` } } as any, {
        iss: ISSUER,
        sub: p.sub,
        exp: exp(),
      }),
  };
  const PATHS = Object.keys(signIn);

  const activeRows = (sub: string) =>
    h.admin.membership.count({ where: { userKey: sub, status: MembershipStatus.ACTIVE } });

  async function session(user: User): Promise<string> {
    return (await auth.generateTokenForUser(user)).access_token;
  }
  const get = (path: string, token: string) =>
    fetch(origin + path, { headers: { Authorization: `Bearer ${token}` } });

  it.each(PATHS)(
    '%s admits an entitled person who was never removed (the path works)',
    async (path) => {
      const org = randomUUID();
      const ws = await h.workspace({ org });
      const p = person('new', org);
      const user = await signIn[path](p);
      expect(await h.row(ws, p.sub)).toMatchObject({ status: 'ACTIVE', role: 'OWNER' });
      await expect(membership.resolveAndAuthorize(user, ws)).resolves.toBe(ws);
    },
  );

  it.each(PATHS)(
    'removed, then an entitled sign-in through %s: still REVOKED, 403',
    async (path) => {
      const org = randomUUID();
      const ws = await h.workspace({ org });
      const other = await h.workspace();
      const p = person('ada', org);

      // In, by an entitled sign-in; and a member of another workspace as well.
      const before = await signIn['an MCP bearer'](p);
      await h.member(other, p.sub);
      expect(await h.row(ws, p.sub)).toMatchObject({ status: 'ACTIVE', role: 'OWNER' });

      await removal.remove(ws, p.sub);
      const removedAt = (await h.row(ws, p.sub))!.revokedAt;
      expect(removedAt).not.toBeNull();

      // The control plane still lists them (the entitlement answer is unchanged).
      clearOrgEntitlementCacheForTests();
      __resetUserinfoCacheForTests();
      const user = await signIn[path](p);
      expect(user.id).toBe(before.id);

      // Not ACTIVE, not re-created, and the removal's record is untouched.
      expect(await h.row(ws, p.sub)).toEqual({
        status: 'REVOKED',
        role: 'OWNER',
        isDefault: false,
        revokedAt: removedAt,
      });
      await expect(membership.resolveAndAuthorize(user, ws)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect((await get(`/workspaces/${ws}/members`, await session(user))).status).toBe(403);

      // Their other workspace is unaffected.
      expect(await h.row(other, p.sub)).toMatchObject({ status: 'ACTIVE' });
      await expect(membership.resolveAndAuthorize(user, other)).resolves.toBe(other);
      expect((await get(`/workspaces/${other}/members`, await session(user))).status).toBe(200);
    },
  );

  it.each(PATHS)(
    'removed BEFORE their first sign-in, then %s: no ACTIVE row, 403',
    async (path) => {
      const org = randomUUID();
      const ws = await h.workspace({ org });
      const p = person('late', org);
      // The control plane removes a subject this app has never seen.
      await removal.remove(ws, p.sub);
      expect(await h.row(ws, p.sub)).toMatchObject({ status: 'REVOKED', role: 'VIEWER' });

      const user = await signIn[path](p); // identity is admitted; membership is not
      expect(user.keycloakId).toBe(p.sub);
      expect(await h.row(ws, p.sub)).toMatchObject({ status: 'REVOKED', role: 'VIEWER' });
      expect(await activeRows(p.sub)).toBe(0);
      await expect(membership.resolveAndAuthorize(user, ws)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect((await get(`/workspaces/${ws}/members`, await session(user))).status).toBe(403);
      // A second sign-in changes nothing either.
      await signIn[path](p);
      expect(await activeRows(p.sub)).toBe(0);
    },
  );

  it('a SUSPENDED membership is not lifted by a sign-in either', async () => {
    const org = randomUUID();
    const ws = await h.workspace({ org });
    const p = person('paused', org);
    const user = await signIn['an MCP bearer'](p);
    await h.admin.membership.update({
      where: { userKey_workspaceId: { userKey: p.sub, workspaceId: ws } },
      data: { status: MembershipStatus.SUSPENDED },
    });
    clearOrgEntitlementCacheForTests();
    await signIn['the web callback'](p);
    expect(await h.row(ws, p.sub)).toMatchObject({ status: 'SUSPENDED' });
    await expect(membership.resolveAndAuthorize(user, ws)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('a first sign-in that waits behind the removal writes no ACTIVE row', async () => {
    const org = randomUUID();
    const ws = await h.workspace({ org });
    const ada = await h.user('ada');
    // The removal has written its REVOKED row and has not committed yet.
    await whileHolding(
      h.admin,
      (tx) =>
        tx.$executeRaw`
          INSERT INTO "memberships" ("userKey", "workspaceId", "role", "status", "revokedAt")
          VALUES (${ada.keycloakId}, ${ws}, 'VIEWER', 'REVOKED',
                  (clock_timestamp() AT TIME ZONE 'UTC'))`,
      async (removing) => {
        const signingIn = background(
          provisioning.ensureEntitledWorkspace({
            user: ada,
            entitlement: { orgId: org, role: 'owner', entitlements: ['email_ops_access'] },
          }),
        );
        await waitUntilBlockedBy(h.admin, removing.pid);
        await removing.release();
        await expect(signingIn).resolves.toMatchObject({ workspaceId: ws });
      },
    );
    expect(await h.row(ws, ada.keycloakId!)).toMatchObject({ status: 'REVOKED', role: 'VIEWER' });
  });

  // ── the allow-list seed (MembershipService.ensureSeededMembership) ────────

  it('the allow-list seed never re-seats an operator who was removed from the bootstrap workspace', async () => {
    const ws = await h.workspace();
    const operator = await h.user('operator');
    const domain = operator.email.split('@')[1];
    const seeding = new MembershipService(
      prisma,
      new ConfigService({
        EMAIL_OPS_TENANCY_ENABLED: 'true',
        DEFAULT_WORKSPACE_ID: ws,
        EMAIL_OPS_BOOTSTRAP_DOMAINS: domain,
      }),
    );
    const before = process.env.EMAIL_OPS_ACCESS_LIST;
    process.env.EMAIL_OPS_ACCESS_LIST = `${operator.email}:OWNER`;
    __resetAccessListCacheForTests();
    try {
      // Every request runs the seed: with no membership at all it seats them.
      await expect(seeding.resolveAndAuthorize(operator)).resolves.toBe(ws);
      expect(await h.row(ws, operator.keycloakId!)).toMatchObject({
        status: 'ACTIVE',
        role: 'OWNER',
      });

      await removal.remove(ws, operator.keycloakId!);
      // Still allow-listed, still on the operator domain: the REVOKED row stands.
      await expect(seeding.resolveAndAuthorize(operator)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(seeding.resolveAndAuthorize(operator, ws)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(await h.row(ws, operator.keycloakId!)).toMatchObject({ status: 'REVOKED' });
      expect(await activeRows(operator.keycloakId!)).toBe(0);
    } finally {
      process.env.EMAIL_OPS_ACCESS_LIST = before;
      __resetAccessListCacheForTests();
    }
  });

  // ── the self-host local sign-in (BOOTSTRAP_ADMIN_*) ───────────────────────

  it('the local bootstrap sign-in never lifts a REVOKED or SUSPENDED membership', async () => {
    const email = `admin-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`;
    const password = 'correct horse battery staple';
    const ws = randomUUID();
    process.env.BOOTSTRAP_ADMIN_EMAIL = email;
    process.env.BOOTSTRAP_ADMIN_PASSWORD = password;
    process.env.BOOTSTRAP_WORKSPACE_SLUG = `eorem-boot-${ws.slice(0, 13)}`;
    process.env.DEFAULT_WORKSPACE_ID = ws;
    try {
      // First local sign-in: the admin, the workspace and the OWNER row.
      await auth.localLogin(email, password);
      const admin = await h.admin.user.findUniqueOrThrow({ where: { email } });
      expect(await h.row(ws, admin.id)).toMatchObject({ status: 'ACTIVE', role: 'OWNER' });

      // A second owner removes the bootstrap admin on the app's own screen.
      const owner = await h.user('owner2');
      await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
      await expect(workspaces.removeMember(ws, owner, admin.id)).resolves.toBe(true);
      const removedAt = (await h.row(ws, admin.id))!.revokedAt;

      // Signing in again, and a restart (onModuleInit), both leave it REVOKED.
      await expect(auth.localLogin(email, password)).resolves.toHaveProperty('access_token');
      await auth.ensureBootstrapAdmin();
      expect(await h.row(ws, admin.id)).toMatchObject({ status: 'REVOKED', revokedAt: removedAt });
      await expect(membership.resolveAndAuthorize(admin, ws)).rejects.toBeInstanceOf(
        ForbiddenException,
      );

      // The same for an owner's pause.
      await h.admin.membership.update({
        where: { userKey_workspaceId: { userKey: admin.id, workspaceId: ws } },
        data: { status: MembershipStatus.SUSPENDED, revokedAt: null },
      });
      await auth.localLogin(email, password);
      expect(await h.row(ws, admin.id)).toMatchObject({ status: 'SUSPENDED' });

      // An ACTIVE bootstrap admin is still re-asserted as OWNER, as before.
      await h.admin.membership.update({
        where: { userKey_workspaceId: { userKey: admin.id, workspaceId: ws } },
        data: { status: MembershipStatus.ACTIVE, role: WorkspaceRole.MEMBER },
      });
      await auth.localLogin(email, password);
      expect(await h.row(ws, admin.id)).toMatchObject({ status: 'ACTIVE', role: 'OWNER' });
    } finally {
      await h.admin.workspace.deleteMany({ where: { id: ws } });
      for (const name of ENV.slice(5)) delete process.env[name];
    }
  });

  // ── round 2: one person, two membership keys (User.id and the Keycloak subject) ──

  const entitledSignIn = (user: User, org: string) =>
    provisioning.ensureEntitledWorkspace({
      user,
      entitlement: { orgId: org, role: 'owner', entitlements: ['email_ops_access'] },
    });
  const activeUnder = (ws: string, keys: string[]) =>
    h.admin.membership.count({
      where: { workspaceId: ws, userKey: { in: keys }, status: MembershipStatus.ACTIVE },
    });
  const revokedNow = (ws: string, key: string) => (tx: any) =>
    tx.$executeRaw`
      INSERT INTO "memberships" ("userKey", "workspaceId", "role", "status", "revokedAt")
      VALUES (${key}, ${ws}, 'VIEWER', 'REVOKED', (clock_timestamp() AT TIME ZONE 'UTC'))`;

  it.each(PATHS)(
    'a local account removed by its user id, then linked to Keycloak by %s: still removed',
    async (path) => {
      const org = randomUUID();
      const ws = await h.workspace({ org });
      const other = await h.workspace();
      const p = person('linked', org);
      // The account exists locally (no Keycloak subject yet) under the same email.
      const local = await h.user('linked', { local: true, email: p.email });
      await h.member(ws, local.id, WorkspaceRole.ADMIN);
      await h.member(other, local.id);
      await removal.remove(ws, local.id);
      const removedAt = (await h.row(ws, local.id))!.revokedAt;
      expect(removedAt).not.toBeNull();

      // The first Keycloak sign-in links the row (same User, new key) and is entitled.
      const user = await signIn[path](p);
      expect(user).toMatchObject({ id: local.id, keycloakId: p.sub });

      // R1 moves the tombstone to the canonical key without reviving it.
      expect(await h.row(ws, local.id)).toBeNull();
      expect(await activeUnder(ws, [local.id, p.sub])).toBe(0);
      expect(await h.row(ws, p.sub)).toEqual({
        status: 'REVOKED',
        role: 'ADMIN',
        isDefault: false,
        revokedAt: removedAt,
      });
      await expect(membership.resolveAndAuthorize(user, ws)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect((await get(`/workspaces/${ws}/members`, await session(user))).status).toBe(403);
      // A second sign-in changes nothing.
      clearOrgEntitlementCacheForTests();
      __resetUserinfoCacheForTests();
      await signIn[path](p);
      expect(await activeUnder(ws, [local.id, p.sub])).toBe(0);

      // Their other membership moves too, preserving its access and role.
      expect(await h.row(other, local.id)).toBeNull();
      expect(await h.row(other, p.sub)).toMatchObject({
        status: 'ACTIVE',
        role: 'MEMBER',
        revokedAt: null,
      });
    },
  );

  it('a subject tombstone colliding with a local ACTIVE row aborts the whole link', async () => {
    // The mirror: the control plane removed the SUBJECT before this app ever
    // saw it, while the same person holds a membership as a local account.
    const org = randomUUID();
    const ws = await h.workspace({ org });
    const p = person('mirror', org);
    const local = await h.user('mirror', { local: true, email: p.email });
    await h.member(ws, local.id, WorkspaceRole.ADMIN, MembershipStatus.ACTIVE, { isDefault: true });
    await removal.remove(ws, p.sub);
    const removedAt = (await h.row(ws, p.sub))!.revokedAt;
    expect(await h.row(ws, local.id)).toMatchObject({ status: 'ACTIVE' });

    const beforeLocal = await h.row(ws, local.id);
    const beforeSubject = await h.row(ws, p.sub);
    // R1 refuses to merge independently assigned memberships. Carrying the
    // removal and updating the identity must both roll back on this collision.
    await expect(signIn['an MCP bearer'](p)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(
      (await h.admin.user.findUniqueOrThrow({ where: { id: local.id } })).keycloakId,
    ).toBeNull();
    expect(await h.row(ws, local.id)).toEqual(beforeLocal);
    expect(await h.row(ws, p.sub)).toEqual(beforeSubject);
    expect(await h.row(ws, p.sub)).toMatchObject({ status: 'REVOKED', revokedAt: removedAt });
    // R4 remains open: removal by an as-yet-unlinked subject cannot discover
    // this local identity; a failed link must not silently change that identity.
  });

  it('a link collision preserves dated and unknown revocations without partial propagation', async () => {
    const org = randomUUID();
    const [dated, closed, mixed] = [
      await h.workspace({ org }),
      await h.workspace(),
      await h.workspace(),
    ];
    const p = person('closed', org);
    const local = await h.user('closed', { local: true, email: p.email });
    const put = (ws: string, key: string, status: string, at: string | null) =>
      h.admin.$executeRaw`
        INSERT INTO "memberships" ("userKey", "workspaceId", "role", "status", "revokedAt")
        VALUES (${key}, ${ws}, 'MEMBER', ${status}::"MembershipStatus", ${at}::timestamp)`;
    // Removed under both keys at different moments: the later one is the record.
    await put(dated, local.id, 'REVOKED', '2026-03-01 10:00:00');
    await put(dated, p.sub, 'REVOKED', '2026-01-01 10:00:00');
    // A REVOKED row with no moment (closed) beside a paused row under the other key.
    await put(closed, local.id, 'REVOKED', null);
    await put(closed, p.sub, 'SUSPENDED', '2025-01-01 10:00:00');
    // One removal with no moment and one dated: closed wins over the date.
    await put(mixed, local.id, 'REVOKED', null);
    await put(mixed, p.sub, 'REVOKED', '2026-01-01 10:00:00');

    const rows = [dated, closed, mixed].flatMap((ws) =>
      [local.id, p.sub].map((key) => ({ ws, key })),
    );
    const before = await Promise.all(rows.map(({ ws, key }) => h.row(ws, key)));
    await expect(signIn['an MCP bearer'](p)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(
      (await h.admin.user.findUniqueOrThrow({ where: { id: local.id } })).keycloakId,
    ).toBeNull();
    expect(await Promise.all(rows.map(({ ws, key }) => h.row(ws, key)))).toEqual(before);
  });

  it('an entitled sign-in reads EVERY key: REVOKED under the old key refuses the create under the new one', async () => {
    const org = randomUUID();
    const ws = await h.workspace({ org });
    const ada = await h.user('ada'); // linked already: User.id and a Keycloak subject
    await revokedNow(ws, ada.id)(h.admin);
    await expect(entitledSignIn(ada, org)).resolves.toMatchObject({ workspaceId: ws });
    expect(await h.row(ws, ada.keycloakId!)).toBeNull();
    expect(await activeUnder(ws, [ada.id, ada.keycloakId!])).toBe(0);
    await expect(membership.resolveAndAuthorize(ada, ws)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    // The control: the same person with no removal on record is seated.
    const org2 = randomUUID();
    const ws2 = await h.workspace({ org: org2 });
    await entitledSignIn(ada, org2);
    expect(await h.row(ws2, ada.keycloakId!)).toMatchObject({ status: 'ACTIVE', role: 'OWNER' });
  });

  it('a sign-in waits for a removal of the same person that is in flight (User row), then creates nothing', async () => {
    const org = randomUUID();
    const ws = await h.workspace({ org });
    const ada = await h.user('ada');
    await h.member(ws, ada.id); // the row from before the account was linked
    // The removal holds the User row and has not reached the membership rows
    // yet: there is nothing else for the sign-in to wait on.
    await whileHolding(
      h.admin,
      (tx) => tx.$queryRaw`SELECT 1 FROM "users" WHERE "id" = ${ada.id} FOR UPDATE`,
      async (removing) => {
        const signingIn = background(entitledSignIn(ada, org));
        await waitUntilBlockedBy(h.admin, removing.pid);
        await removing.release(
          (tx) => tx.$executeRaw`
            UPDATE "memberships"
            SET "status" = 'REVOKED', "revokedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
            WHERE "workspaceId" = ${ws} AND "userKey" = ${ada.id}`,
        );
        await expect(signingIn).resolves.toMatchObject({ workspaceId: ws });
      },
    );
    expect(await h.row(ws, ada.keycloakId!)).toBeNull();
    expect(await activeUnder(ws, [ada.id, ada.keycloakId!])).toBe(0);
  });

  it('a removal and an entitled sign-in of one person overlap without a deadlock (workspace row first)', async () => {
    const org = randomUUID();
    const ws = await h.workspace({ org });
    const ada = await h.user('ada');
    // A third session holds the User row (shared). The removal stops there,
    // already holding the workspace row; the sign-in's workspace upsert
    // queues behind THAT, instead of taking the workspace row and then
    // waiting for the User row while the removal waits the other way round.
    const [removed, signedIn] = await whileHolding(
      h.admin,
      (tx) => tx.$queryRaw`SELECT 1 FROM "users" WHERE "id" = ${ada.id} FOR KEY SHARE`,
      async (held) => {
        const removing = background(removal.remove(ws, ada.keycloakId!));
        await waitUntilBlockedBy(h.admin, held.pid);
        const signingIn = background(entitledSignIn(ada, org));
        await waitUntilBlockedBy(h.admin, held.pid, 2);
        await held.release();
        return Promise.allSettled([removing, signingIn]);
      },
    );
    expect(removed).toMatchObject({ status: 'fulfilled' });
    expect(signedIn).toMatchObject({ status: 'fulfilled' });
    expect(await h.row(ws, ada.keycloakId!)).toMatchObject({ status: 'REVOKED' });
    expect(await activeUnder(ws, [ada.id, ada.keycloakId!])).toBe(0);
  });

  it('a removal waits for a sign-in of the same person that is in flight, then revokes what it created', async () => {
    const ws = await h.workspace();
    const ada = await h.user('ada');
    // The sign-in holds the User row (shared) and creates the row under the
    // Keycloak subject just before it commits; the removal names the user id.
    await whileHolding(
      h.admin,
      (tx) => tx.$queryRaw`SELECT 1 FROM "users" WHERE "id" = ${ada.id} FOR KEY SHARE`,
      async (signingIn) => {
        const removing = background(removal.remove(ws, ada.id));
        await waitUntilBlockedBy(h.admin, signingIn.pid);
        await signingIn.release(
          (tx) => tx.$executeRaw`
            INSERT INTO "memberships" ("userKey", "workspaceId", "role", "status")
            VALUES (${ada.keycloakId}, ${ws}, 'OWNER', 'ACTIVE')`,
        );
        await expect(removing).resolves.toMatchObject({ removed: true });
      },
    );
    expect(await h.row(ws, ada.keycloakId!)).toMatchObject({ status: 'REVOKED', role: 'OWNER' });
    expect(await h.row(ws, ada.id)).toMatchObject({ status: 'REVOKED' });
  });

  it('the identity link and a removal that overlap neither deadlock nor leave an ACTIVE row', async () => {
    const org = randomUUID();
    const ws = await h.workspace({ org });
    const p = person('race', org);
    const local = await h.user('race', { local: true, email: p.email });
    await h.member(ws, local.id);
    // Hold the membership row: the removal stops with the User row in hand,
    // and the link (User row first, then the membership rows) queues behind it.
    const [removed, linked] = await whileHolding(
      h.admin,
      (tx) => tx.$queryRaw`
        SELECT 1 FROM "memberships" WHERE "workspaceId" = ${ws} AND "userKey" = ${local.id}
        FOR UPDATE`,
      async (held) => {
        const removing = background(removal.remove(ws, local.id));
        await waitUntilBlockedBy(h.admin, held.pid);
        const linking = background(signIn['an MCP bearer'](p));
        await waitUntilBlockedBy(h.admin, held.pid, 2);
        await held.release();
        return Promise.allSettled([removing, linking]);
      },
    );
    expect(removed).toMatchObject({ status: 'fulfilled' });
    expect(linked).toMatchObject({ status: 'fulfilled', value: { keycloakId: p.sub } });
    expect(await h.row(ws, local.id)).toBeNull();
    expect(await h.row(ws, p.sub)).toMatchObject({ status: 'REVOKED' });
    expect(await activeUnder(ws, [local.id, p.sub])).toBe(0);
  });

  it('the allow-list seed and the bootstrap admin read every key too', async () => {
    // The seed: an operator removed as a local account, linked since.
    const ws = await h.workspace();
    const operator = await h.user('operator', { local: true });
    await h.member(ws, operator.id, WorkspaceRole.OWNER);
    await removal.remove(ws, operator.id);
    const sub = `kc-${h.tag}-op-${randomUUID().slice(0, 8)}`;
    const linked = await h.admin.user.update({
      where: { id: operator.id },
      data: { keycloakId: sub },
    });
    const seeding = new MembershipService(
      prisma,
      new ConfigService({
        EMAIL_OPS_TENANCY_ENABLED: 'true',
        DEFAULT_WORKSPACE_ID: ws,
        EMAIL_OPS_BOOTSTRAP_DOMAINS: operator.email.split('@')[1],
      }),
    );
    const before = process.env.EMAIL_OPS_ACCESS_LIST;
    process.env.EMAIL_OPS_ACCESS_LIST = `${operator.email}:OWNER`;
    __resetAccessListCacheForTests();
    try {
      await expect(seeding.resolveAndAuthorize(linked)).rejects.toBeInstanceOf(ForbiddenException);
      expect(await h.row(ws, sub)).toBeNull();
      expect(await activeUnder(ws, [operator.id, sub])).toBe(0);
    } finally {
      process.env.EMAIL_OPS_ACCESS_LIST = before;
      __resetAccessListCacheForTests();
    }

    // The bootstrap admin: removed as the local account, linked since, then a restart.
    const email = `admin-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`;
    const boot = randomUUID();
    process.env.BOOTSTRAP_ADMIN_EMAIL = email;
    process.env.BOOTSTRAP_ADMIN_PASSWORD = 'correct horse battery staple';
    process.env.BOOTSTRAP_WORKSPACE_SLUG = `eorem-boot-${boot.slice(0, 13)}`;
    process.env.DEFAULT_WORKSPACE_ID = boot;
    try {
      await auth.ensureBootstrapAdmin();
      const admin = await h.admin.user.findUniqueOrThrow({ where: { email } });
      expect(await h.row(boot, admin.id)).toMatchObject({ status: 'ACTIVE', role: 'OWNER' });
      await removal.remove(boot, admin.id);
      const adminSub = `kc-${h.tag}-boot-${randomUUID().slice(0, 8)}`;
      await h.admin.user.update({ where: { id: admin.id }, data: { keycloakId: adminSub } });
      await auth.ensureBootstrapAdmin();
      expect(await h.row(boot, adminSub)).toBeNull();
      expect(await activeUnder(boot, [admin.id, adminSub])).toBe(0);
    } finally {
      await h.admin.workspace.deleteMany({ where: { id: boot } });
      for (const name of ENV.slice(5)) delete process.env[name];
    }
  });

  // ── EOREM-6: the token and the session after the removal ──────────────────

  it('the removed member’s token and session reach nothing of that workspace, REST and MCP', async () => {
    const here = await h.workspace();
    const elsewhere = await h.workspace();
    const owner = await h.user('owner');
    const ada = await h.user('ada');
    const key = ada.keycloakId!;
    await h.member(here, owner.keycloakId!, WorkspaceRole.OWNER);
    await h.member(here, key, WorkspaceRole.MEMBER, MembershipStatus.ACTIVE, { isDefault: true });
    await h.member(elsewhere, key);
    const mint = (workspaceId: string) =>
      pats.createPat(ada.id, `cli-${workspaceId.slice(0, 4)}`, {
        scopes: ['mail:read'],
        expiresAt: new Date(Date.now() + 86_400_000),
        workspaceId,
      });
    const tokenHere = (await mint(here)).token;
    const tokenElsewhere = (await mint(elsewhere)).token;
    const adaSession = await session(ada);
    const tools = new EmailOpsTools(
      membership,
      {} as never,
      new AgentsService(prisma),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    // The user object the guard builds for a token bound to `workspaceId`.
    const tokenUser = (workspaceId: string) =>
      ({ ...ada, __patAuth: { id: 'pat', scopes: ['*'], workspaceId } }) as unknown as User;
    const listed = async (token: string) =>
      ((await (await get('/workspaces', token)).json()) as any).workspaces.map(
        (w: { workspace_id: string }) => w.workspace_id,
      );

    // Before: everything works.
    expect((await get(`/workspaces/${here}/members`, adaSession)).status).toBe(200);
    expect((await get(`/workspaces/${here}/members`, tokenHere)).status).toBe(200);
    expect((await get(`/workspaces/${elsewhere}/members`, tokenElsewhere)).status).toBe(200);
    await expect(tools.listAgents(ada, { workspace_id: here })).resolves.toMatchObject({
      count: 0,
    });
    await expect(tools.listAgents(tokenUser(here), {})).resolves.toMatchObject({ count: 0 });

    // The owner removes Ada on the app's own route.
    const removed = await fetch(`${origin}/workspaces/${here}/members/${encodeURIComponent(key)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${await session(owner)}` },
    });
    expect(removed.status).toBe(200);
    expect(await h.row(here, key)).toMatchObject({ status: 'REVOKED' });

    // REST, the session: nothing of the removed workspace, the other one intact.
    expect((await get(`/workspaces/${here}/members`, adaSession)).status).toBe(403);
    expect((await get(`/workspaces/${here}/settings`, adaSession)).status).toBe(403);
    expect((await get(`/workspaces/${elsewhere}/members`, adaSession)).status).toBe(200);
    expect(await listed(adaSession)).toEqual([elsewhere]);
    // REST, the token minted for the removed workspace: revoked, on every route.
    expect((await get(`/workspaces/${here}/members`, tokenHere)).status).toBe(401);
    expect((await get('/workspaces', tokenHere)).status).toBe(401);
    // The token minted for the other workspace still works there, and only there.
    expect((await get(`/workspaces/${elsewhere}/members`, tokenElsewhere)).status).toBe(200);
    expect((await get(`/workspaces/${here}/members`, tokenElsewhere)).status).toBe(403);
    expect(await listed(tokenElsewhere)).toEqual([elsewhere]);

    // MCP tools: the session...
    await expect(tools.listAgents(ada, { workspace_id: here })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(tools.listAgents(ada, { workspace_id: elsewhere })).resolves.toMatchObject({
      count: 0,
    });
    expect((await tools.listMyWorkspaces(ada)).workspaces.map((w) => w.workspace_id)).toEqual([
      elsewhere,
    ]);
    // ...and a token bound to the removed workspace, even if it were still live.
    await expect(tools.listAgents(tokenUser(here), {})).rejects.toBeInstanceOf(ForbiddenException);
    expect((await tools.listMyWorkspaces(tokenUser(here))).workspaces).toEqual([]);

    // Added back by a NEW invitation: the session works again, the old token does not.
    const invite = await workspaces.invite(here, owner, { email: ada.email });
    const accepted = await fetch(`${origin}/invites/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adaSession}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: invite.token }),
    });
    expect(accepted.status).toBe(201);
    expect((await get(`/workspaces/${here}/members`, adaSession)).status).toBe(200);
    expect((await get(`/workspaces/${here}/members`, tokenHere)).status).toBe(401);
  });
});
