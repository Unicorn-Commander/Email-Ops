import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { MembershipService } from '../common/workspace/membership.service';
import { attachMembershipSql } from '../../test/fake-membership-sql';
import { WorkspaceProvisioningService } from './workspace-provisioning.service';

function makePrisma(seed: { workspaces?: any[]; memberships?: any[] } = {}) {
  const workspaces = new Map<string, any>(
    (seed.workspaces ?? []).map((row) => [row.id, { ...row }]),
  );
  const createdWorkspaceIds: string[] = [];
  const memberships = new Map<string, any>(
    (seed.memberships ?? []).map((row) => [`${row.userKey}:${row.workspaceId}`, { ...row }]),
  );
  const tx = {
    workspace: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.id) return workspaces.get(where.id) ?? null;
        if (where.opsCenterOrgId) {
          return (
            [...workspaces.values()].find((row) => row.opsCenterOrgId === where.opsCenterOrgId) ??
            null
          );
        }
        return [...workspaces.values()].find((row) => row.slug === where.slug) ?? null;
      }),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const existing = workspaces.get(where.id);
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { ...create, status: 'active' };
        createdWorkspaceIds.push(row.id);
        workspaces.set(row.id, row);
        return row;
      }),
    },
    membership: {
      findUnique: jest.fn(async ({ where }: any) => {
        const key = where.userKey_workspaceId;
        return memberships.get(`${key.userKey}:${key.workspaceId}`) ?? null;
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        return (
          [...memberships.values()].find(
            (row) =>
              row.userKey === where.userKey &&
              (where.status === undefined || row.status === where.status),
          ) ?? null
        );
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = {
          ...data,
          createdAt: new Date(),
        };
        memberships.set(`${row.userKey}:${row.workspaceId}`, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const key = where.userKey_workspaceId;
        const row = memberships.get(`${key.userKey}:${key.workspaceId}`)!;
        Object.assign(row, data);
        return row;
      }),
      // The role raise is a conditional write (EOREM-2): it carries its own
      // status filter, so a REVOKED row is never matched.
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = memberships.get(`${where.userKey}:${where.workspaceId}`);
        if (!row || (where.status?.not !== undefined && row.status === where.status.not)) {
          return { count: 0 };
        }
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
  };
  // The raw statements of membership-revocation.ts (the User-row lock, the
  // member-row lock, the one-statement create), read by shape over the Map.
  attachMembershipSql(
    tx,
    () => ({ membership: [...memberships.values()] }),
    (tables) =>
      tables.membership.forEach((row) => memberships.set(`${row.userKey}:${row.workspaceId}`, row)),
  );
  const prisma = {
    $transaction: jest.fn(async (callback: (client: any) => unknown) => callback(tx)),
  } as unknown as PrismaService;
  return { prisma, tx, workspaces, memberships, createdWorkspaceIds };
}

const user = (id: string, keycloakId: string) =>
  ({ id, keycloakId, email: `${id}@example.test` }) as User;

