/** Offline contract pinned to Calendar-Ops core/openapi.json at dc4799c. */
import {
  CalendarCoreClient,
  CalendarCoreHttpError,
  CalendarCoreUpstreamError,
  coreRange,
} from '../src/calendar/core.client';

// The fixture is reviewed and committed separately. Never fetch it in a test.
const api = require('./fixtures/calendar-core-openapi.json');
const calendarId = '11111111-1111-4111-8111-111111111111';
const eventId = '22222222-2222-4222-8222-222222222222';
const accountId = '33333333-3333-4333-8333-333333333333';
const requestId = '44444444-4444-4444-8444-444444444444';
const incoming = { headers: { cookie: 'access_token=fictional-session' } };
const workspaceId = 'fictional-workspace';

type Recorded = {
  url: URL;
  init: RequestInit;
  headers: Record<string, string>;
  scope?: string;
  body?: Record<string, any>;
};
type Reply = {
  status?: number;
  data?: unknown;
  cursor?: string | null;
  etag?: string;
  error?: object;
};

function harness(replies: Reply[]) {
  const user = {
    id: 'fictional-person',
    keycloakId: 'fictional-subject',
    kcRefreshTokenEnc: 'fictional',
  };
  const exchange = jest
    .fn()
    .mockResolvedValueOnce({ accessToken: 'fictional-core-token-1', expiresIn: 60 })
    .mockResolvedValue({ accessToken: 'fictional-core-token-2', expiresIn: 60 });
  const client = new CalendarCoreClient(
    { get: () => 'https://calendar.example.com' } as never,
    { calendarSessionUser: jest.fn().mockResolvedValue(user) } as never,
    {
      calendarConfiguration: () => ({
        issuer: 'https://identity.example.com',
        clientId: 'calendar',
      }),
      refreshCalendarPerson: jest.fn().mockResolvedValue('fictional-person-token'),
      exchangeCalendarPerson: exchange,
    } as never,
    { isActiveMember: jest.fn().mockResolvedValue(true) } as never,
  );
  (client as unknown as { verifyPerson: jest.Mock }).verifyPerson = jest
    .fn()
    .mockResolvedValue(undefined);
  const calls: Recorded[] = [];
  jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    calls.push({
      url: new URL(String(url)),
      init: init!,
      headers: init!.headers as Record<string, string>,
      scope: exchange.mock.calls[exchange.mock.calls.length - 1]?.[1],
      body: init!.body ? JSON.parse(String(init!.body)) : undefined,
    });
    const reply = replies.shift();
    if (!reply) throw new Error('Unexpected transport call');
    const status = reply.status ?? 200;
    const content =
      status === 204
        ? null
        : JSON.stringify(
            reply.error
              ? { error: reply.error }
              : reply.cursor !== undefined
                ? { data: reply.data, next_cursor: reply.cursor, request_id: requestId }
                : { data: reply.data, request_id: requestId },
          );
    return new Response(content, { status, headers: reply.etag ? { ETag: reply.etag } : {} });
  });
  return { client, calls };
}

function resolve(value: any): any {
  return value?.$ref
    ? value.$ref
        .split('/')
        .slice(1)
        .reduce((part: any, key: string) => part[key], api)
    : value;
}

function assertShape(value: Record<string, any>, schemaRef: any) {
  const schema = resolve(schemaRef);
  expect(value).toEqual(expect.any(Object));
  for (const key of schema.required ?? []) expect(value).toHaveProperty(key);
  if (schema.additionalProperties === false)
    expect(Object.keys(value).every((key) => key in schema.properties)).toBe(true);
  for (const [key, child] of Object.entries(schema.properties ?? {})) {
    if (value[key] !== undefined && resolve(child)?.type === 'object' && resolve(child)?.properties)
      assertShape(value[key], child);
  }
}

