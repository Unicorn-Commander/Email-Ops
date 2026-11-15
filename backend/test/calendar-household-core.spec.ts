import { CalendarController } from '../src/calendar/calendar.controller';
import { CalendarService } from '../src/calendar/calendar.service';
import { CalendarCoreHttpError } from '../src/calendar/core.client';
import { KeycloakBrokerService } from '../src/auth/keycloak-broker.service';

const workspaceId = 'fictional-workspace';
const personId = 'fictional-person';
const incoming = { headers: { cookie: 'access_token=fictional-session' } };
const calendarId = '11111111-1111-4111-8111-111111111111';
const resourceId = '22222222-2222-4222-8222-222222222222';

function fixture(backend: 'core' | 'legacy' = 'core') {
  const prisma = {
    withWorkspace: jest.fn(
      async (_workspace: string, _person: string, run: (tx: unknown) => unknown) =>
        run({
          workspace: { findUnique: jest.fn().mockResolvedValue({ calendarBackend: backend }) },
        }),
    ),
  };
  const core = {
    listEnrollmentSessions: jest
      .fn()
      .mockResolvedValue({ data: [{ id: resourceId }], next_cursor: null }),
    createEnrollmentSession: jest
      .fn()
      .mockResolvedValue({ id: resourceId, url: 'https://calendar.example.com/enroll/fictional' }),
    approveEnrollmentSession: jest
      .fn()
      .mockResolvedValue({
        id: resourceId,
        url: 'https://calendar.example.com/enroll/fictional-new',
      }),
    revokeEnrollmentSession: jest.fn().mockResolvedValue(undefined),
    calendarFeed: jest.fn().mockResolvedValue({ data: [{ id: resourceId }], next_cursor: null }),
    issueFeedLink: jest
      .fn()
      .mockResolvedValue({ id: resourceId, url: 'https://calendar.example.com/feeds/fictional' }),
    rotateFeedLink: jest
      .fn()
      .mockResolvedValue({
        id: resourceId,
        url: 'https://calendar.example.com/feeds/fictional-new',
      }),
    revokeFeedLink: jest.fn().mockResolvedValue(undefined),
    createCalendar: jest.fn().mockResolvedValue({ id: calendarId, etag: '"calendar-1"' }),
    getCalendar: jest.fn().mockResolvedValue({ id: calendarId, etag: '"calendar-1"' }),
    updateCalendar: jest.fn().mockResolvedValue({ id: calendarId, etag: '"calendar-2"' }),
    deleteCalendar: jest.fn().mockResolvedValue(undefined),
    getAccount: jest
      .fn()
      .mockResolvedValue({ default_calendar_id: calendarId, etag: '"account-1"' }),
    setDefaultCalendar: jest
      .fn()
      .mockResolvedValue({ default_calendar_id: calendarId, etag: '"account-2"' }),
  };
  const service = new CalendarService(prisma as never, {} as never, {} as never, core as never);
  return { service, core, controller: new CalendarController(service) };
}

afterEach(() => jest.restoreAllMocks());

it('enrollment_session_lifecycle', async () => {
  const { service, core } = fixture();
  await service.listEnrollmentSessions(workspaceId, personId, incoming, { cursor: 'next' });
  await service.createEnrollmentSession(
    workspaceId,
    personId,
    incoming,
    { label: 'Phone', platform: 'apple' },
    'retry-1',
  );
  await service.approveEnrollmentSession(
    workspaceId,
    personId,
    incoming,
    resourceId,
    '"session-1"',
    'retry-2',
  );
  await service.revokeEnrollmentSession(
    workspaceId,
    personId,
    incoming,
    resourceId,
    '"session-2"',
    'retry-3',
  );
  expect(core.listEnrollmentSessions).toHaveBeenCalledWith(incoming, workspaceId, {
    cursor: 'next',
  });
  expect(core.createEnrollmentSession).toHaveBeenCalledWith(
    incoming,
    workspaceId,
    { label: 'Phone', platform: 'apple' },
    'retry-1',
  );
  expect(core.approveEnrollmentSession).toHaveBeenCalledWith(
    incoming,
    workspaceId,
    resourceId,
    '"session-1"',
    'retry-2',
  );
  expect(core.revokeEnrollmentSession).toHaveBeenCalledWith(
    incoming,
    workspaceId,
    resourceId,
    '"session-2"',
    'retry-3',
  );
});

