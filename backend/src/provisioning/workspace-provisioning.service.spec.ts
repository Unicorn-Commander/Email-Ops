import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { WorkspaceProvisioningService } from './workspace-provisioning.service';

function makePrisma(seed: any[] = []) {
  const rows = new Map(seed.map((row) => [row.id, { ...row }]));
  const prisma: any = {
    workspace: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.opsCenterOrgId) {
          return (
            [...rows.values()].find((row) => row.opsCenterOrgId === where.opsCenterOrgId) ?? null
          );
        }
        if (where.slug) return [...rows.values()].find((row) => row.slug === where.slug) ?? null;
        return rows.get(where.id) ?? null;
      }),
      findMany: jest.fn(async () => [...rows.values()]),
      create: jest.fn(async ({ data }: any) => {
        const row = { ...data, createdAt: new Date(), updatedAt: new Date() };
        rows.set(row.id, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = rows.get(where.id)!;
        Object.assign(row, data);
        return row;
      }),
    },
  };
  return { prisma, rows };
}

const org = '0190a000-7e57-7000-8000-00000000abcd';

describe('WorkspaceProvisioningService', () => {
  it('upserts by Ops-Center org and returns the same workspace id', async () => {
    const { prisma } = makePrisma();
    const service = new WorkspaceProvisioningService(prisma);
    const first = await service.createOrGet({ orgId: org, displayName: 'Lantern Harbor' });
    const second = await service.createOrGet({ orgId: org, displayName: 'Changed Name' });

    expect(second.workspace_id).toBe(first.workspace_id);
    expect(second.display_name).toBe('Lantern Harbor');
    expect(prisma.workspace.create).toHaveBeenCalledTimes(1);
  });

  it('reads suspended workspaces but refuses metadata writes with a problem response', async () => {
    const { prisma } = makePrisma([
      {
        id: 'workspace-1',
        opsCenterOrgId: org,
        slug: 'lantern-harbor',
        displayName: 'Lantern Harbor',
        status: 'suspended',
      },
    ]);
    const service = new WorkspaceProvisioningService(prisma);
    await expect(service.get(org)).resolves.toMatchObject({ status: 'suspended' });
    await expect(service.patch({ orgId: org, displayName: 'Nope' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    try {
      await service.patch({ orgId: org, displayName: 'Nope' });
    } catch (error) {
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        type: expect.stringContaining('/problems/workspace-inactive'),
        status: 403,
        workspace_status: 'suspended',
      });
    }
  });

  it('replays POST for a suspended workspace without writing (never an error)', async () => {
    const { prisma } = makePrisma([
      {
        id: 'workspace-1',
        opsCenterOrgId: org,
        slug: 'lantern-harbor',
        displayName: 'Lantern Harbor',
        status: 'suspended',
      },
    ]);
    const service = new WorkspaceProvisioningService(prisma);
    await expect(
      service.createOrGet({ orgId: org, displayName: 'Changed' }),
    ).resolves.toMatchObject({
      workspace_id: 'workspace-1',
      status: 'suspended',
      display_name: 'Lantern Harbor',
    });
    expect(prisma.workspace.create).not.toHaveBeenCalled();
    expect(prisma.workspace.update).not.toHaveBeenCalled();
  });

  it('falls back to a derived slug when the control plane slug does not fit', async () => {
    const { prisma } = makePrisma();
    const view = await new WorkspaceProvisioningService(prisma).createOrGet({
      orgId: org,
      slug: 'Harbor_Lights!',
    });
    expect(view.slug).toBe('org-0190a000');
  });

  it('refuses a workspace_id outside the contract shape', async () => {
    const { prisma } = makePrisma();
    await expect(
      new WorkspaceProvisioningService(prisma).createOrGet({ orgId: org, workspaceId: '-bad id' }),
    ).rejects.toThrow(/workspace_id/);
  });

  it('returns 404 for an unknown organization', async () => {
    const { prisma } = makePrisma();
    await expect(new WorkspaceProvisioningService(prisma).get(org)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('EO-STATE r2-1: a status-changing PATCH takes the workspace row FOR UPDATE before writing', async () => {
    const { prisma, rows } = makePrisma([
      {
        id: 'workspace-1',
        opsCenterOrgId: org,
        slug: 'lantern-harbor',
        displayName: 'Lantern Harbor',
        status: 'active',
      },
    ]);
    const statements: string[] = [];
    prisma.$transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
          statements.push(
            strings.reduce((acc, part, i) => acc + part + String(values[i] ?? ''), ''),
          );
          return Promise.resolve(1);
        },
        workspace: prisma.workspace,
      }),
    );
    const view = await new WorkspaceProvisioningService(prisma).patch({
      orgId: org,
      status: 'suspended',
    });
    expect(view.status).toBe('suspended');
    expect(rows.get('workspace-1')!.status).toBe('suspended');
    // The lock statement ran first, on the workspace row, FOR UPDATE: the send
    // hand-off re-check takes the same row FOR SHARE, so a lock committed
    // before that re-check is always seen by it.
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('FOR UPDATE');
    expect(statements[0]).toContain('workspaces');
  });

  it('EO-STATE r2-1: a metadata-only PATCH writes without the lifecycle lock', async () => {
    const { prisma } = makePrisma([
      {
        id: 'workspace-1',
        opsCenterOrgId: org,
        slug: 'lantern-harbor',
        displayName: 'Lantern Harbor',
        status: 'active',
      },
    ]);
    prisma.$transaction = jest.fn();
    const view = await new WorkspaceProvisioningService(prisma).patch({
      orgId: org,
      displayName: 'New Name',
    });
    expect(view.display_name).toBe('New Name');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.workspace.update).toHaveBeenCalledTimes(1);
  });
});
