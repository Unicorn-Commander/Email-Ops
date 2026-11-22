import { InvitationStatus, MembershipStatus, WorkspaceRole } from '@prisma/client';
import { __resetAccessListCacheForTests } from '../../auth/access-list';
import { pruneForeignBootstrapMemberships } from './bootstrap-membership-prune';

/**
 * AUD-EO-1 one-time cleanup: customers seeded into the bootstrap workspace
 * before the operator-domain limit are found and (with apply) REVOKED; the
 * operator, invited members, service principals and other workspaces are
 * left alone. Fictional example.com orgs only.
 */
describe('pruneForeignBootstrapMemberships (AUD-EO-1)', () => {
  const BOOT = '0190a000-7e57-7000-8000-00000000e001';
  const OTHER = '0190a000-7e57-7000-8000-00000000e0b1';
  const savedAccessList = process.env.EMAIL_OPS_ACCESS_LIST;

  beforeEach(() => {
    // The operator owner outside the operator domain is on the access list
    // (shape of the migration-seeded connect@... owner); customers are not.
    process.env.EMAIL_OPS_ACCESS_LIST =
      'ops@operator.example.com:OWNER,founder@founder-personal.example:OWNER';
    __resetAccessListCacheForTests();
  });

  afterAll(() => {
    if (savedAccessList === undefined) delete process.env.EMAIL_OPS_ACCESS_LIST;
    else process.env.EMAIL_OPS_ACCESS_LIST = savedAccessList;
    __resetAccessListCacheForTests();
  });

  function fake() {
    const memberships = [
      {
        userKey: 'kc-op',
        workspaceId: BOOT,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      },
      {
        userKey: 'kc-founder',
        workspaceId: BOOT,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      },
      {
        userKey: 'kc-a',
        workspaceId: BOOT,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      },
      {
        userKey: 'kc-b',
        workspaceId: BOOT,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      },
      {
        userKey: 'kc-invited',
        workspaceId: BOOT,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        isDefault: false,
      },
      {
        userKey: 'federation:customer-ops',
        workspaceId: BOOT,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        isDefault: false,
      },
      {
        userKey: 'kc-a',
        workspaceId: OTHER,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault: false,
      },
    ];
    const users = [
      { id: 'u-op', keycloakId: 'kc-op', email: 'ops@operator.example.com' },
      { id: 'u-f', keycloakId: 'kc-founder', email: 'founder@founder-personal.example' },
      { id: 'u-a', keycloakId: 'kc-a', email: 'ceo@org-a.example.com' },
      { id: 'u-b', keycloakId: 'kc-b', email: 'cfo@org-b.example.com' },
      { id: 'u-i', keycloakId: 'kc-invited', email: 'guest@org-c.example.com' },
    ];
    const invitations = [
      { workspaceId: BOOT, status: InvitationStatus.ACCEPTED, acceptedByKey: 'kc-invited' },
    ];
    const prisma = {
      membership: {
        findMany: jest.fn(async ({ where }: any) =>
          memberships.filter(
            (m) => m.workspaceId === where.workspaceId && m.status !== where.status.not,
          ),
        ),
        updateMany: jest.fn(async ({ where, data }: any) => {
          let count = 0;
          for (const m of memberships) {
            if (
              m.workspaceId === where.workspaceId &&
              where.userKey.in.includes(m.userKey) &&
              m.status !== where.status.not
            ) {
              Object.assign(m, data);
              count += 1;
            }
          }
          return { count };
        }),
      },
      user: {
        findMany: jest.fn(async ({ where }: any) => {
          const keys = new Set<string>(
            where.OR.flatMap((c: any) => Object.values(c).flatMap((v: any) => v.in)),
          );
          return users.filter((u) => keys.has(u.keycloakId) || keys.has(u.id));
        }),
      },
      invitation: {
        findMany: jest.fn(async ({ where }: any) =>
          invitations.filter(
            (i) =>
              i.workspaceId === where.workspaceId &&
              i.status === where.status &&
              where.acceptedByKey.in.includes(i.acceptedByKey),
          ),
        ),
      },
    };
    return { prisma, memberships };
  }

  it('dry run reports the two customer owners and changes nothing', async () => {
    const { prisma, memberships } = fake();
    const result = await pruneForeignBootstrapMemberships(prisma as any, {
      bootstrapWorkspaceId: BOOT,
      bootstrapDomains: 'operator.example.com',
      apply: false,
    });
    expect(result.revoke.map((r) => r.userKey).sort()).toEqual(['kc-a', 'kc-b']);
    expect(result.applied).toBe(false);
    expect(prisma.membership.updateMany).not.toHaveBeenCalled();
    expect(memberships.every((m) => m.status === MembershipStatus.ACTIVE)).toBe(true);
  });

  it('apply revokes only the foreign bootstrap memberships; no shared OWNER remains', async () => {
    const { prisma, memberships } = fake();
    await pruneForeignBootstrapMemberships(prisma as any, {
      bootstrapWorkspaceId: BOOT,
      bootstrapDomains: 'operator.example.com',
      apply: true,
    });
    const status = (key: string, ws = BOOT) =>
      memberships.find((m) => m.userKey === key && m.workspaceId === ws)!.status;
    expect(status('kc-a')).toBe(MembershipStatus.REVOKED);
    expect(status('kc-b')).toBe(MembershipStatus.REVOKED);
    expect(status('kc-op')).toBe(MembershipStatus.ACTIVE);
    expect(status('kc-invited')).toBe(MembershipStatus.ACTIVE);
    expect(status('federation:customer-ops')).toBe(MembershipStatus.ACTIVE);
    // Org A's own workspace membership is untouched.
    expect(status('kc-a', OTHER)).toBe(MembershipStatus.ACTIVE);
    const activeOwners = memberships.filter(
      (m) =>
        m.workspaceId === BOOT &&
        m.role === WorkspaceRole.OWNER &&
        m.status === MembershipStatus.ACTIVE,
    );
    expect(activeOwners.map((m) => m.userKey)).toEqual(['kc-op', 'kc-founder']);
  });

  it('keeps an exact access-list OWNER whose domain is outside the operator domains', async () => {
    const { prisma, memberships } = fake();
    const result = await pruneForeignBootstrapMemberships(prisma as any, {
      bootstrapWorkspaceId: BOOT,
      bootstrapDomains: 'operator.example.com',
      apply: true,
    });
    const founder = memberships.find((m) => m.userKey === 'kc-founder' && m.workspaceId === BOOT)!;
    expect(founder.status).toBe(MembershipStatus.ACTIVE);
    expect(founder.isDefault).toBe(true);
    expect(result.revoke.map((r) => r.userKey)).not.toContain('kc-founder');
    expect(result.kept.find((k) => k.userKey === 'kc-founder')?.reason).toMatch(/access list/);
  });

  it('refuses to run with an empty EMAIL_OPS_BOOTSTRAP_DOMAINS', async () => {
    const { prisma } = fake();
    await expect(
      pruneForeignBootstrapMemberships(prisma as any, {
        bootstrapWorkspaceId: BOOT,
        bootstrapDomains: ' ',
        apply: true,
      }),
    ).rejects.toThrow(/refusing to prune/);
    expect(prisma.membership.updateMany).not.toHaveBeenCalled();
  });
});
