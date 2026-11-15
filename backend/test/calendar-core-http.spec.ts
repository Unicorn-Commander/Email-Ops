import { CalendarService } from '../src/calendar/calendar.service';

const start = '2026-11-15T10:00:00Z';
const end = '2026-11-15T11:00:00Z';

function fixture(reply: unknown = { data: [], next_cursor: null }) {
  const prisma = {
    withWorkspace: jest.fn(async (_id: string, _uid: string | null, run: (tx: unknown) => unknown) =>
      run({ workspace: { findUnique: jest.fn().mockResolvedValue({ calendarBackend: 'core' }) } }),
    ),
  };
  const core = { request: jest.fn().mockResolvedValue(reply) };
  const legacy = { listCalendars: jest.fn(), listEvents: jest.fn(), freeBusy: jest.fn() };
  return {
    service: new CalendarService(prisma as never, legacy as never, {} as never, core as never),
    core,
    legacy,
  };
}

describe('Calendar core HTTP mapping', () => {
  it('calendar_list_page', async () => {
    const x = fixture({ data: [{ id: 'calendar-1', display_name: 'Personal', timezone: 'UTC' }], next_cursor: null });
    await expect(x.service.listCalendars('workspace-1', 'person-1', 'account-1', {})).resolves.toMatchObject([
      { id: 'calendar-1', display_name: 'Personal' },
    ]);
    expect(x.core.request.mock.calls[0][1]).toMatchObject({ method: 'GET', path: '/v1/calendars' });
  });

  it('event_master_and_occurrence_range', async () => {
    const x = fixture();
    await x.service.listEvents('workspace-1', 'person-1', {
      mailbox_id: 'account-1', calendar_id: 'calendar-1', start, end, timezone: 'America/New_York',
    }, {});
    expect(x.core.request.mock.calls[0][1]).toMatchObject({
      method: 'GET',
      path: '/v1/calendars/calendar-1/occurrences?from_date=2026-11-15&until_date=2026-11-16&time_zone=America%2FNew_York',
    });
  });

  it('create_date_and_zoned_event', async () => {
    const x = fixture({ data: { id: 'event-1', uid: 'uid-1', calendar_id: 'calendar-1', dates: { start: '2026-11-15', end_exclusive: '2026-11-17' }, jscalendar: { title: 'Holiday' }, etag: '"e1"' } });
    await x.service.createEvent('workspace-1', 'person-1', { mailbox_id: 'account-1', calendar_id: 'calendar-1', uid: 'uid-1', summary: 'Holiday', start: '2026-11-15', end: '2026-11-17', all_day: true, timezone: 'Pacific/Kiritimati' }, {});
    expect(x.core.request.mock.calls[0][1]).toMatchObject({
      method: 'POST', path: '/v1/calendars/calendar-1/events',
      body: { uid: 'uid-1', dates: { start: '2026-11-15', end_exclusive: '2026-11-17' }, jscalendar: { '@type': 'Event', title: 'Holiday', start: '2026-11-15T00:00:00', timeZone: null, showWithoutTime: true, duration: 'P2D' } },
    });
    expect(x.core.request.mock.calls[0][1].body).not.toHaveProperty('calendar_id');
  });

  it('patch_uses_jscalendar_and_etag', async () => {
    const x = fixture({ data: { id: 'event-1', uid: 'uid-1', calendar_id: 'calendar-1', etag: '"new"', timing: { start_local: '2026-11-15T10:00:00', time_zone: 'UTC', duration: 'PT1H' }, jscalendar: { title: 'Updated' } } });
    await x.service.updateEvent('workspace-1', 'person-1', { mailbox_id: 'account-1', calendar_id: 'calendar-1', event_id: 'event-1', etag: '"old"', uid: 'uid-1', summary: 'Updated', start, end, timezone: 'UTC' }, {});
    expect(x.core.request.mock.calls[0][1]).toMatchObject({ method: 'PATCH', path: '/v1/calendars/calendar-1/events/event-1', headers: { 'If-Match': '"old"' }, body: { patch: { title: 'Updated' } } });
  });

  it('delete_uses_calendar_id_and_etag', async () => {
    const x = fixture(undefined);
    await x.service.deleteEvent('workspace-1', 'person-1', { mailbox_id: 'account-1', calendar_id: 'calendar-1', event_id: 'event-1', etag: '"old"' }, {});
    expect(x.core.request.mock.calls[0][1]).toMatchObject({ method: 'DELETE', path: '/v1/calendars/calendar-1/events/event-1', headers: { 'If-Match': '"old"' } });
    expect(x.core.request.mock.calls[0][1]).not.toHaveProperty('body');
  });

  it('busy_and_slots_post_bodies', async () => {
    const x = fixture({ data: { calendars: [], slots: [] } });
    await x.service.freeBusy('workspace-1', 'person-1', { mailbox_id: 'account-1', calendar_id: 'calendar-1', start, end }, {});
    await x.service.findFreeTime('workspace-1', 'person-1', { mailbox_id: 'account-1', calendar_id: 'calendar-1', start, end, duration_minutes: 30 }, {});
    expect(x.core.request.mock.calls[0][1]).toMatchObject({ method: 'POST', path: '/v1/busy-query', body: { calendar_ids: ['calendar-1'] } });
    expect(x.core.request.mock.calls[1][1]).toMatchObject({ method: 'POST', path: '/v1/free-slots', body: { calendar_ids: ['calendar-1'], duration_minutes: 30 } });
  });
});
