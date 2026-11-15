import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MembershipService } from '../common/workspace/membership.service';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { WorkspacesService } from './workspaces.service';

const DB_URL = TEST_DATABASE_URL;

describe('WorkspacesService calendar backend settings (integration)', () => {
  let prisma: PrismaService;
  let membership: MembershipService;
  let service: WorkspacesService;
  let config: ConfigService;
  let connected = false;
  const workspaceIds: string[] = [];
  const userIds: string[] = [];

  async function fixture(role: WorkspaceRole = WorkspaceRole.OWNER) {
    const id = randomUUID();
    const user = await prisma.user.create({
      data: {
        id,
        keycloakId: `calendar-backend-${id}`,
        email: `calendar-backend-${id}@example.com`,
        username: `calendar-backend-${id}`,
      },
    });
    userIds.push(user.id);
    const workspace = await prisma.workspace.create({
      data: {
        id: `calendar-backend-${id}`,
        slug: `calendar-backend-${id}`,
        displayName: 'Calendar Backend Test',
      },
    });
    workspaceIds.push(workspace.id);
    await prisma.membership.create({
      data: {
        userKey: user.keycloakId!,
        workspaceId: workspace.id,
        role,
        status: MembershipStatus.ACTIVE,
      },
    });
    return { user, workspace };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    connected = true;
    config = new ConfigService({ CALENDAR_BACKEND_OPERATOR_SWITCH: 'enabled' });
    membership = new MembershipService(prisma, config);
    service = new WorkspacesService(prisma, membership, undefined, config);
  });

  afterAll(async () => {
    if (!prisma || !connected) return;
    await prisma.workspace.deleteMany({ where: { id: { in: workspaceIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  it('new_and_existing_workspace_default_legacy', async () => {
    const created = await fixture();
    expect((await prisma.workspace.findUniqueOrThrow({ where: { id: created.workspace.id } })).calendarBackend).toBe(
      'legacy',
    );

    const second = await fixture(WorkspaceRole.MEMBER);
    const raw = await prisma.$queryRaw<Array<{ calendarBackend: string }>>`
      SELECT "calendarBackend" FROM "workspaces" WHERE id = ${second.workspace.id}
    `;
    expect(raw).toEqual([{ calendarBackend: 'legacy' }]);
  });

  it('workspace_setting_survives_restart', async () => {
    const { user, workspace } = await fixture();
    await expect(
      service.updateWorkspaceSettings(workspace.id, user, { calendarBackend: 'core' }),
    ).resolves.toEqual({ calendar_backend: 'core' });

    const restartedPrisma = new PrismaService();
    await restartedPrisma.$connect();
    try {
      const restartedMembership = new MembershipService(restartedPrisma, config);
      const restartedService = new WorkspacesService(restartedPrisma, restartedMembership, undefined, config);
      await expect(restartedService.getWorkspaceSettings(workspace.id, user)).resolves.toEqual({
        calendar_backend: 'core',
      });
    } finally {
      await restartedPrisma.$disconnect();
    }
  });

  it('workspace_settings_authorization', async () => {
    const { user: ownerUser, workspace } = await fixture();
    const memberFixture = await fixture(WorkspaceRole.MEMBER);
    await prisma.membership.create({
      data: {
        userKey: memberFixture.user.keycloakId!,
        workspaceId: workspace.id,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
      },
    });

    await expect(service.getWorkspaceSettings(workspace.id, memberFixture.user)).resolves.toEqual({
      calendar_backend: 'legacy',
    });
    await expect(
      service.updateWorkspaceSettings(workspace.id, memberFixture.user, { calendarBackend: 'core' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(service.updateWorkspaceSettings(workspace.id, ownerUser, { calendarBackend: 'core' })).resolves.toEqual(
      { calendar_backend: 'core' },
    );
  });

  it('other_workspace_cannot_switch', async () => {
    const first = await fixture();
    const second = await fixture();

    await expect(
      service.updateWorkspaceSettings(second.workspace.id, first.user, { calendarBackend: 'core' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(service.getWorkspaceSettings(second.workspace.id, second.user)).resolves.toEqual({
      calendar_backend: 'legacy',
    });
  });
});