describe('WorkspaceProvisioningService.ensureEntitledWorkspace', () => {
  const orgId = '6e40af62-214d-4155-86f1-37dea8bcc53b';

  it('creates an org-id workspace and an OWNER membership', async () => {
    const { prisma, workspaces, memberships } = makePrisma();
    const service = new WorkspaceProvisioningService(prisma);

    const result = await service.ensureEntitledWorkspace({
      user: user('fixture-owner', 'fixture-owner-sub'),
      entitlement: { orgId, orgName: 'Lantern Harbor Advisory', role: 'owner' },
    });

    expect(result.workspaceId).toBe(orgId);
    expect(workspaces.get(orgId)).toMatchObject({
      id: orgId,
      slug: 'org-6e40af62',
      displayName: 'Lantern Harbor Advisory',
      opsCenterOrgId: orgId,
    });
    expect(memberships.get(`fixture-owner-sub:${orgId}`)).toMatchObject({
      role: WorkspaceRole.OWNER,
      status: MembershipStatus.ACTIVE,
      isDefault: true,
    });
  });

  it('is idempotent, preserves the first display name, and never demotes a role', async () => {
    const { prisma, tx, workspaces, memberships, createdWorkspaceIds } = makePrisma();
    const service = new WorkspaceProvisioningService(prisma);
    const owner = user('fixture-owner', 'fixture-owner-sub');

    await service.ensureEntitledWorkspace({
      user: owner,
      entitlement: { orgId, orgName: 'Lantern Harbor Advisory', role: 'owner' },
    });
    const second = await service.ensureEntitledWorkspace({
      user: owner,
      entitlement: { orgId, orgName: 'A changed name', role: 'member' },
    });

    expect(second.membership.role).toBe(WorkspaceRole.OWNER);
    expect(workspaces.get(orgId)?.displayName).toBe('Lantern Harbor Advisory');
    expect(memberships.size).toBe(1);
    expect(createdWorkspaceIds).toEqual([orgId]);
    // One create statement over the two sign-ins (it is a raw INSERT now).
    expect((tx as any).$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.membership.create).not.toHaveBeenCalled();
    expect(tx.membership.update).not.toHaveBeenCalled();
  });

  // Contract C7: a create that cannot read the removal record fails closed.
  it('creates nothing when the person’s rows cannot be read (fails closed)', async () => {
    const { prisma, tx, memberships } = makePrisma();
    (tx as any).$queryRaw.mockRejectedValue(new Error('connection lost'));
    await expect(
      new WorkspaceProvisioningService(prisma).ensureEntitledWorkspace({
        user: user('fixture-owner', 'fixture-owner-sub'),
        entitlement: { orgId, orgName: 'Lantern Harbor Advisory', role: 'owner' },
      }),
    ).rejects.toThrow('connection lost');
    expect(memberships.size).toBe(0);
    expect((tx as any).$executeRaw).not.toHaveBeenCalled();
  });

  it('maps an entitled org to an existing workspace without creating another one', async () => {
    const existingWorkspace = {
      id: '0190a000-7e57-7000-8000-00000000e001',
      slug: 'magic-unicorn',
      displayName: 'Magic Unicorn',
      opsCenterOrgId: orgId,
    };
    const { prisma, tx, workspaces, memberships, createdWorkspaceIds } = makePrisma({
      workspaces: [existingWorkspace],
    });
    const service = new WorkspaceProvisioningService(prisma);

    const result = await service.ensureEntitledWorkspace({
      user: user('fixture-owner', 'fixture-owner-sub'),
      entitlement: { orgId, orgName: 'Ops-Center Name', role: 'owner' },
    });

    expect(result.workspaceId).toBe(existingWorkspace.id);
    expect(workspaces.size).toBe(1);
    expect(createdWorkspaceIds).toEqual([]);
    expect(workspaces.get(existingWorkspace.id)).toMatchObject(existingWorkspace);
    expect(tx.workspace.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: existingWorkspace.id } }),
    );
    expect(memberships.get(`fixture-owner-sub:${existingWorkspace.id}`)).toMatchObject({
      role: WorkspaceRole.OWNER,
      status: MembershipStatus.ACTIVE,
      isDefault: true,
    });
    expect(memberships.has(`fixture-owner-sub:${orgId}`)).toBe(false);
  });

  it('maps non-owner entitlement roles to MEMBER and does not touch another workspace', async () => {
    const otherWorkspace = { id: 'other-workspace', slug: 'other-workspace', displayName: 'Other' };
    const otherMembership = {
      userKey: 'fixture-member-sub',
      workspaceId: otherWorkspace.id,
      role: WorkspaceRole.ADMIN,
      status: MembershipStatus.ACTIVE,
      isDefault: true,
    };
    const { prisma, memberships } = makePrisma({
      workspaces: [otherWorkspace],
      memberships: [otherMembership],
    });
    const service = new WorkspaceProvisioningService(prisma);

    const result = await service.ensureEntitledWorkspace({
      user: user('fixture-member', 'fixture-member-sub'),
      entitlement: { orgId, role: 'member' },
    });

    expect(result.membership.role).toBe(WorkspaceRole.MEMBER);
    expect(result.membership.isDefault).toBe(false);
    expect(memberships.get(`fixture-member-sub:${otherWorkspace.id}`)).toMatchObject({
      role: WorkspaceRole.ADMIN,
      isDefault: true,
    });
  });

  it('uses an incremented slug when org-<id8> is already taken', async () => {
    const taken = { id: 'other-org', slug: 'org-6e40af62', displayName: 'Existing Org' };
    const { prisma, workspaces } = makePrisma({ workspaces: [taken] });
    const service = new WorkspaceProvisioningService(prisma);

    await service.ensureEntitledWorkspace({
      user: user('fixture-member', 'fixture-member-sub'),
      entitlement: { orgId, role: 'member' },
    });

    expect(workspaces.get(orgId)?.slug).toBe('org-6e40af62-2');
    expect(workspaces.get('other-org')?.slug).toBe('org-6e40af62');
  });

  describe('an existing membership at sign-in', () => {
    const existing = (status: MembershipStatus, role: WorkspaceRole = WorkspaceRole.MEMBER) =>
      makePrisma({
        workspaces: [{ id: orgId, slug: 'org-6e40af62', opsCenterOrgId: orgId, status: 'active' }],
        memberships: [
          { userKey: 'fixture-member-sub', workspaceId: orgId, role, status, isDefault: true },
        ],
      });
    const member = user('fixture-member', 'fixture-member-sub');

    it('keeps a SUSPENDED membership suspended, and the request-time check refuses it', async () => {
      const { prisma, tx, memberships } = existing(MembershipStatus.SUSPENDED);
      const service = new WorkspaceProvisioningService(prisma);

      const result = await service.ensureEntitledWorkspace({
        user: member,
        entitlement: { orgId, role: 'member' },
      });

      expect(result.membership.status).toBe(MembershipStatus.SUSPENDED);
      expect(memberships.get(`fixture-member-sub:${orgId}`)?.status).toBe(
        MembershipStatus.SUSPENDED,
      );
      expect(tx.membership.update).not.toHaveBeenCalled();

      const requestTime = new MembershipService(
        { membership: tx.membership } as unknown as PrismaService,
        new ConfigService({ EMAIL_OPS_TENANCY_ENABLED: 'true' }),
      );
      await expect(requestTime.isActiveMember(member, orgId)).resolves.toBe(false);
    });

    it('a SUSPENDED member promoted by the entitlement moves up in role but stays suspended', async () => {
      const { prisma, memberships } = existing(MembershipStatus.SUSPENDED);
      const service = new WorkspaceProvisioningService(prisma);

      await service.ensureEntitledWorkspace({
        user: member,
        entitlement: { orgId, role: 'owner' },
      });

      expect(memberships.get(`fixture-member-sub:${orgId}`)).toMatchObject({
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.SUSPENDED,
      });
    });

    // EOREM-2. This used to read "returns a REVOKED membership to ACTIVE on a
    // positive control-plane answer": that was the hole. A removal leaves a
    // REVOKED row, and the person's next entitled sign-in brought them back.
    it('leaves a REVOKED membership REVOKED, whatever the control plane answers', async () => {
      for (const entitledRole of ['member', 'owner']) {
        const { prisma, tx, memberships } = existing(MembershipStatus.REVOKED);
        const before = { ...memberships.get(`fixture-member-sub:${orgId}`) };
        const service = new WorkspaceProvisioningService(prisma);

        const result = await service.ensureEntitledWorkspace({
          user: member,
          entitlement: { orgId, role: entitledRole },
        });

        expect(result.membership.status).toBe(MembershipStatus.REVOKED);
        // Not one field of the row moved: no status, no role raise.
        expect(memberships.get(`fixture-member-sub:${orgId}`)).toEqual(before);
        expect(tx.membership.update).not.toHaveBeenCalled();
        expect(tx.membership.create).not.toHaveBeenCalled();

        const requestTime = new MembershipService(
          { membership: tx.membership } as unknown as PrismaService,
          new ConfigService({ EMAIL_OPS_TENANCY_ENABLED: 'true' }),
        );
        await expect(requestTime.isActiveMember(member, orgId)).resolves.toBe(false);
      }
    });

    it('a removal that commits between the read and the role write still wins', async () => {
      const { prisma, tx, memberships } = existing(MembershipStatus.ACTIVE);
      // The row is read ACTIVE, then a removal commits before the write.
      tx.membership.findUnique.mockImplementationOnce(async ({ where }: any) => {
        const key = where.userKey_workspaceId;
        const row = memberships.get(`${key.userKey}:${key.workspaceId}`);
        const seen = { ...row };
        row.status = MembershipStatus.REVOKED;
        return seen;
      });
      await new WorkspaceProvisioningService(prisma).ensureEntitledWorkspace({
        user: member,
        entitlement: { orgId, role: 'owner' },
      });
      expect(memberships.get(`fixture-member-sub:${orgId}`)).toMatchObject({
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.REVOKED,
      });
    });

    it('a REVOKED row in another workspace does not cost the default flag', async () => {
      const { prisma, memberships } = makePrisma({
        workspaces: [{ id: 'gone-workspace', slug: 'gone', displayName: 'Gone' }],
        memberships: [
          {
            userKey: 'fixture-member-sub',
            workspaceId: 'gone-workspace',
            role: WorkspaceRole.VIEWER,
            status: MembershipStatus.REVOKED,
            isDefault: false,
          },
        ],
      });
      await new WorkspaceProvisioningService(prisma).ensureEntitledWorkspace({
        user: member,
        entitlement: { orgId, role: 'member' },
      });
      expect(memberships.get(`fixture-member-sub:${orgId}`)).toMatchObject({
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      });
      expect(memberships.get('fixture-member-sub:gone-workspace')?.status).toBe(
        MembershipStatus.REVOKED,
      );
    });

    it('never moves a role down, whatever the status', async () => {
      for (const status of [
        MembershipStatus.ACTIVE,
        MembershipStatus.SUSPENDED,
        MembershipStatus.REVOKED,
      ]) {
        const { prisma, memberships } = existing(status, WorkspaceRole.ADMIN);
        const service = new WorkspaceProvisioningService(prisma);
        await service.ensureEntitledWorkspace({
          user: member,
          entitlement: { orgId, role: 'member' },
        });
        expect(memberships.get(`fixture-member-sub:${orgId}`)?.role).toBe(WorkspaceRole.ADMIN);
      }
    });
  });
});

