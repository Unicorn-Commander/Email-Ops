import { ForbiddenException } from '@nestjs/common';
import { User } from '@prisma/client';
import { CalendarDevicesController } from './calendar-devices.controller';
import { CalendarDevicesService } from './calendar-devices.service';
import { CalendarService } from './calendar.service';
import { CalendarIdentityError } from '../auth/keycloak-broker.service';

const human = { id: 'human-1', keycloakId: 'human-key' } as User;

function controller(backend: 'legacy' | 'core' = 'legacy') {
  const devices = {
    list: jest.fn().mockResolvedValue({}),
    create: jest.fn().mockResolvedValue({}),
    revoke: jest.fn().mockResolvedValue({}),
  };
  const calendar = {
    calendarBackend: jest.fn().mockResolvedValue(backend),
    deviceStatus: jest.fn().mockResolvedValue({ devices: [] }),
    enrollDevice: jest.fn().mockResolvedValue({ id: 'core-device-1' }),
    revokeDevice: jest.fn().mockResolvedValue({ confirmed: true }),
  };
  return {
    controller: new CalendarDevicesController(
      devices as unknown as CalendarDevicesService,
      calendar as unknown as CalendarService,
    ),
    devices,
    calendar,
  };
}

describe('CalendarDevicesController', () => {
  it.each([
    [
      'list',
      (c: CalendarDevicesController, request: any) =>
        c.list('workspace-1', human, request, { mailboxId: 'mailbox-1' }),
    ],
    [
      'create',
      (c: CalendarDevicesController, request: any) =>
        c.create('workspace-1', human, request, { mailboxId: 'mailbox-1', label: 'Phone' }),
    ],
    [
      'revoke',
      (c: CalendarDevicesController, request: any) =>
        c.revoke('workspace-1', human, request, 'device-row-1'),
    ],
  ])('rejects machine identities from %s', async (_name, call) => {
    const c = controller().controller;
    await expect(call(c, { user: { ...human, __patAuth: { scopes: [] } } })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(call(c, { user: { ...human, __isFederationActor: true } })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('passes a human create through to the service', async () => {
    const c = controller().controller;
    const result = await c.create(
      'workspace-1',
      human,
      { user: human } as any,
      { mailboxId: 'mailbox-1', label: 'Phone' },
      'retry-key',
    );
    expect(result).toEqual({});
  });

  it('core_devices_without_mailbox', async () => {
    const { controller: c, devices, calendar } = controller('core');
    const request = { user: human, headers: { cookie: 'access_token=fixture' } } as any;
    await expect(c.list('workspace-1', human, request, {})).resolves.toEqual({ devices: [] });
    await expect(
      c.create('workspace-1', human, request, { label: 'Phone' }, 'retry-key'),
    ).resolves.toEqual({ id: 'core-device-1' });
    await expect(c.revoke('workspace-1', human, request, 'core-device-1')).resolves.toEqual({
      confirmed: true,
    });
    expect(calendar.enrollDevice).toHaveBeenCalledWith(
      'workspace-1',
      expect.anything(),
      { label: 'Phone' },
      request,
      'retry-key',
    );
    expect(devices.list).not.toHaveBeenCalled();
    expect(devices.create).not.toHaveBeenCalled();
    expect(devices.revoke).not.toHaveBeenCalled();
  });

  it('legacy_devices_unchanged', async () => {
    const { controller: c, devices, calendar } = controller();
    const request = { user: human } as any;
    await c.list('workspace-1', human, request, { mailboxId: 'mailbox-1' });
    await c.create('workspace-1', human, request, { mailboxId: 'mailbox-1', label: 'Phone' });
    await c.revoke('workspace-1', human, request, 'device-row-1');
    expect(devices.list).toHaveBeenCalledWith('workspace-1', expect.anything(), 'mailbox-1');
    expect(devices.create).toHaveBeenCalledWith(
      'workspace-1',
      expect.anything(),
      'human-1',
      { mailboxId: 'mailbox-1', label: 'Phone' },
      undefined,
    );
    expect(devices.revoke).toHaveBeenCalledWith('workspace-1', expect.anything(), 'device-row-1');
    expect(calendar.deviceStatus).not.toHaveBeenCalled();
  });

  it('pat_on_core_devices_still_401', async () => {
    const { controller: c, calendar, devices } = controller('core');
    calendar.deviceStatus.mockRejectedValue(
      new CalendarIdentityError(401, 'calendar_reauthentication_required'),
    );
    const request = { user: { ...human, __patAuth: { scopes: [] } }, headers: {} } as any;
    await expect(c.list('workspace-1', human, request, {})).rejects.toMatchObject({
      code: 'calendar_reauthentication_required',
    });
    expect(devices.list).not.toHaveBeenCalled();
  });
});
