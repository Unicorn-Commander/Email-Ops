import { ForbiddenException } from '@nestjs/common';
import { User } from '@prisma/client';
import { CalendarDevicesController } from './calendar-devices.controller';
import { CalendarDevicesService } from './calendar-devices.service';
import { CalendarService } from './calendar.service';

const human = { id: 'human-1', keycloakId: 'human-key' } as User;

function controller(backend: 'legacy' | 'core' = 'legacy') {
  const devices = {
    list: jest.fn().mockResolvedValue({}),
    create: jest.fn().mockResolvedValue({}),
    revoke: jest.fn().mockResolvedValue({}),
  };
  const calendar = {
    calendarBackend: jest.fn().mockResolvedValue(backend),
    enrollDevice: jest.fn().mockResolvedValue({ id: 'core-device-1' }),
    revokeDevice: jest.fn().mockResolvedValue({ confirmed: true }),
  };
  const core = {
    deviceStatus: jest.fn().mockResolvedValue({ data: [], next_cursor: null }),
  };
  return {
    controller: new CalendarDevicesController(
      devices as unknown as CalendarDevicesService,
      calendar as unknown as CalendarService,
      core as never,
    ),
    devices,
    calendar,
    core,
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
    const { controller: c, devices, calendar, core } = controller('core');
    const request = { user: human, headers: { cookie: 'access_token=fixture' } } as any;
    await expect(c.list('workspace-1', human, request, {})).resolves.toEqual({
      data: [],
      next_cursor: null,
    });
    expect(core.deviceStatus).toHaveBeenCalledWith(request, 'workspace-1', {
      limit: undefined,
      cursor: undefined,
    });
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

  it('forwards core paging and returns the continuation', async () => {
    const { controller: c, core } = controller('core');
    const request = { user: human } as any;
    core.deviceStatus.mockResolvedValue({
      data: [{ id: 'fictional-device' }],
      next_cursor: 'next',
    });
    await expect(
      c.list('workspace-1', human, request, { cursor: 'previous', limit: '2' }),
    ).resolves.toEqual({ data: [{ id: 'fictional-device' }], next_cursor: 'next' });
    expect(core.deviceStatus).toHaveBeenCalledWith(request, 'workspace-1', {
      limit: 2,
      cursor: 'previous',
    });
  });

  it('rejects malformed core paging with 400', async () => {
    const { controller: c, core } = controller('core');
    const request = { user: human } as any;
    await expect(c.list('workspace-1', human, request, { limit: '0' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      c.list('workspace-1', human, request, { cursor: 'x'.repeat(2049) }),
    ).rejects.toMatchObject({ status: 400 });
    expect(core.deviceStatus).not.toHaveBeenCalled();
  });

  it('legacy_devices_unchanged', async () => {
    const { controller: c, devices, calendar } = controller();
    const request = { user: human } as any;
    await c.list('workspace-1', human, request, {
      mailboxId: 'mailbox-1',
      cursor: 'ignored',
      limit: 'invalid',
    });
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
  });

  async function expectCoreDeviceRoutesForbidden(request: any) {
    const { controller: c, calendar, devices, core } = controller('core');
    const calls = [
      () => c.list('workspace-1', human, request, { limit: 'invalid' }),
      () => c.create('workspace-1', human, request, { label: 'Phone' }),
      () => c.revoke('workspace-1', human, request, 'core-device-1'),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({ status: 403 });
    }
    expect(calendar.calendarBackend).not.toHaveBeenCalled();
    expect(core.deviceStatus).not.toHaveBeenCalled();
    expect(calendar.enrollDevice).not.toHaveBeenCalled();
    expect(calendar.revokeDevice).not.toHaveBeenCalled();
    expect(devices.list).not.toHaveBeenCalled();
    expect(devices.create).not.toHaveBeenCalled();
    expect(devices.revoke).not.toHaveBeenCalled();
  }

  it('pat_on_core_devices_403', async () => {
    await expectCoreDeviceRoutesForbidden({
      user: { ...human, __patAuth: { scopes: [] } },
      headers: { cookie: 'access_token=fixture' },
    });
  });

  it('federation_on_core_devices_403', async () => {
    await expectCoreDeviceRoutesForbidden({
      user: { ...human, __isFederationActor: true },
      headers: { cookie: 'access_token=fixture' },
    });
  });
});
