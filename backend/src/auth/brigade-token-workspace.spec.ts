import { All, Controller, INestApplication, Req, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { generateKeyPairSync } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { User } from '@prisma/client';
import { AuthService } from './auth.service';
import { BRIGADE_TOKEN_MISSING_WORKSPACE_RESPONSE } from './brigade-token-workspace.exception';
import { NO_WORKSPACE_ACCESS_RESPONSE } from './no-workspace-access.exception';
import { __resetAccessListCacheForTests } from './access-list';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { JwtStrategy } from './strategies/jwt.strategy';
import { PatService } from './pat.service';
import { MembershipService } from '../common/workspace/membership.service';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { PrismaService } from '../prisma/prisma.service';
import { EmailOpsTools } from '../mcp/mcp.tools';

/**
 * EO-BRIGADE-NOCLAIM-1 (CLFT-1217A-326 item 2 / GW-NOWS-PROOF-F419): a token
 * from a Brigade issuer that carries NO workspace claim (workspace_id, else
 * tenant_id) is refused 403 `brigade_token_missing_workspace` before any user
 * lookup, user creation or workspace resolution, whatever
 * EMAIL_OPS_TENANCY_ENABLED says. A Brigade token WITH a claim acts only in
 * the claimed workspace: a different requested workspace is refused, an absent
 * request uses the claim (never DEFAULT_WORKSPACE_ID, never the caller's own
 * default), and membership in the claimed workspace is still checked. Keycloak
 * sessions (non-Brigade issuers) are untouched.
 *
 * All tokens are signed with a locally generated RSA key and validated
 * against a locally stubbed JWKS (the jwks-rsa mock): no real key, no
 * network. The Prisma layer is a fake with call spies: "zero user rows and
 * zero membership rows created" is proven by the fake's create/upsert never
 * running and its stores staying empty.
 */

const BRIGADE_ISSUER = 'https://brigade.example.test';
const WS_A = '0190a000-7e57-7000-8000-00000000aaaa';
const WS_B = '0190a000-7e57-7000-8000-00000000bbbb';
const WS_BOOT = '0190a000-7e57-7000-8000-00000000e001';

let jwksPublicKey = '';

jest.mock('jwks-rsa', () => ({
  __esModule: true,
  default: jest.fn(() => ({
    getSigningKey: (_kid: string, callback: (error: Error | null, key?: any) => void) =>
      callback(null, { getPublicKey: () => jwksPublicKey }),
  })),
}));

const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
jwksPublicKey = keyPair.publicKey.export({ format: 'pem', type: 'spki' }).toString();

// AuthService.brigadeTrustedIssuers() reads process.env PER CALL (JwtStrategy
// reads the same value from ConfigService at construction): pin it to the
// synthetic issuer for this whole file, restored on teardown.
const prevBrigadeIssuersEnv = process.env.BRIGADE_TRUSTED_ISSUERS;
const prevAccessListEnv = process.env.EMAIL_OPS_ACCESS_LIST;
process.env.BRIGADE_TRUSTED_ISSUERS = BRIGADE_ISSUER;
delete process.env.EMAIL_OPS_ACCESS_LIST;
afterAll(() => {
  if (prevBrigadeIssuersEnv === undefined) delete process.env.BRIGADE_TRUSTED_ISSUERS;
  else process.env.BRIGADE_TRUSTED_ISSUERS = prevBrigadeIssuersEnv;
  if (prevAccessListEnv === undefined) delete process.env.EMAIL_OPS_ACCESS_LIST;
  else process.env.EMAIL_OPS_ACCESS_LIST = prevAccessListEnv;
});

/** The Brigade MCP gateway shape (iss, aud=email-ops, sub=email, act.client_id=brigade). */
function signBrigadeToken(claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      iss: BRIGADE_ISSUER,
      aud: 'email-ops',
      sub: 'caller@example.com',
      act: { sub: 'caller@example.com', client_id: 'brigade' },
      iat: now - 10,
      exp: now + 300,
      ...claims,
    },
    keyPair.privateKey,
    { algorithm: 'RS256', keyid: 'synthetic-brigade-key' },
  );
}

type FakeDb = {
  prisma: PrismaService;
  users: any[];
  memberships: any[];
};

function makeFakeDb(): FakeDb {
  const users: any[] = [];
  const memberships: any[] = [];
  const prisma = {
    user: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.id !== undefined) return users.find((u) => u.id === where.id) ?? null;
        if (where.keycloakId !== undefined)
          return users.find((u) => u.keycloakId === where.keycloakId) ?? null;
        if (where.email !== undefined)
          return users.find((u) => u.email === where.email) ?? null;
        return null;
      }),
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `u-${users.length + 1}`, isActive: true, keycloakId: null, ...data };
        users.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = users.find((u) => u.id === where.id);
        Object.assign(row ?? {}, data);
        return row;
      }),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    membership: {
      findUnique: jest.fn(async ({ where }: any) => {
        const k = where.userKey_workspaceId;
        return memberships.find((m) => m.userKey === k.userKey && m.workspaceId === k.workspaceId) ?? null;
      }),
      findFirst: jest.fn(async ({ where }: any) =>
        memberships.find((m) => m.userKey === where.userKey) ?? null,
      ),
      findMany: jest.fn(async ({ where }: any) =>
        memberships.filter(
          (m) => m.userKey === where.userKey && (!where.status || m.status === where.status),
        ),
      ),
      create: jest.fn(async ({ data }: any) => {
        memberships.push(data);
        return data;
      }),
      upsert: jest.fn(async ({ where, create }: any) => {
        const k = where.userKey_workspaceId;
        let row = memberships.find((m) => m.userKey === k.userKey && m.workspaceId === k.workspaceId);
        if (!row) {
          row = { ...k, ...create };
          memberships.push(row);
        }
        return row;
      }),
    },
    workspace: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === WS_A || where.id === WS_B || where.id === WS_BOOT
          ? { id: where.id, status: 'active', opsCenterOrgId: null }
          : null,
      ),
    },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  } as unknown as PrismaService;
  return { prisma, users, memberships };
}