describe('stored org entitlement row (AUD-EO-4)', () => {
  const orgId = '0190a000-7e57-7000-8000-00000000e404';

  it('ensureEntitledWorkspace persists the verified snapshot on Workspace.entitlementCache', async () => {
    const { prisma, workspaces } = makePrisma();
    const service = new WorkspaceProvisioningService(prisma);
    await service.ensureEntitledWorkspace({
      user: user('fixture-owner', 'fixture-owner-sub'),
      entitlement: { orgId, role: 'owner', entitlements: ['email_ops_access'] },
    });
    expect(workspaces.get(orgId).entitlementCache).toMatchObject({
      orgId,
      entitlements: ['email_ops_access'],
    });
  });

  it('recordOrgEntitlements rewrites only the workspace mapped to that org', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const service = new WorkspaceProvisioningService({
      workspace: { updateMany },
    } as unknown as PrismaService);
    await service.recordOrgEntitlements({ orgId, entitlements: ['calendar_access'] });
    expect(updateMany).toHaveBeenCalledWith({
      where: { opsCenterOrgId: orgId },
      data: {
        entitlementCache: expect.objectContaining({ orgId, entitlements: ['calendar_access'] }),
      },
    });
  });

  it('recordOrgEntitlements writes nothing without an org id', async () => {
    const updateMany = jest.fn();
    const service = new WorkspaceProvisioningService({
      workspace: { updateMany },
    } as unknown as PrismaService);
    await service.recordOrgEntitlements({ orgId: ' ', entitlements: [] });
    expect(updateMany).not.toHaveBeenCalled();
  });
});