/** Match the actual URL against the pinned path template and operation. */
function assertRoute(call: Recorded, method: string, template: string) {
  const operation = api.paths[template]?.[method.toLowerCase()];
  expect(operation).toBeDefined();
  expect(call.scope).toBe(operation.security?.[0]?.personBearer?.[0]);
  expect(call.init.method).toBe(method);
  const pattern = new RegExp(`^${template.replace(/\{[^}]+\}/g, '([^/]+)')}$`);
  const match = call.url.pathname.match(pattern);
  expect(match).not.toBeNull();
  const names = [...template.matchAll(/\{([^}]+)\}/g)].map((item) => item[1]);
  names.forEach((name, index) => {
    if (name.endsWith('_id')) {
      expect(decodeURIComponent(match![index + 1])).toMatch(
        new RegExp(api.components.schemas.Uuid.pattern),
      );
      expect(decodeURIComponent(match![index + 1])).toBe(
        name === 'calendar_id' ? calendarId : eventId,
      );
    }
  });
  const params = (operation.parameters ?? []).map(resolve).filter((p: any) => p.in === 'query');
  const allowed = params.map((p: any) => p.name);
  for (const name of call.url.searchParams.keys()) expect(allowed).toContain(name);
  for (const param of params.filter((p: any) => p.required))
    expect(call.url.searchParams.has(param.name)).toBe(true);
  if (operation.requestBody) {
    expect(call.body).toBeDefined();
    assertShape(call.body!, operation.requestBody.content['application/json'].schema);
  } else expect(call.body).toBeUndefined();
  const headerParams = (operation.parameters ?? [])
    .map(resolve)
    .filter((p: any) => p.in === 'header');
  for (const param of headerParams.filter((p: any) => p.required))
    expect(call.headers[param.name]).toBeDefined();
  if (call.headers['Idempotency-Key']) {
    expect(call.headers['Idempotency-Key']).toMatch(/^[\x21-\x7e]{16,128}$/);
  }
}

const page = { data: [{ id: calendarId }], cursor: null };
const event = { id: eventId, calendar_id: calendarId, uid: 'fictional-uid', etag: '"event-2"' };
const timed = {
  uid: 'fictional-uid',
  summary: 'Meeting',
  start: '2026-11-01T05:30:00Z',
  end: '2026-11-01T07:30:00Z',
  timezone: 'America/New_York',
};

