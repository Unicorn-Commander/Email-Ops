import { Prisma } from '@prisma/client';
import { AuthService } from './auth.service';
import { NoWorkspaceAccessException } from './no-workspace-access.exception';
import { PrismaService } from '../prisma/prisma.service';

/**
 * EO-GATEWAY-MEMBER-JIT-1: a Brigade gateway PERSON token (act.client_id
 * "brigade", uuid sub, email claim for display only, workspace_id = the app's
 * own provisioned workspace) creates its own user row (keycloakId = sub) and a
 * plain MEMBER membership at the first accepted call - only with
 * EMAIL_OPS_GATEWAY_MEMBER_JIT_ENABLED on, only into a workspace whose
 * control-plane provisioning record names an Ops-Center org, and never across
 * an email collision or a non-ACTIVE membership row. Everything else keeps
 * today's refusal with zero rows written.
 */

const ISSUER = 'https://brigade.unicorncommander.ai';
const WS = '0190a000-7e57-7000-8000-00000000b001';
const ORG = '0190a000-7e57-7000-8000-00000000f001';
const SUB = '3f2b1c9e-1111-4aaa-8bbb-000000000001';
const EMAIL = 'dana@example.com';
const FLAG = 'EMAIL_OPS_GATEWAY_MEMBER_JIT_ENABLED';

function personToken(overrides: Record<string, unknown> = {}) {
  return {
    iss: ISSUER,
    sub: SUB,
    email: EMAIL,
    workspace_id: WS,
    ops_center_org_id: ORG,
    act: { client_id: 'brigade' },
    ...overrides,
  };
}

function uniqueViolation(fields = 'keycloakId'): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    `Unique constraint failed on the fields: (\`${fields}\`)`,
    { code: 'P2002', clientVersion: '5.8.0' },
  );
}

interface FakeDbOptions {
  workspace?: { id: string; opsCenterOrgId: string | null } | null;
  users?: Array<Record<string, unknown>>;
  memberships?: Array<Record<string, unknown>>;
}

/**
 * A mock Prisma honouring the three constraints JIT relies on: users.keycloakId
 * unique, users.email unique, memberships (userKey, workspaceId) primary key.
 * The SAME jest fns serve the top-level client and the interactive
 * transaction, so write counts are per-database, not per-handle.
 */
function makeDb(options: FakeDbOptions = {}) {
  const workspace =
    options.workspace === null ? null : (options.workspace ?? { id: WS, opsCenterOrgId: ORG });
  const state = {
    users: (options.users ?? []).map((u) => ({ ...u })),
    memberships: (options.memberships ?? []).map((m) => ({ ...m })),
  };

  const userFindUnique = jest.fn(async ({ where }: any) => {
    if ('keycloakId' in where) {
      return state.users.find((u: any) => u.keycloakId === where.keycloakId) ?? null;
    }
    if ('email' in where) {
      return state.users.find((u: any) => u.email === where.email) ?? null;
    }
    return null;
  });
  const emailConflictFindFirst = jest.fn(async ({ where }: any) => {
    const target = String(where?.email?.equals ?? '').toLowerCase();
    return state.users.find((u: any) => String(u.email).toLowerCase() === target) ?? null;
  });
  const userCreate = jest.fn(async ({ data }: any) => {
    if (state.users.some((u: any) => u.keycloakId === data.keycloakId)) {
      throw uniqueViolation('keycloakId');
    }
    if (
      state.users.some(
        (u: any) => String(u.email).toLowerCase() === String(data.email).toLowerCase(),
      )
    ) {
      throw uniqueViolation('email');
    }
    const row = { id: `user-${state.users.length + 1}`, isActive: true, ...data };
    state.users.push(row);
    return row;
  });
  const membershipFindMany = jest.fn(async ({ where }: any) =>
    state.memberships.filter(
      (m: any) =>
        m.workspaceId === where.workspaceId && (where.userKey.in as string[]).includes(m.userKey),
    ),
  );
  const membershipFindFirst = jest.fn(
    async ({ where }: any) =>
      state.memberships.find(
        (m: any) => (where.userKey.in as string[]).includes(m.userKey) && m.status === where.status,
      ) ?? null,
  );
  const membershipFindUnique = jest.fn(
    async ({ where }: any) =>
      state.memberships.find(
        (m: any) =>
          m.userKey === where.userKey_workspaceId.userKey &&
          m.workspaceId === where.userKey_workspaceId.workspaceId,
      ) ?? null,
  );
  const membershipCreate = jest.fn(async ({ data }: any) => {
    if (
      state.memberships.some(
        (m: any) => m.userKey === data.userKey && m.workspaceId === data.workspaceId,
      )
    ) {
      throw uniqueViolation('userKey, workspaceId');
    }
    const row = { status: 'ACTIVE', isDefault: false, createdAt: new Date(), ...data };
    state.memberships.push(row);
    return row;
  });
  const workspaceFindUnique = jest.fn(async ({ where }: any) =>
    workspace && workspace.id === where.id ? workspace : null,
  );

  const tx = {
    user: { create: userCreate },
    membership: {
      findMany: membershipFindMany,
      findFirst: membershipFindFirst,
      create: membershipCreate,
    },
  };
  const transaction = jest.fn(async (fn: any) => fn(tx));

  const prisma = {
    user: {
      findUnique: userFindUnique,
      findFirst: emailConflictFindFirst,
      create: userCreate,
    },
    workspace: { findUnique: workspaceFindUnique },
    membership: {
      findMany: membershipFindMany,
      findFirst: membershipFindFirst,
      findUnique: membershipFindUnique,
      create: membershipCreate,
    },
    $transaction: transaction,
  } as unknown as PrismaService;

  return { prisma, state, userCreate, membershipCreate, transaction };
}

