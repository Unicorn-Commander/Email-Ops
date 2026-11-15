import { CalendarService } from './calendar.service';

describe('CalendarService core web surfaces', () => {
  it('passes the incoming request to device, feed, and default operations', async () => {
    const prisma = {
      withWorkspace: jest.fn(
        async (_workspace: string, _user: string, fn: (tx: unknown) => unknown) =>
          fn({
            workspace: { findUnique: jest.fn().mockResolvedValue({ calendarBackend: 'core' }) },
          }),
      ),
    };
    const core = {
      deviceStatus: jest.fn().mockResolvedValue({ devices: [] }),
      enrollDevice: jest.fn().mockResolvedValue({ id: 'device-1' }),
      calendarFeed: jest.fn().mockResolvedValue({ events: [] }),
      setDefaultCalendar: jest.fn().mockResolvedValue({ calendar_id: 'calendar-1' }),
      request: jest.fn().mockResolvedValue({ confirmed: true }),
    };
    const service = new CalendarService(prisma as never, {} as never, {} as never, core as never);
    const incoming = { headers: { cookie: 'access_token=fixture' } };

    await service.deviceStatus('workspace-1', 'person-1', incoming);
    await service.enrollDevice('workspace-1', 'person-1', { label: 'Phone' }, incoming, 'retry-1');
    await service.calendarFeed('workspace-1', 'person-1', incoming);
    await service.setDefaultCalendar('workspace-1', 'person-1', 'calendar-1', incoming, 'retry-2');
    await service.revokeDevice('workspace-1', 'person-1', 'device-1', incoming);

    expect(core.deviceStatus).toHaveBeenCalledWith(incoming, 'workspace-1');
    expect(core.enrollDevice).toHaveBeenCalledWith(
      incoming,
      'workspace-1',
      { label: 'Phone' },
      'retry-1',
    );
    expect(core.calendarFeed).toHaveBeenCalledWith(incoming, 'workspace-1');
    expect(core.setDefaultCalendar).toHaveBeenCalledWith(
      incoming,
      'workspace-1',
      'calendar-1',
      'retry-2',
    );
    expect(core.request).toHaveBeenCalledWith(
      incoming,
      expect.objectContaining({
        method: 'DELETE',
        path: '/v1/device-passwords/device-1',
        scope: 'calendar:devices',
      }),
    );
  });
});