const cases: Record<string, () => Promise<void>> = {
  async request() {
    const x = harness([{ data: { id: accountId }, etag: '"account-1"' }]);
    await expect(
      x.client.request(incoming, {
        method: 'GET',
        path: '/v1/me',
        workspaceId,
        scope: 'calendar:read',
      }),
    ).resolves.toEqual({ id: accountId, etag: '"account-1"' });
    assertRoute(x.calls[0], 'GET', '/v1/me');
  },
  async listCalendars() {
    const x = harness([page]);
    await expect(x.client.listCalendars(incoming, workspaceId, accountId)).resolves.toEqual({
      data: page.data,
      next_cursor: null,
    });
    assertRoute(x.calls[0], 'GET', '/v1/calendars');
    expect([...x.calls[0].url.searchParams.keys()]).toEqual(['owner_account_id']);
  },
  async listEvents() {
    const x = harness([
      { data: [event], cursor: null },
      { data: [{ event_id: eventId }], cursor: null },
    ]);
    const input = {
      calendarId,
      start: '2026-11-01T05:30:00Z',
      end: '2026-11-02T05:00:00Z',
      timeZone: 'America/New_York',
    };
    const masters = await x.client.listEvents(incoming, workspaceId, input);
    await x.client.listEvents(incoming, workspaceId, { ...input, occurrences: true });
    assertRoute(x.calls[0], 'GET', '/v1/calendars/{calendar_id}/events');
    assertRoute(x.calls[1], 'GET', '/v1/calendars/{calendar_id}/occurrences');
    expect(masters).toEqual({ data: [event], next_cursor: null });
    expect(Object.fromEntries(x.calls[0].url.searchParams)).toEqual({
      from_date: '2026-11-01',
      until_date: '2026-11-02',
      time_zone: 'America/New_York',
    });
    expect(x.calls[0].url.pathname).toContain(calendarId);
  },
  async findFreeTime() {
    const x = harness([
      {
        data: {
          slots: [
            { start_at: '2026-11-15T10:00:00Z', end_at: '2026-11-15T10:30:00Z', time_zone: 'UTC' },
          ],
        },
      },
    ]);
    await x.client.findFreeTime(incoming, workspaceId, {
      calendar_id: calendarId,
      start: '2026-11-15T10:00:00Z',
      end: '2026-11-15T11:00:00Z',
      timezone: 'UTC',
      duration_minutes: 30,
    });
    assertRoute(x.calls[0], 'POST', '/v1/free-slots');
    expect(x.calls[0].body).toEqual({
      calendar_ids: [calendarId],
      from_date: '2026-11-15',
      until_date: '2026-11-16',
      time_zone: 'UTC',
      duration_minutes: 30,
      limit: 10,
    });
  },
  async createEvent() {
    const x = harness([{ status: 201, data: event, etag: '"event-2"' }]);
    await expect(
      x.client.createEvent(incoming, workspaceId, { accountId, calendarId, event: timed }),
    ).resolves.toEqual(event);
    assertRoute(x.calls[0], 'POST', '/v1/calendars/{calendar_id}/events');
    expect(x.calls[0].body).not.toHaveProperty('calendar_id');
    expect(x.calls[0].body).not.toHaveProperty('end');
    expect(x.calls[0].body!.timing).toEqual({
      start_local: '2026-11-01T01:30:00',
      time_zone: 'America/New_York',
      duration: 'PT2H',
    });
    expect(x.calls[0].body!.jscalendar).toMatchObject({
      '@type': 'Event',
      uid: 'fictional-uid',
      start: '2026-11-01T01:30:00',
      timeZone: 'America/New_York',
      duration: 'PT2H',
    });
    expect(x.calls[0].body).not.toHaveProperty('dates');
  },
  async updateEvent() {
    const x = harness([{ data: event, etag: '"event-2"' }]);
    await expect(
      x.client.updateEvent(incoming, workspaceId, {
        accountId,
        calendarId,
        eventId,
        event: timed,
        etag: '"event-1"',
      }),
    ).resolves.toEqual(event);
    assertRoute(x.calls[0], 'PATCH', '/v1/calendars/{calendar_id}/events/{event_id}');
    expect(x.calls[0].headers['If-Match']).toBe('"event-1"');
    expect(x.calls[0].body!.patch).toMatchObject({
      title: 'Meeting',
      start: '2026-11-01T01:30:00',
    });
    expect(x.calls[0].body).not.toHaveProperty('event');
    expect(x.calls[0].body).not.toHaveProperty('calendar_id');
  },
  async cancelEvent() {
    const x = harness([{ status: 204 }]);
    await expect(
      x.client.cancelEvent(incoming, workspaceId, {
        accountId,
        calendarId,
        eventId,
        etag: '"event-1"',
      }),
    ).resolves.toBeUndefined();
    assertRoute(x.calls[0], 'DELETE', '/v1/calendars/{calendar_id}/events/{event_id}');
    expect(x.calls[0].headers['If-Match']).toBe('"event-1"');
    expect(x.calls[0].url.search).toBe('');
  },
  async deviceStatus() {
    const x = harness([{ data: page.data, cursor: 'fictional-next' }]);
    await expect(
      x.client.deviceStatus(incoming, workspaceId, { limit: 2, cursor: 'fictional-previous' }),
    ).resolves.toEqual({
      data: page.data,
      next_cursor: 'fictional-next',
    });
    assertRoute(x.calls[0], 'GET', '/v1/device-passwords');
    const parameters = api.paths['/v1/device-passwords'].get.parameters.map(resolve);
    const queryNames = parameters
      .filter((param: any) => param.in === 'query')
      .map((param: any) => param.name);
    expect([...x.calls[0].url.searchParams.keys()].sort()).toEqual(queryNames.sort());
    expect(Object.fromEntries(x.calls[0].url.searchParams)).toEqual({
      limit: '2',
      cursor: 'fictional-previous',
    });
  },
  async enrollDevice() {
    const issued = { id: eventId, credential: 'fictional-one-time-value' };
    const x = harness([{ status: 201, data: issued }]);
    await expect(
      x.client.enrollDevice(incoming, workspaceId, { label: 'Fictional phone', ignored: true }),
    ).resolves.toEqual(issued);
    assertRoute(x.calls[0], 'POST', '/v1/device-passwords');
    expect(x.calls[0].body).toEqual({ label: 'Fictional phone' });
    expect(x.calls[0].headers['Cache-Control']).toBe('no-store');
  },
  async calendarFeed() {
    const x = harness([page]);
    await expect(x.client.calendarFeed(incoming, workspaceId)).resolves.toEqual({
      data: page.data,
      next_cursor: null,
    });
    assertRoute(x.calls[0], 'GET', '/v1/feed-links');
    expect(x.calls[0].headers['Cache-Control']).toBe('no-store');
  },
  async setDefaultCalendar() {
    const x = harness([
      { data: { id: accountId }, etag: '"account-1"' },
      { data: { default_calendar_id: calendarId }, etag: '"account-2"' },
    ]);
    await expect(x.client.setDefaultCalendar(incoming, workspaceId, calendarId)).resolves.toEqual({
      default_calendar_id: calendarId,
      etag: '"account-2"',
    });
    assertRoute(x.calls[0], 'GET', '/v1/me');
    assertRoute(x.calls[1], 'PUT', '/v1/me/default-calendar');
    expect(x.calls[1].headers['If-Match']).toBe('"account-1"');
    expect(x.calls[1].body).toEqual({ calendar_id: calendarId });
  },
  async listEnrollmentSessions() {
    const x = harness([page]);
    await expect(
      x.client.listEnrollmentSessions(incoming, workspaceId, { limit: 2, cursor: 'next' }),
    ).resolves.toEqual({ data: page.data, next_cursor: null });
    assertRoute(x.calls[0], 'GET', '/v1/enrollment-sessions');
    expect(Object.fromEntries(x.calls[0].url.searchParams)).toEqual({ limit: '2', cursor: 'next' });
  },
  async createEnrollmentSession() {
    const x = harness([
      {
        status: 201,
        data: { id: eventId, url: 'https://calendar.example.com/enroll/fictional' },
        etag: '"session-1"',
      },
    ]);
    await expect(
      x.client.createEnrollmentSession(incoming, workspaceId, {
        label: 'Fictional phone',
        platform: 'apple',
      }),
    ).resolves.toMatchObject({ id: eventId, etag: '"session-1"' });
    assertRoute(x.calls[0], 'POST', '/v1/enrollment-sessions');
    expect(x.calls[0].body).toEqual({ label: 'Fictional phone', platform: 'apple' });
    expect(x.calls[0].headers['Cache-Control']).toBe('no-store');
  },
  async approveEnrollmentSession() {
    const x = harness([{ data: { id: eventId }, etag: '"session-2"' }]);
    await x.client.approveEnrollmentSession(incoming, workspaceId, eventId, '"session-1"');
    assertRoute(x.calls[0], 'POST', '/v1/enrollment-sessions/{session_id}/approve');
    expect(x.calls[0].headers['If-Match']).toBe('"session-1"');
  },
  async revokeEnrollmentSession() {
    const x = harness([{ status: 204 }]);
    await expect(
      x.client.revokeEnrollmentSession(incoming, workspaceId, eventId, '"session-2"'),
    ).resolves.toBeUndefined();
    assertRoute(x.calls[0], 'DELETE', '/v1/enrollment-sessions/{session_id}');
    expect(x.calls[0].headers['If-Match']).toBe('"session-2"');
  },
  async issueFeedLink() {
    const x = harness([
      { status: 201, data: { id: eventId, url: 'https://calendar.example.com/feeds/fictional' } },
    ]);
    await x.client.issueFeedLink(incoming, workspaceId, {
      label: 'Family',
      calendar_ids: [calendarId],
      mode: 'busy',
    });
    assertRoute(x.calls[0], 'POST', '/v1/feed-links');
    expect(x.calls[0].body).toEqual({ label: 'Family', calendar_ids: [calendarId], mode: 'busy' });
    expect(x.calls[0].headers['Cache-Control']).toBe('no-store');
  },
  async rotateFeedLink() {
    const x = harness([
      { data: { id: eventId, url: 'https://calendar.example.com/feeds/fictional-new' } },
    ]);
    await x.client.rotateFeedLink(incoming, workspaceId, eventId, '"feed-1"');
    assertRoute(x.calls[0], 'POST', '/v1/feed-links/{feed_id}/rotate');
    expect(x.calls[0].headers['If-Match']).toBe('"feed-1"');
  },
  async revokeFeedLink() {
    const x = harness([{ status: 204 }]);
    await expect(
      x.client.revokeFeedLink(incoming, workspaceId, eventId, '"feed-2"'),
    ).resolves.toBeUndefined();
    assertRoute(x.calls[0], 'DELETE', '/v1/feed-links/{feed_id}');
    expect(x.calls[0].headers['If-Match']).toBe('"feed-2"');
  },
  async createCalendar() {
    const x = harness([{ status: 201, data: { id: calendarId }, etag: '"calendar-1"' }]);
    await expect(
      x.client.createCalendar(incoming, workspaceId, { display_name: 'Family', timezone: 'UTC' }),
    ).resolves.toEqual({ id: calendarId, etag: '"calendar-1"' });
    assertRoute(x.calls[0], 'POST', '/v1/calendars');
    expect(x.calls[0].body).toEqual({ display_name: 'Family', timezone: 'UTC' });
  },
  async getCalendar() {
    const x = harness([{ data: { id: calendarId }, etag: '"calendar-1"' }]);
    await expect(x.client.getCalendar(incoming, workspaceId, calendarId)).resolves.toEqual({
      id: calendarId,
      etag: '"calendar-1"',
    });
    assertRoute(x.calls[0], 'GET', '/v1/calendars/{calendar_id}');
  },
  async updateCalendar() {
    const x = harness([{ data: { id: calendarId }, etag: '"calendar-2"' }]);
    await x.client.updateCalendar(
      incoming,
      workspaceId,
      calendarId,
      { display_name: 'Family 2' },
      '"calendar-1"',
    );
    assertRoute(x.calls[0], 'PATCH', '/v1/calendars/{calendar_id}');
    expect(x.calls[0].body).toEqual({ display_name: 'Family 2' });
    expect(x.calls[0].headers['If-Match']).toBe('"calendar-1"');
  },
  async deleteCalendar() {
    const x = harness([{ status: 204 }]);
    await expect(
      x.client.deleteCalendar(incoming, workspaceId, calendarId, '"calendar-2"'),
    ).resolves.toBeUndefined();
    assertRoute(x.calls[0], 'DELETE', '/v1/calendars/{calendar_id}');
    expect(x.calls[0].headers['If-Match']).toBe('"calendar-2"');
  },
  async getAccount() {
    const x = harness([{ data: { id: accountId }, etag: '"account-1"' }]);
    await expect(x.client.getAccount(incoming, workspaceId)).resolves.toEqual({
      id: accountId,
      etag: '"account-1"',
    });
    assertRoute(x.calls[0], 'GET', '/v1/me');
  },
};

