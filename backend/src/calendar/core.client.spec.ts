import { CalendarIdentityError } from '../auth/keycloak-broker.service';
import { CalendarCoreClient, CalendarCoreUpstreamError } from './core.client';

function harness(response: Response) {
  const user = { id: 'person-1', keycloakId: 'person-key', kcRefreshTokenEnc: 'fixture' };
  const client = new CalendarCoreClient(
    { get: () => 'https://calendar.example.com' } as never,
    { calendarSessionUser: jest.fn().mockResolvedValue(user) } as never,
    {
      calendarConfiguration: () => ({
        issuer: 'https://identity.example.com',
        clientId: 'calendar',
      }),
      refreshCalendarPerson: jest.fn().mockResolvedValue('person-token'),
      exchangeCalendarPerson: jest
        .fn()
        .mockResolvedValue({ accessToken: 'core-token', expiresIn: 60 }),
    } as never,
    { isActiveMember: jest.fn().mockResolvedValue(true) } as never,
  );
  (client as any).verifyPerson = jest.fn().mockResolvedValue(undefined);
  const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(response);
  const setHeader = jest.fn();
  const incoming = { headers: { cookie: 'access_token=session' }, res: { setHeader } };
  return { client, fetchMock, setHeader, incoming };
}

afterEach(() => jest.restoreAllMocks());

describe('CalendarCoreClient upstream errors', () => {
  const operation = {
    method: 'GET' as const,
    path: '/v1/feed',
    workspaceId: 'workspace-1',
    scope: 'calendar:read' as const,
  };

  it('core_maintenance_keeps_retry_after', async () => {
    const { client, incoming, setHeader } = harness(
      new Response(JSON.stringify({ code: 'maintenance', detail: 'private fixture detail' }), {
        status: 503,
        headers: { 'Retry-After': '120' },
      }),
    );
    await expect(client.request(incoming, operation)).rejects.toMatchObject({
      code: 'maintenance',
      retryAfter: '120',
    });
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '120');
  });

  it('passes through an HTTP-date retry time for maintenance', async () => {
    const retryAfter = 'Sun, 06 Nov 1994 08:49:37 GMT';
    const { client, incoming, setHeader } = harness(
      new Response(JSON.stringify({ code: 'maintenance' }), {
        status: 503,
        headers: { 'Retry-After': retryAfter },
      }),
    );
    await expect(client.request(incoming, operation)).rejects.toMatchObject({ retryAfter });
    expect(setHeader).toHaveBeenCalledWith('Retry-After', retryAfter);
  });

  it('core_request_in_progress_is_409', async () => {
    const { client, incoming } = harness(
      new Response(JSON.stringify({ error: { code: 'request_in_progress' } }), { status: 409 }),
    );
    const error = (await client
      .request(incoming, operation)
      .catch((value) => value)) as CalendarCoreUpstreamError;
    expect(error).toBeInstanceOf(CalendarCoreUpstreamError);
    expect(error.getStatus()).toBe(409);
    expect(error.code).toBe('request_in_progress');
  });

  it('core_feed_busy_is_503', async () => {
    const { client, incoming } = harness(
      new Response(JSON.stringify({ error: 'feed_busy' }), { status: 503 }),
    );
    const error = (await client
      .request(incoming, operation)
      .catch((value) => value)) as CalendarCoreUpstreamError;
    expect(error).toBeInstanceOf(CalendarCoreUpstreamError);
    expect(error.getStatus()).toBe(503);
    expect(error.code).toBe('feed_busy');
  });

  it('other_upstream_errors_unchanged', async () => {
    const { client, incoming, setHeader } = harness(
      new Response(JSON.stringify({ code: 'maintenance', detail: 'private fixture detail' }), {
        status: 500,
        headers: { 'Retry-After': '120' },
      }),
    );
    const error = (await client
      .request(incoming, operation)
      .catch((value) => value)) as CalendarIdentityError;
    expect(error).toBeInstanceOf(CalendarIdentityError);
    expect(error.getStatus()).toBe(503);
    expect(error.code).toBe('calendar_identity_unavailable');
    expect(JSON.stringify(error.getResponse())).not.toContain('private fixture detail');
    expect(setHeader).not.toHaveBeenCalled();
  });

  it('requires a cookie for core device status even when another credential is present', async () => {
    const { client, fetchMock } = harness(new Response('{}'));
    await expect(client.deviceStatus({ headers: {} }, 'workspace-1')).rejects.toMatchObject({
      code: 'calendar_reauthentication_required',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/**
 * EO-REFRESH-RECONNECT-1 (G4): the route-level change the old comments got
 * wrong. A refusal of OUR client (invalid_client) now answers 503
 * calendar_identity_unavailable, where it answered 401 before; a definitive
 * session denial (invalid_grant) still answers 401 calendar_reauthentication
 * _required. The CalendarIdentityError the broker throws is what the route
 * answers, so pin both sides here.
 */
describe('CalendarCoreClient re-auth verdicts (G4)', () => {
  function harnessWithRefresh(refresh: jest.Mock) {
    const user = { id: 'person-1', keycloakId: 'person-key', kcRefreshTokenEnc: 'fixture' };
    const client = new CalendarCoreClient(
      { get: () => 'https://calendar.example.com' } as never,
      { calendarSessionUser: jest.fn().mockResolvedValue(user) } as never,
      {
        calendarConfiguration: () => ({
          issuer: 'https://identity.example.com',
          clientId: 'calendar',
        }),
        refreshCalendarPerson: refresh,
        exchangeCalendarPerson: jest
          .fn()
          .mockResolvedValue({ accessToken: 'core-token', expiresIn: 60 }),
      } as never,
      { isActiveMember: jest.fn().mockResolvedValue(true) } as never,
    );
    (client as any).verifyPerson = jest.fn().mockResolvedValue(undefined);
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('{}'));
    const incoming = { headers: { cookie: 'access_token=session' }, res: {} };
    return { client, fetchMock, incoming };
  }

  const operation = {
    method: 'GET' as const,
    path: '/v1/calendars',
    workspaceId: 'workspace-1',
    scope: 'calendar:read' as const,
  };

  it('an invalid_client refusal answers 503 calendar_identity_unavailable (the route change)', async () => {
    const refresh = jest
      .fn()
      .mockRejectedValue(new CalendarIdentityError(503, 'calendar_identity_unavailable'));
    const { client, incoming, fetchMock } = harnessWithRefresh(refresh);
    const error = (await client
      .request(incoming, operation)
      .catch((value) => value)) as CalendarIdentityError;
    expect(error).toBeInstanceOf(CalendarIdentityError);
    expect(error.getStatus()).toBe(503);
    expect(error.code).toBe('calendar_identity_unavailable');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an invalid_grant denial still answers 401 calendar_reauthentication_required', async () => {
    const refresh = jest
      .fn()
      .mockRejectedValue(
        new CalendarIdentityError(401, 'calendar_reauthentication_required', 'grant_denied'),
      );
    const { client, incoming, fetchMock } = harnessWithRefresh(refresh);
    const error = (await client
      .request(incoming, operation)
      .catch((value) => value)) as CalendarIdentityError;
    expect(error).toBeInstanceOf(CalendarIdentityError);
    expect(error.getStatus()).toBe(401);
    expect(error.code).toBe('calendar_reauthentication_required');
    expect(error.reauthCause).toBe('grant_denied');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