it('feed_link_lifecycle', async () => {
  const { service, core } = fixture();
  await service.calendarFeed(workspaceId, personId, incoming, { limit: 10 });
  await service.issueFeedLink(
    workspaceId,
    personId,
    incoming,
    { label: 'Family', calendar_ids: [calendarId], mode: 'busy' },
    'retry-1',
  );
  await service.rotateFeedLink(workspaceId, personId, incoming, resourceId, '"feed-1"', 'retry-2');
  await service.revokeFeedLink(workspaceId, personId, incoming, resourceId, '"feed-2"', 'retry-3');
  expect(core.calendarFeed).toHaveBeenCalledWith(incoming, workspaceId, { limit: 10 });
  expect(core.issueFeedLink).toHaveBeenCalledWith(
    incoming,
    workspaceId,
    { label: 'Family', calendar_ids: [calendarId], mode: 'busy' },
    'retry-1',
  );
  expect(core.rotateFeedLink).toHaveBeenCalledWith(
    incoming,
    workspaceId,
    resourceId,
    '"feed-1"',
    'retry-2',
  );
  expect(core.revokeFeedLink).toHaveBeenCalledWith(
    incoming,
    workspaceId,
    resourceId,
    '"feed-2"',
    'retry-3',
  );
});

it('calendar_metadata_crud', async () => {
  const { service, core } = fixture();
  await service.createCalendar(
    workspaceId,
    personId,
    incoming,
    { display_name: 'Family', timezone: 'UTC' },
    'retry-1',
  );
  await service.getCalendar(workspaceId, personId, incoming, calendarId);
  await service.updateCalendar(
    workspaceId,
    personId,
    incoming,
    calendarId,
    { color: '#123456ff' },
    '"calendar-1"',
    'retry-2',
  );
  await service.deleteCalendar(
    workspaceId,
    personId,
    incoming,
    calendarId,
    '"calendar-2"',
    'retry-3',
  );
  expect(core.createCalendar).toHaveBeenCalledWith(
    incoming,
    workspaceId,
    { display_name: 'Family', timezone: 'UTC' },
    'retry-1',
  );
  expect(core.getCalendar).toHaveBeenCalledWith(incoming, workspaceId, calendarId);
  expect(core.updateCalendar).toHaveBeenCalledWith(
    incoming,
    workspaceId,
    calendarId,
    { color: '#123456ff' },
    '"calendar-1"',
    'retry-2',
  );
  expect(core.deleteCalendar).toHaveBeenCalledWith(
    incoming,
    workspaceId,
    calendarId,
    '"calendar-2"',
    'retry-3',
  );
});

it('account_default_etag', async () => {
  const { service, core } = fixture();
  await expect(service.getAccount(workspaceId, personId, incoming)).resolves.toMatchObject({
    etag: '"account-1"',
  });
  await expect(
    service.setDefaultCalendar(workspaceId, personId, calendarId, incoming, 'retry-1'),
  ).resolves.toMatchObject({ etag: '"account-2"' });
  expect(core.setDefaultCalendar).toHaveBeenCalledWith(
    incoming,
    workspaceId,
    calendarId,
    'retry-1',
  );
});

it('person_only_secret_once', async () => {
  const { controller, core } = fixture();
  const person = { id: personId } as never;
  const human = { ...incoming, user: person } as never;
  const agent = { ...incoming, user: { id: personId, __patAuth: { scopes: [] } } } as never;
  await expect(
    controller.createEnrollmentSession(workspaceId, person, agent, {
      label: 'Phone',
      platform: 'apple',
    }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    controller.issueFeedLink(workspaceId, person, agent, {
      label: 'Family',
      calendar_ids: [calendarId],
      mode: 'full',
    }),
  ).rejects.toMatchObject({ status: 403 });
  expect(core.createEnrollmentSession).not.toHaveBeenCalled();
  expect(core.issueFeedLink).not.toHaveBeenCalled();
  const issued = await controller.issueFeedLink(workspaceId, person, human, {
    label: 'Family',
    calendar_ids: [calendarId],
    mode: 'full',
  });
  const listed = await controller.listFeedLinks(workspaceId, person, human, {});
  expect(issued).toHaveProperty('url');
  expect(JSON.stringify(listed)).not.toContain('url');
});

it('no_core_error_fallback', async () => {
  const legacy = fixture('legacy');
  await expect(legacy.service.getAccount(workspaceId, personId, incoming)).rejects.toMatchObject({
    status: 400,
  });
  expect(legacy.core.getAccount).not.toHaveBeenCalled();
  const active = fixture();
  const failure = new CalendarCoreHttpError('etag_mismatch', 412);
  active.core.updateCalendar.mockRejectedValueOnce(failure);
  await expect(
    active.service.updateCalendar(
      workspaceId,
      personId,
      incoming,
      calendarId,
      { display_name: 'Family' },
      '"stale"',
    ),
  ).rejects.toBe(failure);
});

it('broker refuses unapproved calendar scope strings', async () => {
  const broker = new KeycloakBrokerService({} as never, {} as never);
  jest
    .spyOn(broker, 'calendarConfiguration')
    .mockReturnValue({
      issuer: 'https://identity.example.com',
      clientId: 'fictional',
      clientSecret: 'fictional',
    } as never);
  const fetch = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('network disabled'));
  for (const scope of ['calendar:admin', 'calendar:*', 'calendar:manage calendar:busy']) {
    await expect(broker.exchangeCalendarPerson('fictional-source', scope)).rejects.toMatchObject({
      status: 503,
    });
  }
  expect(fetch).not.toHaveBeenCalled();
});
