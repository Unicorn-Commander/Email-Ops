import { BadRequestException, ForbiddenException } from '@nestjs/common';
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
const stranger = {
  id: 'calendar-stranger-id',
  keycloakId: 'calendar-stranger',
  email: 'calendar-stranger@example.com',
  username: 'calendar-stranger',
} as User;

function makeService(role: WorkspaceRole = WorkspaceRole.OWNER) {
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
  return {
    service: new WorkspacesService(prisma as never, membership as never),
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
});