function makeService(prisma: PrismaService) {
  return new AuthService({} as any, prisma);
}

describe('EO-GATEWAY-MEMBER-JIT-1: gateway person token JIT user + membership', () => {
  const savedFlag = process.env[FLAG];

  beforeEach(() => {
    process.env[FLAG] = 'true';
  });
  afterEach(() => {
    if (savedFlag === undefined) delete process.env[FLAG];
    else process.env[FLAG] = savedFlag;
  });

  it('flag on: first call creates exactly one user (keycloakId = sub) and one MEMBER membership; a second call creates nothing', async () => {
    const { prisma, state, userCreate, membershipCreate } = makeDb();
    const service = makeService(prisma);
    const info = jest.spyOn((service as any).logger, 'log');

    const resolved = await service.validateJwtPayload(personToken());
    expect(resolved).toMatchObject({ keycloakId: SUB, email: EMAIL, isActive: true });
    expect(state.users).toHaveLength(1);
    expect(state.users[0]).toMatchObject({
      keycloakId: SUB,
      email: EMAIL,
      firstName: 'dana',
      isActive: true,
    });
    expect(state.memberships).toHaveLength(1);
    expect(state.memberships[0]).toMatchObject({
      userKey: SUB,
      workspaceId: WS,
      role: 'MEMBER',
      status: 'ACTIVE',
    });

    const resolvedAgain = await service.validateJwtPayload(personToken());
    expect(resolvedAgain).toMatchObject({ keycloakId: SUB });
    expect(state.users).toHaveLength(1);
    expect(state.memberships).toHaveLength(1);
    expect(userCreate).toHaveBeenCalledTimes(1);
    expect(membershipCreate).toHaveBeenCalledTimes(1);

    // One INFO line per creation: user id + workspace id, no email, no token.
    const lines = info.mock.calls.map((call) => String(call[0]));
    const created = lines.filter((line) => line.includes('gateway member provisioned'));
    expect(created).toHaveLength(1);
    expect(created[0]).toContain(String(state.users[0].id));
    expect(created[0]).toContain(WS);
    expect(created[0]).not.toContain(EMAIL);
  });

  it('flag on: a name claim is used for the created row when present', async () => {
    const { prisma, state } = makeDb();
    const service = makeService(prisma);
    await service.validateJwtPayload(personToken({ given_name: 'Dana', family_name: 'Scout' }));
    expect(state.users[0]).toMatchObject({ firstName: 'Dana', lastName: 'Scout' });
  });

  it('flag OFF: the same call is refused exactly as today and writes nothing', async () => {
    delete process.env[FLAG];
    const { prisma, state, transaction } = makeDb();
    const service = makeService(prisma);
    await expect(service.validateJwtPayload(personToken())).rejects.toBeInstanceOf(
      NoWorkspaceAccessException,
    );
    expect(transaction).not.toHaveBeenCalled();
    expect(state.users).toHaveLength(0);
    expect(state.memberships).toHaveLength(0);
  });

  it('a workspace with no provisioning link (or no row) is refused with nothing written', async () => {
    for (const workspace of [{ id: WS, opsCenterOrgId: null }, null]) {
      const { prisma, state, transaction } = makeDb({ workspace });
      const service = makeService(prisma);
      await expect(service.validateJwtPayload(personToken())).rejects.toBeInstanceOf(
        NoWorkspaceAccessException,
      );
      expect(transaction).not.toHaveBeenCalled();
      expect(state.users).toHaveLength(0);
      expect(state.memberships).toHaveLength(0);
    }
  });

  it('flag on + provisioned workspace + matching ops_center_org_id (upper-case too): user + MEMBER created', async () => {
    for (const claim of [ORG, ORG.toUpperCase()]) {
      const { prisma, state } = makeDb();
      const service = makeService(prisma);
      const resolved = await service.validateJwtPayload(
        personToken({ ops_center_org_id: claim }),
      );
      expect(resolved).toMatchObject({ keycloakId: SUB, isActive: true });
      expect(state.users).toHaveLength(1);
      expect(state.memberships).toHaveLength(1);
      expect(state.memberships[0]).toMatchObject({
        userKey: SUB,
        workspaceId: WS,
        role: 'MEMBER',
        status: 'ACTIVE',
      });
    }
  });

  it.each([
    ['no claim', undefined],
    ['an unparsable claim', 'not-a-uuid'],
    ['a claim naming a different org', '0190a000-7e57-7000-8000-00000000f999'],
  ])('flag on but %s: JIT does not apply, refused as today, nothing written', async (label, claim) => {
    const { prisma, state, transaction } = makeDb();
    const service = makeService(prisma);
    const warn = jest.spyOn((service as any).logger, 'warn');

    await expect(
      service.validateJwtPayload(personToken({ ops_center_org_id: claim })),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);
    expect(transaction).not.toHaveBeenCalled();
    expect(state.users).toHaveLength(0);
    expect(state.memberships).toHaveLength(0);

    const orgWarnings = warn.mock.calls
      .map((call) => String(call[0]))
      .filter(
        (line) =>
          line.includes('gateway_member_org_claim_missing') ||
          line.includes('gateway_member_org_claim_mismatch'),
      );
    expect(orgWarnings).toHaveLength(1);
    expect(orgWarnings[0]).not.toContain(EMAIL);
    expect(orgWarnings[0]).not.toContain(ORG);
    expect(orgWarnings[0]).not.toContain(SUB);
    if (label === 'a claim naming a different org') {
      expect(orgWarnings[0]).toContain('gateway_member_org_claim_mismatch');
    } else {
      expect(orgWarnings[0]).toContain('gateway_member_org_claim_missing');
    }
  });

  it('an existing active user (keycloakId = sub) with no membership + a wrong org claim: no membership created', async () => {
    const existingUser = {
      id: 'user-8',
      email: 'other.address@example.com',
      username: 'other.address@example.com',
      keycloakId: SUB,
      isActive: true,
    };
    const { prisma, state, userCreate, membershipCreate } = makeDb({ users: [existingUser] });
    const service = makeService(prisma);

    const resolved = await service.validateJwtPayload(
      personToken({ ops_center_org_id: '0190a000-7e57-7000-8000-00000000f999' }),
    );
    expect(resolved).toMatchObject({ id: 'user-8' });
    expect(userCreate).not.toHaveBeenCalled();
    expect(membershipCreate).not.toHaveBeenCalled();
    expect(state.memberships).toHaveLength(0);
  });

  it('an agent-actor token (act.sub agent:...) keeps the unchanged path and writes nothing', async () => {
    const { prisma, state, transaction } = makeDb();
    const service = makeService(prisma);
    await expect(
      service.validateJwtPayload(
        personToken({ act: { client_id: 'brigade', sub: 'agent:support' } }),
      ),
    ).rejects.toBeInstanceOf(NoWorkspaceAccessException);
    expect(transaction).not.toHaveBeenCalled();
    expect(state.users).toHaveLength(0);
    expect(state.memberships).toHaveLength(0);
  });

  it.each([
    ['no keycloakId', null],
    ['another keycloakId', 'kc-someone-else'],
  ])(
    'an existing row on the same email with %s: refused, that row untouched, nothing written',
    async (_label, keycloakId) => {
      const existing = {
        id: 'local-owner',
        email: EMAIL,
        username: EMAIL,
        keycloakId,
        isActive: true,
      };
      const { prisma, state, transaction } = makeDb({ users: [existing] });
      const service = makeService(prisma);
      const warn = jest.spyOn((service as any).logger, 'warn');

      await expect(service.validateJwtPayload(personToken())).rejects.toBeInstanceOf(
        NoWorkspaceAccessException,
      );
      expect(state.users).toEqual([expect.objectContaining({ id: 'local-owner', keycloakId })]);
      expect(state.memberships).toHaveLength(0);
      expect(transaction).not.toHaveBeenCalled();

      // One WARNING, reason code only: no email, no token in it.
      const jitWarnings = warn.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('gateway_member_email_conflict'));
      expect(jitWarnings).toHaveLength(1);
      expect(jitWarnings[0]).not.toContain(EMAIL);
    },
  );

  it.each([
    ['REVOKED', 'REVOKED'],
    ['SUSPENDED', 'SUSPENDED'],
  ])(
    'an existing %s membership stays exactly as it is and the call is refused',
    async (_label, status) => {
      const existingUser = {
        id: 'user-9',
        email: EMAIL,
        username: EMAIL,
        keycloakId: SUB,
        isActive: true,
      };
      const existingMembership = {
        userKey: SUB,
        workspaceId: WS,
        role: 'MEMBER',
        status,
        revokedAt: status === 'REVOKED' ? new Date('2026-12-01T00:00:00Z') : null,
      };
      const { prisma, state, userCreate, membershipCreate } = makeDb({
        users: [existingUser],
        memberships: [existingMembership],
      });
      const service = makeService(prisma);

      await expect(service.validateJwtPayload(personToken())).rejects.toBeInstanceOf(
        NoWorkspaceAccessException,
      );
      expect(state.memberships).toEqual([
        expect.objectContaining({
          userKey: SUB,
          workspaceId: WS,
          status,
          revokedAt: existingMembership.revokedAt,
        }),
      ]);
      expect(userCreate).not.toHaveBeenCalled();
      expect(membershipCreate).not.toHaveBeenCalled();
    },
  );

  it('an existing user (keycloakId = sub) with no membership gets one MEMBER membership and the user stays untouched', async () => {
    const existingUser = {
      id: 'user-7',
      email: 'other.address@example.com',
      username: 'other.address@example.com',
      keycloakId: SUB,
      isActive: true,
    };
    const { prisma, state, userCreate, membershipCreate } = makeDb({ users: [existingUser] });
    const service = makeService(prisma);

    const resolved = await service.validateJwtPayload(personToken());
    expect(resolved).toMatchObject({ id: 'user-7' });
    expect(userCreate).not.toHaveBeenCalled();
    expect(state.users).toEqual([
      expect.objectContaining({ id: 'user-7', email: 'other.address@example.com' }),
    ]);
    expect(membershipCreate).toHaveBeenCalledTimes(1);
    expect(state.memberships).toHaveLength(1);
    expect(state.memberships[0]).toMatchObject({
      userKey: SUB,
      workspaceId: WS,
      role: 'MEMBER',
      status: 'ACTIVE',
    });
  });

  it('two concurrent first calls: the loser of the unique race reads the winner once and writes nothing new', async () => {
    const { prisma, state, transaction } = makeDb();
    const service = makeService(prisma);
    const inner = transaction.getMockImplementation()!;
    transaction.mockImplementation((fn: any) => {
      // The concurrent winner commits right before this call's insert runs.
      state.users.push({ id: 'winner', email: EMAIL, keycloakId: SUB, isActive: true });
      state.memberships.push({
        userKey: SUB,
        workspaceId: WS,
        role: 'MEMBER',
        status: 'ACTIVE',
        isDefault: false,
      });
      return (inner as any)(fn);
    });

    const resolved = await service.validateJwtPayload(personToken());
    expect(resolved).toMatchObject({ id: 'winner', keycloakId: SUB });
    expect(state.users).toHaveLength(1);
    expect(state.memberships).toHaveLength(1);
  });
});