function makeConfig(values: Record<string, string | undefined>): ConfigService {
  return {
    get: <T>(key: string, fallback?: T) => (values[key] ?? fallback) as T | undefined,
  } as unknown as ConfigService;
}

function brigadeUser(userKey: string, extra: Record<string, unknown> = {}): User {
  return {
    id: 'u-brigade',
    email: 'caller@example.com',
    username: 'caller@example.com',
    firstName: '',
    lastName: '',
    keycloakId: userKey,
    isActive: true,
    ...extra,
  } as User;
}

// ── (1) The refusal lives in AuthService.validateJwtPayload: before any user
// lookup / creation / workspace resolution, on every route, both flag states.

describe('EO-BRIGADE-NOCLAIM-1 AuthService.validateJwtPayload workspace-claim gate', () => {
  const prevIssuers = process.env.BRIGADE_TRUSTED_ISSUERS;
  const prevTenancy = process.env.EMAIL_OPS_TENANCY_ENABLED;
  const prevAccess = process.env.EMAIL_OPS_ACCESS_LIST;

  beforeEach(() => {
    process.env.BRIGADE_TRUSTED_ISSUERS = BRIGADE_ISSUER;
    delete process.env.EMAIL_OPS_ACCESS_LIST;
  });

  afterAll(() => {
    if (prevIssuers === undefined) delete process.env.BRIGADE_TRUSTED_ISSUERS;
    else process.env.BRIGADE_TRUSTED_ISSUERS = prevIssuers;
    if (prevTenancy === undefined) delete process.env.EMAIL_OPS_TENANCY_ENABLED;
    else process.env.EMAIL_OPS_TENANCY_ENABLED = prevTenancy;
    if (prevAccess === undefined) delete process.env.EMAIL_OPS_ACCESS_LIST;
    else process.env.EMAIL_OPS_ACCESS_LIST = prevAccess;
  });

  it.each([
    ['ON', 'true'],
    ['OFF', 'false'],
  ])('refuses a Brigade token with NO workspace claim (tenancy %s): 403, zero user lookups, zero rows', async (_label, flag) => {
    process.env.EMAIL_OPS_TENANCY_ENABLED = flag;
    const { prisma, users, memberships } = makeFakeDb();
    const service = new AuthService({} as any, prisma);

    await expect(
      service.validateJwtPayload({
        iss: BRIGADE_ISSUER,
        aud: 'email-ops',
        sub: 'caller@example.com',
        act: { sub: 'caller@example.com', client_id: 'brigade' },
      }),
    ).rejects.toMatchObject({
      status: 403,
      response: BRIGADE_TOKEN_MISSING_WORKSPACE_RESPONSE,
    });
    expect((BRIGADE_TOKEN_MISSING_WORKSPACE_RESPONSE as { error: string }).error).toBe(
      'brigade_token_missing_workspace',
    );

    // Refused BEFORE any user lookup, user creation or workspace resolution.
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.membership.create).not.toHaveBeenCalled();
    expect(prisma.membership.upsert).not.toHaveBeenCalled();
    expect(users).toEqual([]);
    expect(memberships).toEqual([]);
  });

  it('refuses the same token when the issuer carries a trailing slash (normalization)', async () => {
    const { prisma } = makeFakeDb();
    const service = new AuthService({} as any, prisma);
    await expect(
      service.validateJwtPayload({ iss: `${BRIGADE_ISSUER}/`, sub: 'caller@example.com' }),
    ).rejects.toMatchObject({
      status: 403,
      response: { error: 'brigade_token_missing_workspace' },
    });
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('refuses a workspace_id claim that is empty/whitespace', async () => {
    const { prisma } = makeFakeDb();
    const service = new AuthService({} as any, prisma);
    await expect(
      service.validateJwtPayload({ iss: BRIGADE_ISSUER, sub: 'caller@example.com', workspace_id: '  ' }),
    ).rejects.toMatchObject({
      status: 403,
      response: { error: 'brigade_token_missing_workspace' },
    });
  });

  it('accepts a Brigade token claiming workspace_id (control) and resolves the user', async () => {
    const { prisma, users } = makeFakeDb();
    users.push({
      id: 'u-1',
      email: 'caller@example.com',
      username: 'caller',
      firstName: '',
      lastName: '',
      keycloakId: 'kc-brigade-1',
      isActive: true,
    });
    const service = new AuthService({} as any, prisma);
    const user = await service.validateJwtPayload({
      iss: BRIGADE_ISSUER,
      sub: 'kc-brigade-1',
      workspace_id: WS_A,
    });
    expect(user.id).toBe('u-1');
    expect(prisma.membership.create).not.toHaveBeenCalled();
  });

  it('accepts a Brigade token claiming only tenant_id (the suite fallback claim)', async () => {
    const { prisma, users } = makeFakeDb();
    users.push({
      id: 'u-1',
      email: 'caller@example.com',
      username: 'caller',
      firstName: '',
      lastName: '',
      keycloakId: 'kc-brigade-2',
      isActive: true,
    });
    const service = new AuthService({} as any, prisma);
    const user = await service.validateJwtPayload({
      iss: BRIGADE_ISSUER,
      sub: 'kc-brigade-2',
      tenant_id: WS_A,
    });
    expect(user.id).toBe('u-1');
  });

  it('does NOT refuse a Keycloak-session-shaped (realm) token with no claim (item 3)', async () => {
    const { prisma, users } = makeFakeDb();
    users.push({
      id: 'u-1',
      email: 'person@example.test',
      username: 'person',
      firstName: '',
      lastName: '',
      keycloakId: 'kc-1',
      isActive: true,
    });
    const service = new AuthService({} as any, prisma);
    const user = await service.validateJwtPayload({
      iss: 'https://auth.example.test/realms/uchub',
      sub: 'kc-1',
      email: 'person@example.test',
      email_verified: true,
    });
    expect(user.id).toBe('u-1');
  });
});

// ── (2) The MCP resolve seam: the token claim binds; a different requested
// workspace is refused even with membership there; absent request → the claim,
// never the bootstrap default, never the caller's own default. Flag-independent.

describe('EO-BRIGADE-NOCLAIM-1 MembershipService.resolveAndAuthorize claim binding', () => {
  function makeMembership(tenancy: boolean): { svc: MembershipService; db: FakeDb } {
    const db = makeFakeDb();
    const svc = new MembershipService(
      db.prisma,
      makeConfig({
        EMAIL_OPS_TENANCY_ENABLED: tenancy ? 'true' : 'false',
        DEFAULT_WORKSPACE_ID: WS_BOOT,
      }),
    );
    return { svc, db };
  }

  const memberRows = (db: FakeDb, workspaceIds: string[]) => {
    for (const workspaceId of workspaceIds) {
      db.memberships.push({
        userKey: 'kc-brigade-1',
        workspaceId,
        status: 'ACTIVE',
        role: 'MEMBER',
        isDefault: workspaceIds[0] === workspaceId,
      });
    }
  };

  it.each([
    ['ON', true],
    ['OFF', false],
  ])('no requested workspace uses the CLAIM, never the bootstrap default (tenancy %s)', async (_label, tenancy) => {
    const { svc, db } = makeMembership(tenancy);
    memberRows(db, [WS_A]);
    const user = brigadeUser('kc-brigade-1', { __brigadeWorkspaceClaim: WS_A });
    await expect(svc.resolveAndAuthorize(user, null)).resolves.toBe(WS_A);
    await expect(svc.resolveAndAuthorize(user, undefined)).resolves.toBe(WS_A);
  });

  it.each([
    ['ON', true],
    ['OFF', false],
  ])('a different requested workspace is refused 403 even when the user IS a member of it (tenancy %s)', async (_label, tenancy) => {
    const { svc, db } = makeMembership(tenancy);
    memberRows(db, [WS_A, WS_B]);
    const user = brigadeUser('kc-brigade-1', { __brigadeWorkspaceClaim: WS_A });
    await expect(svc.resolveAndAuthorize(user, WS_B)).rejects.toThrow('bound to another workspace');
  });

  it('the same workspace as the claim is accepted (control)', async () => {
    const { svc, db } = makeMembership(true);
    memberRows(db, [WS_A]);
    const user = brigadeUser('kc-brigade-1', { __brigadeWorkspaceClaim: WS_A });
    await expect(svc.resolveAndAuthorize(user, WS_A)).resolves.toBe(WS_A);
  });

  it.each([
    ['ON', true],
    ['OFF', false],
  ])('a claim for a workspace the user is NOT a member of is still refused 403 (tenancy %s)', async (_label, tenancy) => {
    const { svc, db } = makeMembership(tenancy);
    memberRows(db, [WS_B]);
    const user = brigadeUser('kc-brigade-1', { __brigadeWorkspaceClaim: WS_A });
    await expect(svc.resolveAndAuthorize(user, null)).rejects.toThrow(
      'Not a member of the requested workspace.',
    );
  });

  it('a non-Brigade user (no __brigadeWorkspaceClaim) keeps today’s behavior exactly', async () => {
    const off = makeMembership(false);
    const plainOff = brigadeUser('kc-plain');
    // Tenancy OFF, no requested: the bootstrap fallback, unchanged.
    await expect(off.svc.resolveAndAuthorize(plainOff, null)).resolves.toBe(WS_BOOT);

    const on = makeMembership(true);
    memberRows(on.db, [WS_B]);
    const plainOn = brigadeUser('kc-brigade-1');
    // Tenancy ON, no requested: the caller’s own default membership, unchanged.
    await expect(on.svc.resolveAndAuthorize(plainOn, null)).resolves.toBe(WS_B);
  });
});

// ── The MCP tools (mcp.tools.ts resolve helper + the folder write) go through
// the SAME binding: a tool argument workspace_id cannot steer a Brigade token.

describe('EO-BRIGADE-NOCLAIM-1 MCP tools bind to the token claim', () => {
  function makeTools(tenancy: boolean, memberOfWorkspaces: string[]) {
    const db = makeFakeDb();
    for (const workspaceId of memberOfWorkspaces) {
      db.memberships.push({
        userKey: 'kc-brigade-1',
        workspaceId,
        status: 'ACTIVE',
        role: 'MEMBER',
        isDefault: memberOfWorkspaces[0] === workspaceId,
      });
    }
    const membership = new MembershipService(
      db.prisma,
      makeConfig({
        EMAIL_OPS_TENANCY_ENABLED: tenancy ? 'true' : 'false',
        DEFAULT_WORKSPACE_ID: WS_BOOT,
      }),
    );
    const email = {
      listAggregateInbox: jest.fn().mockResolvedValue([]),
      createMailboxFolder: jest.fn().mockResolvedValue({ id: 'folder-1' }),
    };
    const tools = new EmailOpsTools(
      membership,
      email as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const user = brigadeUser('kc-brigade-1', {
      __workspaceClaim: WS_A,
      __brigadeWorkspaceClaim: WS_A,
      __ucUid: 'kc-brigade-1',
    });
    return { tools, email, user };
  }

  it.each([
    ['ON', true],
    ['OFF', false],
  ])('list_threads with no workspace_id reads the CLAIMED workspace (tenancy %s)', async (_label, tenancy) => {
    const { tools, email, user } = makeTools(tenancy, [WS_A]);
    const result = await tools.listThreads(user, {});
    expect(result.count).toBe(0);
    expect(email.listAggregateInbox).toHaveBeenCalledWith(WS_A, 'kc-brigade-1', 'inbox', undefined, null, undefined);
  });

  it.each([
    ['ON', true],
    ['OFF', false],
  ])('list_threads with a different args.workspace_id is refused even with membership there (tenancy %s)', async (_label, tenancy) => {
    const { tools, email, user } = makeTools(tenancy, [WS_A, WS_B]);
    await expect(tools.listThreads(user, { workspace_id: WS_B })).rejects.toThrow(
      'bound to another workspace',
    );
    expect(email.listAggregateInbox).not.toHaveBeenCalled();
  });

  it.each([
    ['ON', true],
    ['OFF', false],
  ])('create_folder with a different args.workspace_id is refused before any write (tenancy %s)', async (_label, tenancy) => {
    const { tools, email, user } = makeTools(tenancy, [WS_A, WS_B]);
    await expect(
      tools.createFolder(user, { workspace_id: WS_B, mailbox_id: 'mb-1', name: 'x' }),
    ).rejects.toThrow('bound to another workspace');
    expect(email.createMailboxFolder).not.toHaveBeenCalled();
  });

  it('create_folder in the claimed workspace works (control) and is bound to the claim', async () => {
    const { tools, email, user } = makeTools(true, [WS_A]);
    await expect(
      tools.createFolder(user, { mailbox_id: 'mb-1', name: 'x' }),
    ).resolves.toEqual({ id: 'folder-1', created: true });
    expect(email.createMailboxFolder).toHaveBeenCalledWith(WS_A, 'kc-brigade-1', 'mb-1', 'x', null);
  });

  it('a claim naming a workspace the caller is not a member of is refused (no read, no write)', async () => {
    const { tools, email, user } = makeTools(true, [WS_B]);
    await expect(tools.listThreads(user, {})).rejects.toThrow();
    await expect(
      tools.createFolder(user, { mailbox_id: 'mb-1', name: 'x' }),
    ).rejects.toThrow();
    expect(email.listAggregateInbox).not.toHaveBeenCalled();
    expect(email.createMailboxFolder).not.toHaveBeenCalled();
  });
});

// ── JwtStrategy wiring: the Brigade claim is tagged so the seam can bind.

describe('EO-BRIGADE-NOCLAIM-1 JwtStrategy claim tagging', () => {
  function makeStrategy(user: any) {
    const strategy = Object.create(JwtStrategy.prototype) as any;
    strategy.authService = { validateJwtPayload: jest.fn().mockResolvedValue(user) };
    strategy.brigadeTrustedIssuers = new Set<string>([BRIGADE_ISSUER]);
    strategy.brigadeExpectedAudience = 'email-ops';
    strategy.logger = { warn: jest.fn(), log: jest.fn() };
    return strategy as JwtStrategy;
  }

  it('tags a Brigade token claim as __brigadeWorkspaceClaim', async () => {
    const strategy = makeStrategy({ id: 'u-1', keycloakId: 'kc-1' });
    const validated: any = await (strategy as any).validate({
      iss: BRIGADE_ISSUER,
      aud: 'email-ops',
      sub: 'kc-1',
      workspace_id: WS_A,
    });
    expect(validated.__brigadeWorkspaceClaim).toBe(WS_A);
  });

  it('leaves __brigadeWorkspaceClaim null for a local session token with a lookalike claim', async () => {
    const strategy = makeStrategy({ id: 'u-1', keycloakId: null });
    const validated: any = await (strategy as any).validate({
      sub: 'u-1',
      workspace_id: WS_A,
    });
    expect(validated.__workspaceClaim).toBe(WS_A);
    expect(validated.__brigadeWorkspaceClaim).toBeNull();
  });
});

// ── REVIEW round 1 (FINISHER-426): the Customer-Ops federation actor through
// the real path: JwtStrategy.validate -> AuthService.validateJwtPayload (the
// synthetic federation principal) -> MembershipService.resolveAndAuthorize
// (claim binding + the AUD-EO-5 ensureCustomerOpsPrincipal declaration).

describe('EO-BRIGADE-NOCLAIM-1 Customer-Ops federation actor through the real path', () => {
  const REALM_ISSUER = 'https://auth.example.test/realms/uchub';
  const ORG_1 = 'org-aaaaaaaa-0000-4000-8000-000000000001';
  const prevFederationActors = process.env.EMAIL_OPS_FEDERATION_ACTORS;

  beforeEach(() => {
    process.env.EMAIL_OPS_FEDERATION_ACTORS = 'customer-ops';
  });

  afterAll(() => {
    if (prevFederationActors === undefined) delete process.env.EMAIL_OPS_FEDERATION_ACTORS;
    else process.env.EMAIL_OPS_FEDERATION_ACTORS = prevFederationActors;
  });

  /** SERVICE-caller Brigade shape: RFC-8693 act.client_id, no human identity. */
  function signCustomerOpsToken(claims: Record<string, unknown> = {}): string {
    return signBrigadeToken({
      sub: 'svc-customer-ops',
      act: { sub: 'svc-customer-ops', client_id: 'customer-ops' },
      org_id: ORG_1,
      ...claims,
    });
  }

  function customerOpsStack() {
    const db = makeFakeDb();
    // WS_A is the workspace mapped to the token's Ops-Center org (AUD-EO-5).
    (db.prisma.workspace.findUnique as jest.Mock).mockImplementation(async ({ where }: any) =>
      where.id === WS_A ? { id: WS_A, status: 'active', opsCenterOrgId: ORG_1 } : null,
    );
    const strategy = Object.create(JwtStrategy.prototype) as any;
    strategy.authService = new AuthService({} as any, db.prisma);
    strategy.brigadeTrustedIssuers = new Set<string>([BRIGADE_ISSUER]);
    strategy.brigadeExpectedAudience = 'email-ops';
    strategy.logger = { warn: jest.fn(), log: jest.fn() };
    const membership = new MembershipService(
      db.prisma,
      makeConfig({
        EMAIL_OPS_TENANCY_ENABLED: 'true',
        DEFAULT_WORKSPACE_ID: WS_BOOT,
        EMAIL_OPS_FEDERATION_ACTORS: 'customer-ops',
      }),
    );
    return { db, strategy: strategy as JwtStrategy, membership };
  }

  it('WITH a claim: no-target and ws-A targets both resolve ws-A; the declaration writes federation:customer-ops with no pre-existing row (tenancy ON)', async () => {
    const { db, strategy, membership } = customerOpsStack();
    const token = signCustomerOpsToken({ workspace_id: WS_A });
    const principal: any = await (strategy as any).validate(jwt.decode(token));

    expect(principal.id).toBe('federation:customer-ops');
    expect(principal.__isFederationActor).toBe(true);
    expect(principal.__isFederationAuth).toBe(true);
    expect(principal.__brigadeWorkspaceClaim).toBe(WS_A);
    expect(principal.__orgClaim).toBe(ORG_1);
    expect(db.memberships).toEqual([]); // no pre-existing Membership row needed

    await expect(membership.resolveAndAuthorize(principal, null)).resolves.toBe(WS_A);
    await expect(membership.resolveAndAuthorize(principal, WS_A)).resolves.toBe(WS_A);

    // ensureCustomerOpsPrincipal declared the membership, once (idempotent).
    expect(db.prisma.membership.upsert).toHaveBeenCalledTimes(1);
    expect(db.memberships).toEqual([
      expect.objectContaining({
        userKey: 'federation:customer-ops',
        workspaceId: WS_A,
        role: 'MEMBER',
        status: 'ACTIVE',
      }),
    ]);
  });

  it('WITHOUT a claim: refused 403 brigade_token_missing_workspace before any membership write', async () => {
    const { db, strategy } = customerOpsStack();
    const token = signCustomerOpsToken(); // no workspace_id, no tenant_id
    await expect((strategy as any).validate(jwt.decode(token))).rejects.toMatchObject({
      status: 403,
      response: { error: 'brigade_token_missing_workspace' },
    });
    expect(db.prisma.membership.upsert).not.toHaveBeenCalled();
    expect(db.prisma.membership.create).not.toHaveBeenCalled();
    expect(db.memberships).toEqual([]);
    expect(db.users).toEqual([]);
  });
});

// ── REVIEW round 1 (FINISHER-426): no stale Brigade marker on a reused user
// object. The SAME object validated from a Brigade token claiming ws-A, then
// from a Keycloak realm session token, ends with __brigadeWorkspaceClaim null,
// so the seam no longer binds and main's target resolution stands.

describe('EO-BRIGADE-NOCLAIM-1 no stale __brigadeWorkspaceClaim after a realm session', () => {
  const REALM_ISSUER = 'https://auth.example.test/realms/uchub';

  it('a realm session validated after a Brigade token clears the marker and ws-B resolves', async () => {
    const user: any = brigadeUser('kc-shared-1');
    const strategy = Object.create(JwtStrategy.prototype) as any;
    strategy.authService = { validateJwtPayload: jest.fn().mockResolvedValue(user) };
    strategy.brigadeTrustedIssuers = new Set<string>([BRIGADE_ISSUER]);
    strategy.brigadeExpectedAudience = 'email-ops';
    strategy.realmIssuer = REALM_ISSUER;
    strategy.keycloakExpectedAudiences = new Set<string>(['email-ops']);
    strategy.keycloakEnforceAudience = false;
    strategy.logger = { warn: jest.fn(), log: jest.fn() };

    const now = Math.floor(Date.now() / 1000);
    await (strategy as any).validate(
      jwt.decode(signBrigadeToken({ workspace_id: WS_A, iat: now - 10, exp: now + 300 })),
    );
    expect(user.__brigadeWorkspaceClaim).toBe(WS_A);

    await (strategy as any).validate(
      jwt.decode(
        jwt.sign(
          {
            iss: REALM_ISSUER,
            sub: 'kc-shared-1',
            email: 'person@example.test',
            email_verified: true,
            iat: now - 10,
            exp: now + 300,
          },
          keyPair.privateKey,
          { algorithm: 'RS256', keyid: 'synthetic-realm-key' },
        ),
      ),
    );
    expect(user.__brigadeWorkspaceClaim).toBeNull();

    const db = makeFakeDb();
    db.memberships.push({
      userKey: 'kc-shared-1',
      workspaceId: WS_B,
      status: 'ACTIVE',
      role: 'MEMBER',
      isDefault: true,
    });
    const membership = new MembershipService(
      db.prisma,
      makeConfig({ EMAIL_OPS_TENANCY_ENABLED: 'true', DEFAULT_WORKSPACE_ID: WS_BOOT }),
    );
    await expect(membership.resolveAndAuthorize(user, WS_B)).resolves.toBe(WS_B);
  });
});

// ── (1) end-to-end over HTTP: real guard + strategy + AuthService with the
// local RSA key and stubbed JWKS. Every route, both flag states, zero rows.

@Controller('rest-probe')
class RestProbeController {
  @All()
  @UseGuards(JwtAuthGuard, WorkspaceMembershipGuard)
  handle(@Req() request: any) {
    return { ok: Boolean(request.user), workspaceId: request.workspaceId ?? null };
  }
}

@Controller('mcp')
class McpProbeController {
  @All()
  @UseGuards(JwtAuthGuard)
  handle(@Req() request: any) {
    return { ok: Boolean(request.user) };
  }
}

type HttpResult = { status: number; body: any };

describe('EO-BRIGADE-NOCLAIM-1 over HTTP (local RSA key + stubbed JWKS)', () => {
  let app: INestApplication;
  let baseUrl = '';
  let db: FakeDb;
  const tenancy = { value: 'false' };

  async function httpRequest(path: string, bearer?: string, headers: Record<string, string> = {}): Promise<HttpResult> {
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'GET',
      headers: bearer ? { Authorization: `Bearer ${bearer}`, ...headers } : headers,
    });
    const text = await response.text();
    let body: any;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    return { status: response.status, body };
  }

  async function boot(): Promise<void> {
    if (app) await app.close();
    db = makeFakeDb();
    db.users.push({
      id: 'u-1',
      email: 'caller@example.com',
      username: 'caller',
      firstName: '',
      lastName: '',
      keycloakId: 'caller@example.com',
      isActive: true,
    });
    const configValues: Record<string, string | undefined> = {
      JWT_SECRET: 'synthetic-local-secret-for-brigade-tests',
      BRIGADE_TRUSTED_ISSUERS: BRIGADE_ISSUER,
      BRIGADE_EXPECTED_AUDIENCE: 'email-ops',
      DEFAULT_WORKSPACE_ID: WS_BOOT,
      EMAIL_OPS_TENANCY_ENABLED: tenancy.value,
    };
    const config = makeConfig(configValues);
    const module = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
      controllers: [RestProbeController, McpProbeController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        WorkspaceMembershipGuard,
        { provide: AuthService, useValue: new AuthService({} as any, db.prisma) },
        { provide: PatService, useValue: { resolvePatRecord: jest.fn(async () => null) } },
        { provide: MembershipService, useValue: new MembershipService(db.prisma, config) },
        { provide: ConfigService, useValue: config },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1');
    await app.init();
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  }

  beforeAll(async () => {
    delete process.env.BOOTSTRAP_ADMIN_EMAIL;
    delete process.env.BOOTSTRAP_ADMIN_PASSWORD;
    delete process.env.EMAIL_OPS_ACCESS_LIST;
  });

  afterAll(async () => {
    await app?.close();
  });

  it.each([
    ['ON', 'true'],
    ['OFF', 'false'],
  ])('no-claim Brigade token: 403 brigade_token_missing_workspace on REST and MCP, zero rows (tenancy %s)', async (_label, flag) => {
    tenancy.value = flag;
    await boot();
    const token = signBrigadeToken();

    for (const [path, headers] of [
      ['/api/v1/rest-probe', {}],
      ['/api/v1/mcp', { 'Content-Type': 'application/json' }],
    ] as const) {
      const response = await httpRequest(path, token, headers);
      expect(response.status).toBe(403);
      expect(response.body.error).toBe('brigade_token_missing_workspace');
    }

    // Zero user rows and zero membership rows created; no lookup even.
    expect((db.prisma.user.create as jest.Mock)).not.toHaveBeenCalled();
    expect((db.prisma.membership.create as jest.Mock)).not.toHaveBeenCalled();
    expect((db.prisma.membership.upsert as jest.Mock)).not.toHaveBeenCalled();
    expect(db.users).toHaveLength(1); // only the seeded fixture row
    expect(db.memberships).toEqual([]);
  });

  it.each([
    ['ON', 'true'],
    ['OFF', 'false'],
  ])('claimed workspace member: request works in the CLAIMED workspace (control, tenancy %s)', async (_label, flag) => {
    tenancy.value = flag;
    await boot();
    db.memberships.push({
      userKey: 'caller@example.com',
      workspaceId: WS_A,
      status: 'ACTIVE',
      role: 'MEMBER',
      isDefault: true,
    });
    const token = signBrigadeToken({ workspace_id: WS_A });
    const response = await httpRequest('/api/v1/rest-probe', token);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, workspaceId: WS_A });
  });

  it('claimed ws-A with an X-Workspace-Id: ws-B header is refused 403 even with membership in ws-B', async () => {
    tenancy.value = 'true';
    await boot();
    for (const [workspaceId, isDefault] of [
      [WS_A, true],
      [WS_B, false],
    ] as const) {
      db.memberships.push({
        userKey: 'caller@example.com',
        workspaceId,
        status: 'ACTIVE',
        role: 'MEMBER',
        isDefault,
      });
    }
    const token = signBrigadeToken({ workspace_id: WS_A });
    const response = await httpRequest('/api/v1/rest-probe', token, { 'X-Workspace-Id': WS_B });
    expect(response.status).toBe(403);
  });

  it('claimed workspace the user is NOT a member of is refused 403', async () => {
    tenancy.value = 'true';
    await boot();
    db.memberships.push({
      userKey: 'caller@example.com',
      workspaceId: WS_B,
      status: 'ACTIVE',
      role: 'MEMBER',
      isDefault: true,
    });
    const token = signBrigadeToken({ workspace_id: WS_A });
    const response = await httpRequest('/api/v1/rest-probe', token);
    expect(response.status).toBe(403);
  });
});

