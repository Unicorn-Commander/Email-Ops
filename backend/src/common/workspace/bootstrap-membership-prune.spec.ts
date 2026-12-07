import { InvitationStatus, MembershipStatus, WorkspaceRole } from '@prisma/client';
import { __resetAccessListCacheForTests } from '../../auth/access-list';
import {
  BootstrapPruneRevertRecord,
  pruneForeignBootstrapMemberships,
  revertBootstrapPrune,
} from './bootstrap-membership-prune';
import { runMembershipSql } from '../../../test/fake-membership-sql';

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
        revokedAt: null as Date | null,
      },
      {
        userKey: 'kc-founder',
        workspaceId: BOOT,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
        revokedAt: null as Date | null,
      },
      {
        userKey: 'kc-a',
        workspaceId: BOOT,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
        revokedAt: null as Date | null,
      },
      {
        userKey: 'kc-b',
        workspaceId: BOOT,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.SUSPENDED as MembershipStatus,
        isDefault: false,
        revokedAt: null as Date | null,
      },
      {
        userKey: 'kc-invited',
        workspaceId: BOOT,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        isDefault: false,
        revokedAt: null as Date | null,
      },
      {
        userKey: 'federation:customer-ops',
        workspaceId: BOOT,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        isDefault: false,
        revokedAt: null as Date | null,
      },
      {
        userKey: 'kc-a',
        workspaceId: OTHER,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault: false,
        revokedAt: null as Date | null,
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
          memberships
            .filter((m) => m.workspaceId === where.workspaceId && m.status !== where.status.not)
            .map((m) => ({ ...m })),
        ),
      },
      // EOREM-1: the prune writes REVOKED (and the revert lifts it) through the
      // raw statements of membership-revocation.ts, read here by their shape.
      $executeRaw: jest.fn(async (first: any, ...rest: any[]) =>
        runMembershipSql({ membership: memberships }, first, rest),
      ),
      $queryRaw: jest.fn(async (first: any, ...rest: any[]) =>
        runMembershipSql({ membership: memberships }, first, rest),
      ),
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
      $transaction: jest.fn(),
    };
    // One transaction double preserves R2 rollback on record-write failure
    // and #201's transaction-local invitation workspace scope.
    prisma.$transaction.mockImplementation(async (callback: any) => {
      const before = memberships.map((m) => ({ ...m }));
      let scopedWorkspace = '';
      try {
        return await callback({
          ...prisma,
          $queryRaw: jest.fn(async (first: any, ...rest: any[]) => {
            if (
              Array.isArray(first) &&
              first.join('?').includes("set_config('app.current_workspace'")
            ) {
              scopedWorkspace = rest[0];
              return [];
            }
            return prisma.$queryRaw(first, ...rest);
          }),
          invitation: {
            findMany: jest.fn(async (args: any) =>
              scopedWorkspace === args.where.workspaceId ? prisma.invitation.findMany(args) : [],
            ),
          },
        });
      } catch (error) {
        memberships.splice(0, memberships.length, ...before);
        throw error;
      }
    });
    return { prisma, memberships };
  }

  it('sets the bootstrap workspace before reading accepted invitations under RLS', async () => {
    const { prisma } = fake();
    const result = await pruneForeignBootstrapMemberships(prisma as any, {
      bootstrapWorkspaceId: BOOT,
      bootstrapDomains: 'operator.example.com',
      apply: false,
    });
    expect(result.kept).toContainEqual({ userKey: 'kc-invited', reason: 'accepted invitation' });
    expect(prisma.invitation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ workspaceId: BOOT }),
      }),
    );
  });

  it('dry run reports the two customer owners and changes nothing', async () => {
    const { prisma, memberships } = fake();
    const result = await pruneForeignBootstrapMemberships(prisma as any, {
      bootstrapWorkspaceId: BOOT,
      bootstrapDomains: 'operator.example.com',
      apply: false,
    });
    expect(result.revoke.map((r) => r.userKey).sort()).toEqual(['kc-a', 'kc-b']);
    expect(result.applied).toBe(false);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(memberships.find((m) => m.userKey === 'kc-a')!.status).toBe(MembershipStatus.ACTIVE);
    expect(result.revoke.map((r) => [r.userKey, r.priorStatus, r.priorIsDefault]).sort()).toEqual([
      ['kc-a', MembershipStatus.ACTIVE, true],
      ['kc-b', MembershipStatus.SUSPENDED, false],
    ]);
  });

  it('apply revokes only the foreign bootstrap memberships; no shared OWNER remains', async () => {
    const { prisma, memberships } = fake();
    await pruneForeignBootstrapMemberships(prisma as any, {
      bootstrapWorkspaceId: BOOT,
      bootstrapDomains: 'operator.example.com',
      apply: true,
      writeRevertRecord: () => undefined,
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
      writeRevertRecord: () => undefined,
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
        writeRevertRecord: () => undefined,
      }),
    ).rejects.toThrow(/refusing to prune/);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('apply then revert restores ACTIVE/SUSPENDED and isDefault exactly', async () => {
    const { prisma, memberships } = fake();
    const before = JSON.parse(JSON.stringify(memberships));
    let record: BootstrapPruneRevertRecord | undefined;
    let updatesBeforeRecord = -1;
    await pruneForeignBootstrapMemberships(prisma as any, {
      bootstrapWorkspaceId: BOOT,
      bootstrapDomains: 'operator.example.com',
      apply: true,
      writeRevertRecord: (r) => {
        updatesBeforeRecord = prisma.$executeRaw.mock.calls.length;
        // Round-trip through JSON, as the CLI's file does.
        record = JSON.parse(JSON.stringify(r));
      },
    });
    expect(updatesBeforeRecord).toBe(2);
    expect(memberships.find((m) => m.userKey === 'kc-b')!.status).toBe(MembershipStatus.REVOKED);
    // EOREM-1: every write of REVOKED carries its moment.
    for (const key of ['kc-a', 'kc-b']) {
      const row = memberships.find((m) => m.userKey === key && m.workspaceId === BOOT)!;
      expect(row.revokedAt).toBeInstanceOf(Date);
    }

    // The undo decides "now"; make sure that is after the prune's stamps.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const out = await revertBootstrapPrune(prisma as any, record);
    expect(out.restored.sort()).toEqual(['kc-a', 'kc-b']);
    // Status, isDefault and a cleared moment: exactly the rows as they were.
    expect(JSON.parse(JSON.stringify(memberships))).toEqual(before);
  });

  it('revert skips a row whose removal moment is unknown or not in the past', async () => {
    const { prisma, memberships } = fake();
    let record: BootstrapPruneRevertRecord | undefined;
    await pruneForeignBootstrapMemberships(prisma as any, {
      bootstrapWorkspaceId: BOOT,
      bootstrapDomains: 'operator.example.com',
      apply: true,
      writeRevertRecord: (r) => {
        record = JSON.parse(JSON.stringify(r));
      },
    });
    const row = (key: string) =>
      memberships.find((m) => m.userKey === key && m.workspaceId === BOOT)!;
    row('kc-a').revokedAt = null; // a REVOKED row with no moment is closed
    row('kc-b').revokedAt = new Date(Date.now() + 60_000); // stamped ahead of this undo
    const out = await revertBootstrapPrune(prisma as any, record);
    expect(out).toEqual({ restored: [], skipped: ['kc-a', 'kc-b'] });
    expect(row('kc-a').status).toBe(MembershipStatus.REVOKED);
    expect(row('kc-b').status).toBe(MembershipStatus.REVOKED);
  });

  it('apply without a revert record writer changes nothing', async () => {
    const { prisma } = fake();
    await expect(
      pruneForeignBootstrapMemberships(prisma as any, {
        bootstrapWorkspaceId: BOOT,
        bootstrapDomains: 'operator.example.com',
        apply: true,
      }),
    ).rejects.toThrow(/revert record/);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('a failed revert record write rolls back every update', async () => {
    const { prisma, memberships } = fake();
    const before = memberships.map((m) => ({ ...m }));
    await expect(
      pruneForeignBootstrapMemberships(prisma as any, {
        bootstrapWorkspaceId: BOOT,
        bootstrapDomains: 'operator.example.com',
        apply: true,
        writeRevertRecord: () => {
          throw new Error('disk full');
        },
      }),
    ).rejects.toThrow(/disk full/);
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect(memberships).toEqual(before);
  });

  it('reports a failed conditional write as skipped and excludes it from undo', async () => {
    const { prisma, memberships } = fake();
    prisma.$executeRaw.mockResolvedValueOnce(0);
    let record: BootstrapPruneRevertRecord | undefined;
    const result = await pruneForeignBootstrapMemberships(prisma as any, {
      bootstrapWorkspaceId: BOOT,
      bootstrapDomains: 'operator.example.com',
      apply: true,
      writeRevertRecord: (r) => {
        record = r;
      },
    });
    expect(result.revoke.map((r) => r.userKey)).toEqual(['kc-b']);
    expect(result.kept).toContainEqual({
      userKey: 'kc-a',
      reason: expect.stringMatching(/skipped/),
    });
    expect(record!.rows).toEqual([
      { userKey: 'kc-b', priorStatus: MembershipStatus.SUSPENDED, priorIsDefault: false },
    ]);
    expect(memberships.find((m) => m.userKey === 'kc-a')!.status).toBe(MembershipStatus.ACTIVE);
  });

  it('revert refuses a malformed record and restores nothing', async () => {
    const { prisma } = fake();
    await expect(
      revertBootstrapPrune(prisma as any, {
        kind: 'bootstrap-membership-prune',
        workspaceId: BOOT,
        rows: [{ userKey: 'kc-a', priorStatus: 'OWNER', priorIsDefault: true }],
      }),
    ).rejects.toThrow(/malformed/);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});