afterEach(() => jest.restoreAllMocks());

it('preserves an invalid core device cursor as HTTP 400', async () => {
  const x = harness([{ status: 400, error: { code: 'invalid_cursor' } }]);
  await expect(
    x.client.deviceStatus(incoming, workspaceId, { cursor: 'invalid' }),
  ).rejects.toMatchObject({ status: 400, code: 'invalid_cursor' });
  assertRoute(x.calls[0], 'GET', '/v1/device-passwords');
});

it('covers every public CalendarCoreClient operation', () => {
  const exported = Object.getOwnPropertyNames(CalendarCoreClient.prototype)
    .filter((name) => name !== 'constructor' && name !== 'cookieToken' && name !== 'verifyPerson')
    .sort();
  expect(Object.keys(cases).sort()).toEqual(exported);
});

describe('pinned core HTTP operations', () => {
  for (const [name, run] of Object.entries(cases)) it(name, run);
});

it('rejects empty envelopes and propagates typed safe errors', async () => {
  const empty = harness([{ data: undefined }]);
  await expect(empty.client.listCalendars(incoming, workspaceId)).rejects.toMatchObject({
    status: 503,
  });
  jest.restoreAllMocks();
  const failure = harness([
    {
      status: 412,
      error: {
        code: 'etag_mismatch',
        message: 'private detail',
        request_id: requestId,
        retryable: false,
        details: { secret: 'fictional' },
      },
    },
  ]);
  const caught = (await failure.client
    .updateEvent(incoming, workspaceId, {
      accountId,
      calendarId,
      eventId,
      event: timed,
      etag: '"old"',
    })
    .catch((error) => error as CalendarCoreHttpError)) as CalendarCoreHttpError;
  expect(caught).toBeInstanceOf(CalendarCoreHttpError);
  expect(caught.code).toBe('etag_mismatch');
  expect(caught.getStatus()).toBe(412);
  expect(JSON.stringify(caught.getResponse())).not.toContain('private detail');
  expect(JSON.stringify(caught.getResponse())).not.toContain('fictional');
});

