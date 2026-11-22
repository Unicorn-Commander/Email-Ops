import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { AuthService } from '../../auth/auth.service';
import { __resetAccessListCacheForTests } from '../../auth/access-list';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailOpsTools } from '../../mcp/mcp.tools';
import { MembershipService } from './membership.service';

/**
 * AUD-EO-5: a Customer-Ops compose (external_source=customer-ops) into a
 * freshly provisioned workspace works WITHOUT a hand-inserted
 * `federation:customer-ops` membership, but ONLY for the verified,
 * allow-listed Customer-Ops federation actor whose token org matches the
 * workspace's Ops-Center org. Any other org, a missing org claim, or a
 * non-federation caller stays 403.
 */
describe('Customer-Ops federation principal into a fresh workspace (AUD-EO-5)', () => {
  const WS_A = '0190a000-7e57-7000-8000-00000000a501';
  const WS_B = '0190a000-7e57-7000-8000-00000000b501';
  const ORG_A = 'org-a-0001';
  const ORG_B = 'org-b-0002';

  interface Row {
    userKey: string;
    workspaceId: string;
    role: WorkspaceRole;
    status: MembershipStatus;
    isDefault: boolean;
  }

  const stored = (orgId: string, entitlements: string[]) => ({
    orgId,
    entitlements,
    syncedAt: '2026-11-21T00:00:00.000Z',
  });

  function fakePrisma(seed: Row[] = [], cache: Record<string, unknown> = {}) {
    const rows: Row[] = [...seed];
    const workspaces = new Map([
      [WS_A, { id: WS_A, opsCenterOrgId: ORG_A, status: 'active', entitlementCache: cache[WS_A] ?? null }],
      [WS_B, { id: WS_B, opsCenterOrgId: ORG_B, status: 'active', entitlementCache: cache[WS_B] ?? null }],
    ]);
    return {
      rows,
      workspace: {
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) => workspaces.get(where.id) ?? null),
      },
      membership: {
        findFirst: jest.fn(
          async ({ where }: { where: { userKey: string } }) =>
            rows.find((r) => r.userKey === where.userKey) ?? null,
        ),
        findMany: jest.fn(async ({ where }: { where: { userKey: string; status: string } }) =>
          rows.filter((r) => r.userKey === where.userKey && r.status === where.status),
        ),
        findUnique: jest.fn(
          async ({ where }: { where: { userKey_workspaceId: { userKey: string; workspaceId: string } } }) =>
            rows.find(
              (r) =>
                r.userKey === where.userKey_workspaceId.userKey &&
                r.workspaceId === where.userKey_workspaceId.workspaceId,
            ) ?? null,
        ),
        upsert: jest.fn(
          async ({ where, create }: { where: { userKey_workspaceId: { userKey: string; workspaceId: string } }; create: Row }) => {
            const hit = rows.find(
              (r) =>
                r.userKey === where.userKey_workspaceId.userKey &&
                r.workspaceId === where.userKey_workspaceId.workspaceId,
            );
            if (hit) return hit;
            rows.push(create);
            return create;
          },
        ),
      },
    };
  }

  const ENV: Record<string, string> = {
    EMAIL_OPS_TENANCY_ENABLED: 'true',
    EMAIL_OPS_FEDERATION_ACTORS: 'customer-ops',
  };
  function service(prisma: ReturnType<typeof fakePrisma>, env = ENV) {
    const config = { get: (k: string, d?: unknown) => (k in env ? env[k] : d) } as ConfigService;
    return new MembershipService(prisma as unknown as PrismaService, config);
  }

  function customerOps(
    org: string | null,
    workspace: string,
    claim: string[] = ['customer-ops', 'email-ops'],
  ): User {
    const p = AuthService.buildFederationPrincipal('customer-ops') as User & Record<string, unknown>;
    p.__isFederationAuth = true;
    p.__workspaceClaim = workspace;
    p.__entitlements = claim;
    if (org) p.__orgClaim = org;
    return p;
  }

  const savedActors = process.env.EMAIL_OPS_FEDERATION_ACTORS;
  beforeEach(() => {
    delete process.env.EMAIL_OPS_ACCESS_LIST;
    __resetAccessListCacheForTests();
  });
  afterAll(() => {
    if (savedActors === undefined) delete process.env.EMAIL_OPS_FEDERATION_ACTORS;
    else process.env.EMAIL_OPS_FEDERATION_ACTORS = savedActors;
  });

  it('same org: resolves the fresh workspace and declares the principal once', async () => {
    const prisma = fakePrisma();
    const svc = service(prisma);

    await expect(svc.resolveAndAuthorize(customerOps(ORG_A, WS_A), WS_A)).resolves.toBe(WS_A);
    await expect(svc.resolveAndAuthorize(customerOps(ORG_A, WS_A), WS_A)).resolves.toBe(WS_A);

    expect(prisma.rows).toEqual([
      expect.objectContaining({
        userKey: 'federation:customer-ops',
        workspaceId: WS_A,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
      }),
    ]);
  });

  it('other org: 403 and no principal row is written', async () => {
    const prisma = fakePrisma();
    const svc = service(prisma);

    await expect(svc.resolveAndAuthorize(customerOps(ORG_A, WS_B), WS_B)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.rows).toEqual([]);
  });

  it('a Customer-Ops token with no org claim is refused (fail closed)', async () => {
    const prisma = fakePrisma();
    await expect(
      service(prisma).resolveAndAuthorize(customerOps(null, WS_A), WS_A),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.rows).toEqual([]);
  });

  it('an actor not in EMAIL_OPS_FEDERATION_ACTORS is refused', async () => {
    const prisma = fakePrisma();
    const svc = service(prisma, { EMAIL_OPS_TENANCY_ENABLED: 'true', EMAIL_OPS_FEDERATION_ACTORS: '' });
    await expect(svc.resolveAndAuthorize(customerOps(ORG_A, WS_A), WS_A)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.rows).toEqual([]);
  });

  it('a revoked principal row is never reactivated', async () => {
    const prisma = fakePrisma([
      {
        userKey: 'federation:customer-ops',
        workspaceId: WS_A,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.REVOKED,
        isDefault: false,
      },
    ]);
    await expect(
      service(prisma).resolveAndAuthorize(customerOps(ORG_A, WS_A), WS_A),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.rows[0].status).toBe(MembershipStatus.REVOKED);
  });

  it('a human (non-federation) caller with the same org claim gets no JIT membership', async () => {
    const prisma = fakePrisma();
    const human = {
      id: 'local-jo',
      email: 'jo@example.com',
      keycloakId: 'kc-jo',
      __orgClaim: ORG_A,
    } as unknown as User;
    await expect(service(prisma).resolveAndAuthorize(human, WS_A)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.rows).toEqual([]);
  });

  describe('MCP compose_email with external_source=customer-ops', () => {
    const args = (ws: string) => ({
      workspace_id: ws,
      to_address: 'pat@example.com',
      subject: 'Renewal',
      body: 'Hello',
      mode: 'draft' as const,
      external_source: 'customer-ops',
      external_ref: 'co-ref-1',
    });
    const saved = process.env.UC_ENTITLEMENT_MODE;
    beforeAll(() => {
      process.env.UC_ENTITLEMENT_MODE = 'enforce';
      process.env.EMAIL_OPS_FEDERATION_ACTORS = 'customer-ops';
    });
    afterAll(() => {
      if (saved === undefined) delete process.env.UC_ENTITLEMENT_MODE;
      else process.env.UC_ENTITLEMENT_MODE = saved;
    });

    function tools(prisma: ReturnType<typeof fakePrisma>, composeEmail: jest.Mock) {
      const blank = {} as never;
      return new EmailOpsTools(
        service(prisma),
        { composeEmail } as never,
        blank, blank, blank, blank, blank, blank, blank, blank,
      );
    }

    it('same org: the compose reaches EmailService for the fresh workspace', async () => {
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm1', mode: 'draft' });
      await tools(fakePrisma(), composeEmail).composeEmail(customerOps(ORG_A, WS_A), args(WS_A));
      expect(composeEmail).toHaveBeenCalledWith(WS_A, expect.anything(), expect.anything());
    });

    it('other org: 403 before any compose', async () => {
      const composeEmail = jest.fn();
      await expect(
        tools(fakePrisma(), composeEmail).composeEmail(customerOps(ORG_A, WS_B), args(WS_B)),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(composeEmail).not.toHaveBeenCalled();
    });
  });

  describe('org entitlements enabled: SKUs come from the stored workspace row', () => {
    const args = (ws: string) => ({
      workspace_id: ws,
      to_address: 'pat@example.com',
      subject: 'Renewal',
      body: 'Hello',
      mode: 'draft' as const,
      external_source: 'customer-ops',
      external_ref: 'co-ref-2',
    });
    const ENV_ON: Record<string, string> = {
      UC_ENTITLEMENT_MODE: 'enforce',
      EMAIL_OPS_FEDERATION_ACTORS: 'customer-ops',
      EMAIL_OPS_ENTITLEMENTS_ENABLED: 'true',
      UC_ENTITLEMENTS_URL: 'https://ops.example.com/api/v1/entitlements',
    };
    const saved: Record<string, string | undefined> = {};
    beforeAll(() => {
      for (const [k, v] of Object.entries(ENV_ON)) {
        saved[k] = process.env[k];
        process.env[k] = v;
      }
    });
    afterAll(() => {
      for (const k of Object.keys(ENV_ON)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    function tools(prisma: ReturnType<typeof fakePrisma>, composeEmail: jest.Mock) {
      const blank = {} as never;
      return new EmailOpsTools(
        service(prisma),
        { composeEmail } as never,
        blank, blank, blank, blank, blank, blank, blank, blank,
      );
    }

    it('same org, EMPTY token claim, entitled stored row -> compose reaches EmailService', async () => {
      const prisma = fakePrisma([], {
        [WS_A]: stored(ORG_A, ['email_ops_access', 'customer_ops_access']),
      });
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm2', mode: 'draft' });
      await tools(prisma, composeEmail).composeEmail(customerOps(ORG_A, WS_A, []), args(WS_A));
      expect(composeEmail).toHaveBeenCalledWith(WS_A, expect.anything(), expect.anything());
    });

    it('same org, positive claim, stored row lacks customer-ops -> 403', async () => {
      const prisma = fakePrisma([], { [WS_A]: stored(ORG_A, ['email_ops_access']) });
      const composeEmail = jest.fn();
      await expect(
        tools(prisma, composeEmail).composeEmail(customerOps(ORG_A, WS_A), args(WS_A)),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(composeEmail).not.toHaveBeenCalled();
    });

    it('same org, no stored row -> 403 even with a positive claim', async () => {
      const composeEmail = jest.fn();
      await expect(
        tools(fakePrisma(), composeEmail).composeEmail(customerOps(ORG_A, WS_A), args(WS_A)),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(composeEmail).not.toHaveBeenCalled();
    });
  });
});