// ── EO-BRIGADE-NOCLAIM-2 (CLFT-1217A-335, mirrors Project-Ops #287 and
// Customer-Ops #167): a Brigade HUMAN token (trusted issuer, workspace claim,
// NOT a federation actor) resolves an EXISTING ACTIVE user READ-ONLY (by
// keycloakId = sub; by exact email only when that row is already linked to the
// same sub) and writes NOTHING: no create, link, update, lastLoginAt, avatar,
// username sync or seeding. No user = 403 no_workspace_access with zero rows,
// whatever EMAIL_OPS_ACCESS_LIST / EMAIL_OPS_BOOTSTRAP_DOMAINS say. In
// MembershipService a Brigade-bound human is membership-checked whatever
// EMAIL_OPS_TENANCY_ENABLED says - including a claim equal to the bootstrap id
// - and is never JIT-seeded. Federation ACTORS and Keycloak sessions are
// unchanged.

describe('EO-BRIGADE-NOCLAIM-2 Brigade human tokens are read-only and membership-checked whatever the flag', () => {
  const REALM_ISSUER = 'https://auth.example.test/realms/uchub';
  const prevTenancy = process.env.EMAIL_OPS_TENANCY_ENABLED;
  const prevAccess = process.env.EMAIL_OPS_ACCESS_LIST;
  const prevBootstrapDomains = process.env.EMAIL_OPS_BOOTSTRAP_DOMAINS;
  const prevFederationActors = process.env.EMAIL_OPS_FEDERATION_ACTORS;

  afterEach(() => {
    delete process.env.EMAIL_OPS_TENANCY_ENABLED;
    delete process.env.EMAIL_OPS_ACCESS_LIST;
    delete process.env.EMAIL_OPS_BOOTSTRAP_DOMAINS;
    delete process.env.EMAIL_OPS_FEDERATION_ACTORS;
    __resetAccessListCacheForTests();
  });

  afterAll(() => {
    if (prevTenancy === undefined) delete process.env.EMAIL_OPS_TENANCY_ENABLED;
    else process.env.EMAIL_OPS_TENANCY_ENABLED = prevTenancy;
    if (prevAccess === undefined) delete process.env.EMAIL_OPS_ACCESS_LIST;
    else process.env.EMAIL_OPS_ACCESS_LIST = prevAccess;
    if (prevBootstrapDomains === undefined) delete process.env.EMAIL_OPS_BOOTSTRAP_DOMAINS;
    else process.env.EMAIL_OPS_BOOTSTRAP_DOMAINS = prevBootstrapDomains;
    if (prevFederationActors === undefined) delete process.env.EMAIL_OPS_FEDERATION_ACTORS;
    else process.env.EMAIL_OPS_FEDERATION_ACTORS = prevFederationActors;
  });

  /** Strategy + AuthService + MembershipService over the one fake db. */
  function brigadeStack(tenancy: boolean) {
    const db = makeFakeDb();
    const strategy = Object.create(JwtStrategy.prototype) as any;
    strategy.authService = new AuthService({} as any, db.prisma);
    strategy.brigadeTrustedIssuers = new Set<string>([BRIGADE_ISSUER]);
    strategy.brigadeExpectedAudience = 'email-ops';
    strategy.logger = { warn: jest.fn(), log: jest.fn() };
    const membership = new MembershipService(
      db.prisma,
      makeConfig({
        EMAIL_OPS_TENANCY_ENABLED: tenancy ? 'true' : 'false',
        DEFAULT_WORKSPACE_ID: WS_BOOT,
        EMAIL_OPS_BOOTSTRAP_DOMAINS: process.env.EMAIL_OPS_BOOTSTRAP_DOMAINS,
        EMAIL_OPS_FEDERATION_ACTORS: process.env.EMAIL_OPS_FEDERATION_ACTORS,
      }),
    );
    return { db, strategy: strategy as JwtStrategy, membership };
  }

  /** Human-shaped Brigade token: no RFC-8693 actor, sub = the linked subject. */
  function signBrigadeHumanToken(claims: Record<string, unknown> = {}): string {
    return signBrigadeToken({ act: undefined, ...claims });
  }

  const linkedUser = {
    id: 'u-1',
    email: 'caller@example.com',
    username: 'caller',
    firstName: '',
    lastName: '',
    keycloakId: 'kc-brigade-1',
    isActive: true,
    lastLoginAt: null,
  };

  // (1) Existing linked ACTIVE member: allowed in the claim, ZERO writes.
  it.each([
    ['ON', true],
    ['OFF', false],
  ])('existing linked active member is allowed in the claim with ZERO writes (tenancy %s)', async (_label, tenancy) => {
    const { db, strategy, membership } = brigadeStack(tenancy);
    db.users.push({ ...linkedUser });
    db.memberships.push({
      userKey: 'kc-brigade-1',
      workspaceId: WS_A,
      status: 'ACTIVE',
      role: 'MEMBER',
      isDefault: true,
    });
    const user: any = await (strategy as any).validate(
      jwt.decode(signBrigadeHumanToken({ sub: 'kc-brigade-1', workspace_id: WS_A })),
    );
    expect(user.id).toBe('u-1');
    await expect(membership.resolveAndAuthorize(user, null)).resolves.toBe(WS_A);

    // Nothing written: no user update (no lastLoginAt / avatar / username
    // sync), no user create, no membership upsert/create.
    expect(db.prisma.user.update).not.toHaveBeenCalled();
    expect(db.prisma.user.create).not.toHaveBeenCalled();
    expect(db.prisma.membership.upsert).not.toHaveBeenCalled();
    expect(db.prisma.membership.create).not.toHaveBeenCalled();
    expect(db.users).toHaveLength(1);
    expect(db.users[0].lastLoginAt).toBeNull();
    expect(db.memberships).toHaveLength(1);
  });

  // (2) Sub matches no user: 403 no_workspace_access, zero rows, even when the
  // token's email is on the access list AND on an operator domain.
  it.each([
    ['ON', true],
    ['OFF', false],
  ])('sub matching no user: 403 no_workspace_access with zero rows, listed email and operator domain included (tenancy %s)', async (_label, tenancy) => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'caller@example.com:OWNER';
    process.env.EMAIL_OPS_BOOTSTRAP_DOMAINS = 'example.com';
    __resetAccessListCacheForTests();
    const { db, strategy } = brigadeStack(tenancy);

    await expect(
      (strategy as any).validate(
        jwt.decode(
          signBrigadeHumanToken({
            sub: 'kc-never-seen',
            email: 'caller@example.com',
            email_verified: true,
            workspace_id: WS_A,
          }),
        ),
      ),
    ).rejects.toMatchObject({ status: 403, response: NO_WORKSPACE_ACCESS_RESPONSE });

    expect(db.prisma.user.findFirst).not.toHaveBeenCalled();
    expect(db.prisma.user.create).not.toHaveBeenCalled();
    expect(db.prisma.user.update).not.toHaveBeenCalled();
    expect(db.prisma.membership.upsert).not.toHaveBeenCalled();
    expect(db.prisma.membership.create).not.toHaveBeenCalled();
    expect(db.users).toEqual([]);
    expect(db.memberships).toEqual([]);
  });

  // (3) Existing operator-domain user via a Brigade token (tenancy ON): the
  // allow-list seed never runs for a Brigade-bound human.
  it('existing operator-domain user via a Brigade token: no bootstrap seeding (tenancy ON)', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'caller@example.com:OWNER';
    process.env.EMAIL_OPS_BOOTSTRAP_DOMAINS = 'example.com';
    __resetAccessListCacheForTests();
    const { db, strategy, membership } = brigadeStack(true);
    db.users.push({ ...linkedUser });

    const user: any = await (strategy as any).validate(
      jwt.decode(signBrigadeHumanToken({ sub: 'kc-brigade-1', workspace_id: WS_A })),
    );
    // No membership anywhere: refused, and NOT seeded into the bootstrap
    // workspace even though the email is allow-listed on an operator domain.
    await expect(membership.resolveAndAuthorize(user, null)).rejects.toThrow(
      'No workspace access for this user.',
    );
    // The seed is inert for this principal even when invoked directly (the
    // MCP guard path), and no write ever reaches the Membership table.
    await membership.ensureSeededMembership(user);
    expect(db.prisma.membership.create).not.toHaveBeenCalled();
    expect(db.prisma.membership.upsert).not.toHaveBeenCalled();
    expect(db.memberships).toEqual([]);
    expect(db.users).toHaveLength(1);
    expect(db.users[0].lastLoginAt).toBeNull();
  });

  // (4) Tenancy OFF: a Brigade human claim naming the BOOTSTRAP workspace is
  // membership-checked - 403 without a row, allowed with an ACTIVE one.
  it('tenancy OFF: a Brigade human claim equal to the bootstrap id is membership-checked', async () => {
    const { db, membership } = brigadeStack(false);
    const noMember = brigadeUser('kc-boot-1', { __brigadeWorkspaceClaim: WS_BOOT });
    await expect(membership.resolveAndAuthorize(noMember, null)).rejects.toThrow(
      'Not a member of the requested workspace.',
    );
    expect(db.prisma.membership.create).not.toHaveBeenCalled();
    expect(db.prisma.membership.upsert).not.toHaveBeenCalled();

    db.memberships.push({
      userKey: 'kc-boot-1',
      workspaceId: WS_BOOT,
      status: 'ACTIVE',
      role: 'MEMBER',
      isDefault: true,
    });
    await expect(membership.resolveAndAuthorize(noMember, null)).resolves.toBe(WS_BOOT);
  });

  // (5) The SAME user through a Keycloak realm session keeps main's behavior:
  // login write (lastLoginAt) + the allow-list bootstrap seed both still run.
  it('a Keycloak realm session for the same user keeps main behavior (lastLoginAt updated, seeding runs)', async () => {
    process.env.EMAIL_OPS_ACCESS_LIST = 'caller@example.com:OWNER';
    process.env.EMAIL_OPS_BOOTSTRAP_DOMAINS = 'example.com';
    __resetAccessListCacheForTests();
    const { db, membership } = brigadeStack(true);
    db.users.push({ ...linkedUser });
    // The seed's raw SQL statements (person-key lock + conditional INSERT) get
    // minimal fakes; the INSERT records the row it would have written.
    (db.prisma as any).$queryRaw = jest
      .fn()
      .mockResolvedValue([{ id: 'u-1', keycloakId: 'kc-brigade-1' }]);
    (db.prisma as any).$executeRaw = jest.fn(async () => {
      db.memberships.push({
        userKey: 'kc-brigade-1',
        workspaceId: WS_BOOT,
        status: 'ACTIVE',
        role: 'OWNER',
        isDefault: true,
      });
      return 1;
    });

    const service = new AuthService({} as any, db.prisma);
    const user = await service.validateJwtPayload({
      iss: REALM_ISSUER,
      sub: 'kc-brigade-1',
      email: 'caller@example.com',
      email_verified: true,
    });
    expect(user.id).toBe('u-1');
    expect(db.prisma.user.update).toHaveBeenCalled();
    const updateCalls = (db.prisma.user.update as jest.Mock).mock.calls;
    const updateData = updateCalls[updateCalls.length - 1]?.[0]?.data ?? {};
    expect(updateData.lastLoginAt).toBeInstanceOf(Date);

    // A realm principal (no Brigade binding) is seeded into the bootstrap
    // workspace by resolveAndAuthorize exactly as on main.
    await expect(membership.resolveAndAuthorize(user, null)).resolves.toBe(WS_BOOT);
    expect(db.memberships.some((m) => m.workspaceId === WS_BOOT && m.status === 'ACTIVE')).toBe(
      true,
    );
  });

  // (6) The Customer-Ops federation ACTOR with a claim behaves as on main:
  // synthetic principal, declared into the claimed workspace, no pre-existing row.
  it('the Customer-Ops federation actor with a claim behaves as on main (declared into the claim, no pre-existing row)', async () => {
    process.env.EMAIL_OPS_FEDERATION_ACTORS = 'customer-ops';
    const ORG_1 = 'org-brigade-noclaim-2-0000-000000000001';
    const { db, strategy, membership } = brigadeStack(true);
    (db.prisma.workspace.findUnique as jest.Mock).mockImplementation(async ({ where }: any) =>
      where.id === WS_A ? { id: WS_A, status: 'active', opsCenterOrgId: ORG_1 } : null,
    );

    const token = signBrigadeToken({
      sub: 'svc-customer-ops',
      act: { sub: 'svc-customer-ops', client_id: 'customer-ops' },
      org_id: ORG_1,
      workspace_id: WS_A,
    });
    const principal: any = await (strategy as any).validate(jwt.decode(token));
    expect(principal.id).toBe('federation:customer-ops');
    expect(principal.__isFederationActor).toBe(true);
    expect(db.memberships).toEqual([]);

    await expect(membership.resolveAndAuthorize(principal, null)).resolves.toBe(WS_A);
    expect(db.prisma.membership.upsert).toHaveBeenCalledTimes(1);
    expect(db.memberships).toEqual([
      expect.objectContaining({
        userKey: 'federation:customer-ops',
        workspaceId: WS_A,
        role: 'MEMBER',
        status: 'ACTIVE',
      }),
    ]);
  });
});
