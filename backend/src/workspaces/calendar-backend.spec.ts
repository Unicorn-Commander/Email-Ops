import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { WorkspacesService } from './workspaces.service';

const WORKSPACE_ID = 'calendar-backend-unit';
const owner = {
  id: 'calendar-owner-id',
  keycloakId: 'calendar-owner',
  email: 'calendar-owner@example.com',
  username: 'calendar-owner',
} as User;
const member = {
  id: 'calendar-member-id',
  keycloakId: 'calendar-member',
  email: 'calendar-member@example.com',
  username: 'calendar-member',
} as User;
const admin = {
  id: 'calendar-admin-id',
  keycloakId: 'calendar-admin',
  email: 'calendar-admin@example.com',
  username: 'calendar-admin',
} as User;
const stranger = {
  id: 'calendar-stranger-id',
  keycloakId: 'calendar-stranger',
  email: 'calendar-stranger@example.com',
  username: 'calendar-stranger',
} as User;

function makeService(
  role: WorkspaceRole = WorkspaceRole.OWNER,
  operatorSwitch: string | undefined = 'enabled',
) {
  const prisma = {
    membership: {
      findFirst: jest.fn().mockResolvedValue({ role, status: MembershipStatus.ACTIVE }),
    },
    workspace: {
      findUnique: jest.fn().mockResolvedValue({ calendarBackend: 'legacy' }),
      update: jest.fn().mockImplementation(async ({ data }: { data: { calendarBackend: string } }) => data),
    },
  };
  const membership = {
    assertWorkspaceWritable: jest.fn(),
  };
  const service = new WorkspacesService(
    prisma as never,
    membership as never,
    undefined,
    new ConfigService({ CALENDAR_BACKEND_OPERATOR_SWITCH: operatorSwitch }),
  );
  jest.spyOn((service as any).logger, 'log').mockImplementation();
  return {
    service,
    prisma,
    membership,
  };
}

describe('workspace calendar backend settings', () => {
  it('only_legacy_or_core', async () => {
    const { service, prisma } = makeService();

    await expect(
      service.updateWorkspaceSettings(WORKSPACE_ID, owner, { calendarBackend: 'core' }),
    ).resolves.toEqual({ calendar_backend: 'core' });
    await expect(
      service.updateWorkspaceSettings(WORKSPACE_ID, owner, { calendarBackend: 'other' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.workspace.update).toHaveBeenCalledTimes(1);
  });

  it('workspace_settings_authorization', async () => {
    const memberService = makeService(WorkspaceRole.MEMBER);
    await expect(memberService.service.getWorkspaceSettings(WORKSPACE_ID, member)).resolves.toEqual({
      calendar_backend: 'legacy',
    });
    await expect(
      memberService.service.updateWorkspaceSettings(WORKSPACE_ID, member, { calendarBackend: 'core' }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    const strangerService = makeService();
    strangerService.prisma.membership.findFirst.mockResolvedValue(null);
    await expect(
      strangerService.service.getWorkspaceSettings(WORKSPACE_ID, stranger),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('selection_does_not_open_write_gate', async () => {
    const { service, prisma, membership } = makeService();

    await service.updateWorkspaceSettings(WORKSPACE_ID, owner, { calendarBackend: 'core' });

    expect(membership.assertWorkspaceWritable).not.toHaveBeenCalled();
    expect(prisma.workspace.update).toHaveBeenCalledWith({
      where: { id: WORKSPACE_ID },
      data: { calendarBackend: 'core' },
      select: { calendarBackend: true },
    });
  });

  it('operator_switch_requires_enabled_owner_and_workspace_membership', async () => {
    const disabledOwner = makeService(WorkspaceRole.OWNER, 'disabled');
    await expect(
      disabledOwner.service.updateWorkspaceSettings(WORKSPACE_ID, owner, { calendarBackend: 'core' }),
    ).rejects.toMatchObject({ status: 403, message: 'The calendar backend is changed by the operator during cutover.' });
    expect(disabledOwner.prisma.workspace.update).not.toHaveBeenCalled();

    const disabledAdmin = makeService(WorkspaceRole.ADMIN, 'disabled');
    await expect(
      disabledAdmin.service.updateWorkspaceSettings(WORKSPACE_ID, admin, { calendarBackend: 'core' }),
    ).rejects.toMatchObject({ status: 403 });
    expect(disabledAdmin.prisma.workspace.update).not.toHaveBeenCalled();

    const enabledAdmin = makeService(WorkspaceRole.ADMIN, 'enabled');
    await expect(
      enabledAdmin.service.updateWorkspaceSettings(WORKSPACE_ID, admin, { calendarBackend: 'core' }),
    ).rejects.toMatchObject({ status: 403 });
    expect(enabledAdmin.prisma.workspace.update).not.toHaveBeenCalled();

    const enabledOwner = makeService(WorkspaceRole.OWNER, 'enabled');
    await expect(
      enabledOwner.service.updateWorkspaceSettings(WORKSPACE_ID, owner, { calendarBackend: 'core' }),
    ).resolves.toEqual({ calendar_backend: 'core' });
    expect(enabledOwner.prisma.workspace.update).toHaveBeenCalledTimes(1);
    expect((enabledOwner.service as any).logger.log).toHaveBeenCalledWith(
      'calendar backend switch workspace=calendar-backend-unit caller=calendar-owner from=legacy to=core',
    );

    const otherWorkspaceOwner = makeService(WorkspaceRole.OWNER, 'enabled');
    otherWorkspaceOwner.prisma.membership.findFirst.mockResolvedValue(null);
    await expect(
      otherWorkspaceOwner.service.updateWorkspaceSettings('another-workspace', owner, {
        calendarBackend: 'core',
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(otherWorkspaceOwner.prisma.workspace.update).not.toHaveBeenCalled();
  });
});
