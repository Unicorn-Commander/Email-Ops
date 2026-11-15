import {
  CalendarCoreClient,
  CalendarCoreHttpError,
  coreCreateBody,
  coreRange,
} from '../src/calendar/core.client';
import { CalendarService } from '../src/calendar/calendar.service';

const start = '2026-11-15T10:00:00Z';
const end = '2026-11-15T11:00:00Z';

function fixture(reply: unknown = { data: [], next_cursor: null }) {
  const prisma = {
    withWorkspace: jest.fn(
      async (_id: string, _uid: string | null, run: (tx: unknown) => unknown) =>
        run({
          workspace: { findUnique: jest.fn().mockResolvedValue({ calendarBackend: 'core' }) },
        }),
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

function transport(responses: Response[]) {
  const user = { id: 'person-1', keycloakId: 'person-key', kcRefreshTokenEnc: 'fictional' };
  const exchange = jest
    .fn()
    .mockResolvedValueOnce({ accessToken: 'fictional-bearer-1', expiresIn: 60 })
    .mockResolvedValue({ accessToken: 'fictional-bearer-2', expiresIn: 60 });
  const client = new CalendarCoreClient(
    { get: () => 'https://calendar.example.com' } as never,
    { calendarSessionUser: jest.fn().mockResolvedValue(user) } as never,
    {
      calendarConfiguration: () => ({
        issuer: 'https://identity.example.com',
        clientId: 'calendar',
      }),
      refreshCalendarPerson: jest.fn().mockResolvedValue('fictional-person'),
      exchangeCalendarPerson: exchange,
    } as never,
    { isActiveMember: jest.fn().mockResolvedValue(true) } as never,
  );
  (client as unknown as { verifyPerson: jest.Mock }).verifyPerson = jest
    .fn()
    .mockResolvedValue(undefined);
  const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => responses.shift()!);
  return {
    client,
    fetchMock,
    exchange,
    incoming: { headers: { cookie: 'access_token=fictional-session' } },
  };
}

afterEach(() => jest.restoreAllMocks());

describe('Calendar core HTTP mapping', () => {
  it('calendar_list_page', async () => {
    const x = fixture({
      data: [{ id: 'calendar-1', display_name: 'Personal', timezone: 'UTC' }],
      next_cursor: null,
    });
    await expect(
      x.service.listCalendars('workspace-1', 'person-1', 'account-1', {}),
    ).resolves.toMatchObject([{ id: 'calendar-1', display_name: 'Personal' }]);
    expect(x.core.request.mock.calls[0][1]).toMatchObject({ method: 'GET', path: '/v1/calendars' });
  });

  it('event_master_and_occurrence_range', async () => {
    const x = fixture();
    x.core.request
      .mockResolvedValueOnce({
        data: [
          {
            id: 'event-1',
            uid: 'uid-1',
            calendar_id: 'calendar-1',
            etag: '"e1"',
            jscalendar: { title: 'Meeting' },
          },
        ],
        next_cursor: null,
      })
      .mockResolvedValueOnce({
        data: [
          {
            event_id: 'event-1',
            event_etag: '"e2"',
            timing: { start_local: '2026-11-15T10:00:00', time_zone: 'UTC', duration: 'PT1H' },
          },
        ],
        next_cursor: null,
      });
    const events = await x.service.listEvents(
      'workspace-1',
      'person-1',
      {
        mailbox_id: 'account-1',
        calendar_id: 'calendar-1',
        start,
        end,
        timezone: 'America/New_York',
      },
      {},
    );
    expect(events[0]).toMatchObject({
      id: 'event-1',
      summary: 'Meeting',
      etag: '"e2"',
      calendar_id: 'calendar-1',
    });
    expect(x.core.request.mock.calls[0][1]).toMatchObject({
      method: 'GET',
      path: '/v1/calendars/calendar-1/events?from_date=2026-11-15&until_date=2026-11-16&time_zone=America%2FNew_York',
    });
    expect(x.core.request.mock.calls[1][1]).toMatchObject({
      method: 'GET',
      path: '/v1/calendars/calendar-1/occurrences?from_date=2026-11-15&until_date=2026-11-16&time_zone=America%2FNew_York',
    });
    const y = transport([
      new Response(JSON.stringify({ data: [], request_id: 'r1', next_cursor: null })),
    ]);
    await y.client.listEvents(y.incoming, 'workspace-1', {
      calendarId: 'calendar-1',
      start,
      end,
      timeZone: 'UTC',
    });
    expect(new URL(y.fetchMock.mock.calls[0][0] as string).pathname).toBe(
      '/v1/calendars/calendar-1/events',
    );
  });

  it('create_date_and_zoned_event', async () => {
    const x = fixture({
      data: {
        id: 'event-1',
        uid: 'uid-1',
        calendar_id: 'calendar-1',
        dates: { start: '2026-11-15', end_exclusive: '2026-11-17' },
        jscalendar: { title: 'Holiday' },
        etag: '"e1"',
      },
    });
    await x.service.createEvent(
      'workspace-1',
      'person-1',
      {
        mailbox_id: 'account-1',
        calendar_id: 'calendar-1',
        uid: 'uid-1',
        summary: 'Holiday',
        start: '2026-11-15',
        end: '2026-11-17',
        all_day: true,
        timezone: 'Pacific/Kiritimati',
      },
      {},
    );
    expect(x.core.request.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      path: '/v1/calendars/calendar-1/events',
      body: {
        uid: 'uid-1',
        dates: { start: '2026-11-15', end_exclusive: '2026-11-17' },
        jscalendar: {
          '@type': 'Event',
          title: 'Holiday',
          start: '2026-11-15T00:00:00',
          timeZone: null,
          showWithoutTime: true,
          duration: 'P2D',
        },
      },
    });
    expect(x.core.request.mock.calls[0][1].body).not.toHaveProperty('calendar_id');
  });

  it('patch_uses_jscalendar_and_etag', async () => {
    const x = fixture({
      data: {
        id: 'event-1',
        uid: 'uid-1',
        calendar_id: 'calendar-1',
        etag: '"new"',
        timing: { start_local: '2026-11-15T10:00:00', time_zone: 'UTC', duration: 'PT1H' },
        jscalendar: { title: 'Updated' },
      },
    });
    await x.service.updateEvent(
      'workspace-1',
      'person-1',
      {
        mailbox_id: 'account-1',
        calendar_id: 'calendar-1',
        event_id: 'event-1',
        etag: '"old"',
        uid: 'uid-1',
        summary: 'Updated',
        start,
        end,
        timezone: 'UTC',
      },
      {},
    );
    expect(x.core.request.mock.calls[0][1]).toMatchObject({
      method: 'PATCH',
      path: '/v1/calendars/calendar-1/events/event-1',
      headers: { 'If-Match': '"old"' },
      body: { patch: { title: 'Updated' } },
    });
  });

  it('delete_uses_calendar_id_and_etag', async () => {
    const x = fixture(undefined);
    await x.service.deleteEvent(
      'workspace-1',
      'person-1',
      { mailbox_id: 'account-1', calendar_id: 'calendar-1', event_id: 'event-1', etag: '"old"' },
      {},
    );
    expect(x.core.request.mock.calls[0][1]).toMatchObject({
      method: 'DELETE',
      path: '/v1/calendars/calendar-1/events/event-1',
      headers: { 'If-Match': '"old"' },
    });
    expect(x.core.request.mock.calls[0][1]).not.toHaveProperty('body');
    await x.service.deleteEvent(
      'workspace-1',
      'person-1',
      {
        mailbox_id: 'account-1',
        calendar_id: 'calendar-1',
        event_id: 'event-1#2026-11-01T01:30:00',
        etag: '"old"',
      },
      {},
    );
    expect(x.core.request.mock.calls[1][1].path).toBe(
      '/v1/calendars/calendar-1/events/event-1?recurrence_key=2026-11-01T01%3A30%3A00',
    );
  });

  it('busy_and_slots_post_bodies', async () => {
    const x = fixture({ data: { calendars: [], slots: [] } });
    await x.service.freeBusy(
      'workspace-1',
      'person-1',
      { mailbox_id: 'account-1', calendar_id: 'calendar-1', start, end },
      {},
    );
    await x.service.findFreeTime(
      'workspace-1',
      'person-1',
      { mailbox_id: 'account-1', calendar_id: 'calendar-1', start, end, duration_minutes: 30 },
      {},
    );
    expect(x.core.request.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      path: '/v1/busy-query',
      body: { calendar_ids: ['calendar-1'] },
    });
    expect(x.core.request.mock.calls[1][1]).toMatchObject({
      method: 'POST',
      path: '/v1/free-slots',
      body: { calendar_ids: ['calendar-1'], duration_minutes: 30 },
    });
  });

  it('device_password_routes', async () => {
    const x = transport([
      new Response(JSON.stringify({ data: [], request_id: 'r1', next_cursor: null })),
      new Response(
        JSON.stringify({ data: { id: 'device-1', secret: 'fictional-once' }, request_id: 'r2' }),
        { status: 201 },
      ),
    ]);
    await x.client.deviceStatus(x.incoming, 'workspace-1');
    await x.client.enrollDevice(x.incoming, 'workspace-1', { label: 'Phone' }, 'request-1');
    expect(new URL(x.fetchMock.mock.calls[0][0] as string).pathname).toBe('/v1/device-passwords');
    expect(new URL(x.fetchMock.mock.calls[1][0] as string).pathname).toBe('/v1/device-passwords');
    expect(JSON.parse(String(x.fetchMock.mock.calls[1][1]?.body))).toEqual({ label: 'Phone' });
  });

  it('feed_management_not_subscription', async () => {
    const x = transport([
      new Response(JSON.stringify({ data: [], request_id: 'r1', next_cursor: null })),
    ]);
    await x.client.calendarFeed(x.incoming, 'workspace-1');
    expect(new URL(x.fetchMock.mock.calls[0][0] as string).pathname).toBe('/v1/feed-links');
  });

  it('default_calendar_put', async () => {
    const x = transport([
      new Response(JSON.stringify({ data: { id: 'account-1' }, request_id: 'r1' }), {
        headers: { ETag: '"account-1"' },
      }),
      new Response(
        JSON.stringify({ data: { default_calendar_id: 'calendar-1' }, request_id: 'r2' }),
        { headers: { ETag: '"account-2"' } },
      ),
    ]);
    const result = await x.client.setDefaultCalendar<{ default_calendar_id: string; etag: string }>(
      x.incoming,
      'workspace-1',
      'calendar-1',
      'request-1',
    );
    expect(result).toEqual({ default_calendar_id: 'calendar-1', etag: '"account-2"' });
    expect(new URL(x.fetchMock.mock.calls[0][0] as string).pathname).toBe('/v1/me');
    expect(new URL(x.fetchMock.mock.calls[1][0] as string).pathname).toBe(
      '/v1/me/default-calendar',
    );
    expect(x.fetchMock.mock.calls[1][1]).toMatchObject({
      method: 'PUT',
      headers: expect.objectContaining({ 'If-Match': '"account-1"' }),
    });
  });

  it('error_envelope_and_no_fallback', async () => {
    const x = transport([
      new Response(
        JSON.stringify({
          error: {
            code: 'etag_mismatch',
            message: 'private detail',
            request_id: 'r1',
            retryable: false,
          },
        }),
        { status: 412 },
      ),
    ]);
    const error = (await x.client
      .request(x.incoming, {
        method: 'PATCH',
        path: '/v1/calendars/calendar-1/events/event-1',
        workspaceId: 'workspace-1',
        scope: 'calendar:write',
      })
      .catch((value) => value)) as CalendarCoreHttpError;
    expect(error).toBeInstanceOf(CalendarCoreHttpError);
    expect(error.getStatus()).toBe(412);
    expect(error.code).toBe('etag_mismatch');
    expect(JSON.stringify(error.getResponse())).not.toContain('private detail');
    const y = fixture();
    y.core.request.mockRejectedValue(error);
    await expect(y.service.listCalendars('workspace-1', 'person-1', 'account-1', {})).rejects.toBe(
      error,
    );
    expect(y.legacy.listCalendars).not.toHaveBeenCalled();
  });

  it('retry_keeps_payload_and_key', async () => {
    const x = transport([
      new Response(JSON.stringify({ error: { code: 'expired', message: 'expired' } }), {
        status: 401,
      }),
      new Response(JSON.stringify({ data: { id: 'event-1', etag: '"e1"' }, request_id: 'r2' }), {
        status: 201,
      }),
    ]);
    await x.client.createEvent(x.incoming, 'workspace-1', {
      accountId: 'account-1',
      calendarId: 'calendar-1',
      requestId: 'request-1',
      event: { uid: 'uid-1', summary: 'Retry', start, end, timezone: 'UTC' },
    });
    const first = x.fetchMock.mock.calls[0][1]!;
    const second = x.fetchMock.mock.calls[1][1]!;
    expect(first.body).toBe(second.body);
    expect((first.headers as Record<string, string>)['Idempotency-Key']).toBe(
      (second.headers as Record<string, string>)['Idempotency-Key'],
    );
    expect((first.headers as Record<string, string>).Authorization).not.toBe(
      (second.headers as Record<string, string>).Authorization,
    );
  });

  it('all_day_cross_zone', () => {
    const body = coreCreateBody({
      uid: 'uid-1',
      summary: 'Cross zone',
      start: '2026-11-15',
      end: '2026-11-17',
      all_day: true,
      timezone: 'Pacific/Kiritimati',
    });
    expect(body.dates).toEqual({ start: '2026-11-15', end_exclusive: '2026-11-17' });
    expect((body.jscalendar as Record<string, unknown>).timeZone).toBeNull();
  });

  it('recurrence_across_dst', () => {
    expect(coreRange('2026-11-01T05:30:00Z', '2026-11-08T06:30:00Z', 'America/New_York')).toEqual({
      from_date: '2026-11-01',
      until_date: '2026-11-09',
      time_zone: 'America/New_York',
    });
    const body = coreCreateBody({
      uid: 'uid-1',
      summary: 'DST',
      start: '2026-11-01T05:30:00Z',
      end: '2026-11-01T07:30:00Z',
      timezone: 'America/New_York',
    });
    expect(body.timing).toEqual({
      start_local: '2026-11-01T01:30:00',
      time_zone: 'America/New_York',
      duration: 'PT2H',
    });
  });

  it('midnight_boundary', () => {
    expect(coreRange('2026-11-15T12:00:00Z', '2026-11-16T00:00:00Z', 'UTC').until_date).toBe(
      '2026-11-16',
    );
    expect(coreRange('2026-11-15T12:00:00Z', '2026-11-16T00:00:01Z', 'UTC').until_date).toBe(
      '2026-11-17',
    );
  });
});