it('keeps all-day dates local and honors exclusive midnight and DST boundaries', async () => {
  const x = harness([{ status: 201, data: event }]);
  await x.client.createEvent(incoming, workspaceId, {
    accountId,
    calendarId,
    event: {
      uid: 'fictional-all-day',
      summary: 'Holiday',
      start: '2026-11-15',
      end: '2026-11-17',
      all_day: true,
      timezone: 'Pacific/Kiritimati',
    },
  });
  assertRoute(x.calls[0], 'POST', '/v1/calendars/{calendar_id}/events');
  expect(x.calls[0].body!.dates).toEqual({ start: '2026-11-15', end_exclusive: '2026-11-17' });
  expect(x.calls[0].body!.jscalendar).toMatchObject({
    '@type': 'Event',
    uid: 'fictional-all-day',
    start: '2026-11-15T00:00:00',
    timeZone: null,
    showWithoutTime: true,
    duration: 'P2D',
  });
  expect(x.calls[0].body).not.toHaveProperty('timing');
  expect(coreRange('2026-11-15T12:00:00Z', '2026-11-16T00:00:00Z', 'UTC').until_date).toBe(
    '2026-11-16',
  );
  expect(coreRange('2026-11-15T12:00:00Z', '2026-11-16T00:00:01Z', 'UTC').until_date).toBe(
    '2026-11-17',
  );
  expect(coreRange('2026-11-01T05:30:00Z', '2026-11-08T06:30:00Z', 'America/New_York')).toEqual({
    from_date: '2026-11-01',
    until_date: '2026-11-09',
    time_zone: 'America/New_York',
  });
});

