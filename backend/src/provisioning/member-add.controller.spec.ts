import { BadRequestException } from '@nestjs/common';
import { WorkspaceRole } from '@prisma/client';
import { WorkspaceProvisioningController } from './workspace-provisioning.controller';

/** EO-MEMBER-ADD-1: the route's body is strict; the service is exercised on PostgreSQL. */
describe('POST provisioning/workspaces/:id/members (body)', () => {
  const add = jest.fn(async () => ({
    workspace_id: 'w',
    subject: 's',
    role: 'member',
    status: 'active',
  }));
  const provisioning = { findMappedById: jest.fn(async (id: string) => ({ id })) };
  const controller = new WorkspaceProvisioningController(
    provisioning as any,
    {} as any,
    { add } as any,
  );
  const good = { subject: ' sub-1 ', role: 'Member', eventAt: '2026-12-22T10:00:00Z' };

  beforeEach(() => add.mockClear());

  it('passes the trimmed subject, the role and the parsed eventAt to the service', async () => {
    await controller.addMember('ws-1', good);
    expect(add).toHaveBeenCalledWith(
      'ws-1',
      'sub-1',
      WorkspaceRole.MEMBER,
      new Date('2026-12-22T10:00:00Z'),
    );
  });

  it.each([
    ['no body', undefined],
    ['no subject', { ...good, subject: undefined }],
    ['an empty subject', { ...good, subject: '  ' }],
    ['a subject over 255 characters', { ...good, subject: 'x'.repeat(256) }],
    ['no role', { ...good, role: undefined }],
    ['an unknown role', { ...good, role: 'root' }],
    ['no eventAt', { ...good, eventAt: undefined }],
    ['an eventAt without a zone', { ...good, eventAt: '2026-12-22T10:00:00' }],
  ])('%s is a 400 and reaches no service', async (_label, body) => {
    await expect(controller.addMember('ws-1', body as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(add).not.toHaveBeenCalled();
  });
});