it('uses the busy-query schema and rejects legacy request fields', async () => {
  const result = { calendars: [{ calendar_id: calendarId, timed_intervals: [], date_ranges: [] }] };
  const x = harness([{ data: result }]);
  await expect(
    x.client.request(incoming, {
      method: 'POST',
      path: '/v1/busy-query',
      workspaceId,
      scope: 'calendar:busy',
      operationKey: 'fictional-busy-request-1',
      body: {
        calendar_ids: [calendarId],
        from_date: '2026-11-15',
        until_date: '2026-11-16',
        time_zone: 'UTC',
      },
    }),
  ).resolves.toEqual(result);
  assertRoute(x.calls[0], 'POST', '/v1/busy-query');
  expect(() =>
    assertShape(
      { ...x.calls[0].body, start: '2026-11-15T00:00:00Z' },
      api.components.schemas.BusyQuery,
    ),
  ).toThrow();
  expect(() =>
    assertShape({ calendar_ids: [calendarId] }, api.components.schemas.BusyQuery),
  ).toThrow();
});

it('keeps the recurrence key in the delete query and rejects old query names', async () => {
  const x = harness([{ status: 204 }]);
  await x.client.cancelEvent(incoming, workspaceId, {
    accountId,
    calendarId,
    eventId: `${eventId}#2026-11-01T01:30:00`,
    etag: '"event-1"',
  });
  assertRoute(x.calls[0], 'DELETE', '/v1/calendars/{calendar_id}/events/{event_id}');
  expect(Object.fromEntries(x.calls[0].url.searchParams)).toEqual({
    recurrence_key: '2026-11-01T01:30:00',
  });
  x.calls[0].url.searchParams.set('start', '2026-11-01');
  expect(() =>
    assertRoute(x.calls[0], 'DELETE', '/v1/calendars/{calendar_id}/events/{event_id}'),
  ).toThrow();
});

it('retries a mutation with the same body and key and a fresh bearer', async () => {
  const x = harness([
    {
      status: 401,
      error: { code: 'expired', message: 'expired', request_id: requestId, retryable: false },
    },
    { status: 201, data: event, etag: '"event-2"' },
  ]);
  await expect(
    x.client.createEvent(incoming, workspaceId, {
      accountId,
      calendarId,
      event: timed,
      requestId: 'fictional-request-1',
    }),
  ).resolves.toEqual(event);
  for (const call of x.calls) assertRoute(call, 'POST', '/v1/calendars/{calendar_id}/events');
  expect(x.calls[1].body).toEqual(x.calls[0].body);
  expect(x.calls[1].headers['Idempotency-Key']).toBe(x.calls[0].headers['Idempotency-Key']);
  expect(x.calls[1].headers.Authorization).not.toBe(x.calls[0].headers.Authorization);
});

it('preserves safe retry state without exposing the upstream error', async () => {
  const x = harness([
    {
      status: 409,
      error: {
        code: 'request_in_progress',
        message: 'fictional private detail',
        request_id: requestId,
        retryable: true,
      },
    },
  ]);
  const caught = (await x.client
    .createEvent(incoming, workspaceId, {
      accountId,
      calendarId,
      event: timed,
    })
    .catch((error) => error as CalendarCoreUpstreamError)) as CalendarCoreUpstreamError;
  expect(caught).toBeInstanceOf(CalendarCoreUpstreamError);
  expect(caught.code).toBe('request_in_progress');
  expect(caught.getStatus()).toBe(409);
  expect(JSON.stringify(caught.getResponse())).not.toContain('private detail');
});
