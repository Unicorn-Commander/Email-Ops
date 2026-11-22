import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.com' });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  Node: dom.window.Node,
  Element: dom.window.Element,
  DocumentFragment: dom.window.DocumentFragment,
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
for (const key of ['Event', 'CustomEvent', 'MouseEvent', 'PointerEvent', 'KeyboardEvent', 'FocusEvent', 'NodeFilter'] as const) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
}
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
// React 19 reads navigator at import; Node 20 (CI) has no global navigator, so
// expose jsdom's to keep the suite green off Node 22+ where it exists natively.
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
const elementProto = dom.window.HTMLElement.prototype;
elementProto.scrollIntoView = () => undefined;
elementProto.hasPointerCapture = () => false;
elementProto.releasePointerCapture = () => undefined;
elementProto.setPointerCapture = () => undefined;

let testing: typeof import('@testing-library/react');
let CalendarCoreView: typeof import('./CalendarCoreView').CalendarCoreView;
before(async () => {
  testing = await import('@testing-library/react');
  CalendarCoreView = (await import('./CalendarCoreView')).CalendarCoreView;
});
afterEach(() => { testing.cleanup(); dom.window.localStorage.clear(); dom.window.sessionStorage.clear(); });

const calendar = { id: 'calendar-1', mailbox_id: 'account-1', display_name: 'Personal', timezone: 'America/New_York', ctag: 'calendar-etag' };
const event = {
  id: 'event-1', uid: 'uid-1', mailbox_id: 'account-1', calendar_id: 'calendar-1',
  summary: 'Focus', start: '2026-10-29', end: '2026-10-30', all_day: true,
  description: null, location: null, attendees: [], etag: 'etag-1',
};

type Call = { url: string; init: RequestInit };
function fixture(options: { calendars?: unknown[]; events?: unknown[]; eventError?: { code: string; status: number; retryAfter?: string }; writeErrors?: string[]; sessions?: unknown[]; feeds?: unknown[]; accountDefault?: string | null } = {}) {
  const calls: Call[] = [];
  let eventReads = 0;
  let writes = 0;
  const response = (body: unknown, status = 200, retryAfter?: string) => new Response(JSON.stringify(body), {
    status, headers: retryAfter ? { 'Retry-After': retryAfter } : {},
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith('/account')) return response({ id: 'account-1', etag: 'account-etag', default_calendar_id: options.accountDefault === undefined ? 'calendar-1' : options.accountDefault });
    if (url.includes('/account/default-calendar')) return response({ id: 'account-1', etag: 'account-etag-2', default_calendar_id: 'calendar-1' });
    if (url.includes('/enrollment-sessions')) {
      if (init.method === 'POST') return response({ id: 'session-1', label: 'Phone', platform: 'apple', status: 'active', expires_at: '2099-01-01T00:00:00Z', etag: 'session-etag', url: 'https://calendar.example.com/enroll/fictional', qr: 'data:image/png;base64,ZmljdGlvbmFs' });
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      return response({ data: options.sessions ?? [], next_cursor: null });
    }
    if (url.includes('/feed-links')) {
      if (init.method === 'POST') return response({ id: 'feed-1', label: 'Family', mode: 'full', calendar_ids: ['calendar-1'], status: 'active', etag: 'feed-etag', url: 'https://calendar.example.com/feeds/fictional' });
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      return response({ data: options.feeds ?? [], next_cursor: null });
    }
    if (url.includes('/calendars/') && init.method === 'DELETE') return new Response(null, { status: 204 });
    if (url.includes('/calendars/') && init.method === 'PATCH') return response({ ...calendar, display_name: 'Renamed', etag: 'new-etag' });
    if (url.endsWith('/calendars') && init.method === 'POST') return response({ ...calendar, id: 'calendar-2', display_name: 'New calendar' });
    if (url.includes('/calendars')) return response({ items: options.calendars ?? [calendar], count: (options.calendars ?? [calendar]).length });
    if (url.includes('/devices')) return response({ data: [], next_cursor: null });
    if (url.includes('/events') && (!init.method || init.method === 'GET')) {
      eventReads++;
      if (options.eventError && eventReads > 1) return response({ error: options.eventError.code }, options.eventError.status, options.eventError.retryAfter);
      return response({ items: options.events ?? [event], count: (options.events ?? [event]).length });
    }
    if (url.includes('/events')) {
      writes++;
      const code = options.writeErrors?.[writes - 1];
      if (code) return response({ error: code }, code === 'request_in_progress' ? 409 : 503);
      return response({ ...event, ...JSON.parse(String(init.body ?? '{}')), id: 'created-1' });
    }
    throw new Error(`Unexpected fixture URL: ${url}`);
  }) as typeof fetch;
  return { calls, get writes() { return writes; } };
}

async function renderReady() {
  const { render, screen, waitFor } = testing;
  render(<CalendarCoreView workspaceId="workspace-1" />);
  await waitFor(() => assert.ok(screen.getByText('Focus')));
}

describe('CalendarCoreView', () => {
  it('no_mailbox_calendar_list', async () => {
    const server = fixture();
    await renderReady();
    assert.ok(server.calls.some((call) => call.url.endsWith('/calendars')));
    assert.ok(server.calls.some((call) => call.url.includes('/devices')));
    assert.ok(server.calls.some((call) => call.url.endsWith('/account')));
    assert.ok(server.calls.filter((call) => call.url.includes('/calendars') || call.url.includes('/devices')).every((call) => !call.url.includes('mailbox_id=') && !call.url.includes('mailboxId=')));
    assert.equal(testing.screen.queryByText('Choose a mailbox above'), null);
  });

  it('empty_vs_maintenance', async () => {
    fixture({ events: [] });
    testing.render(<CalendarCoreView workspaceId="workspace-1" />);
    await testing.waitFor(() => assert.ok(testing.screen.getByText('No events in this range.')));
    assert.equal(testing.screen.queryByRole('alert'), null);
  });

  it('maintenance_preserves_reads_and_pending_edits', async () => {
    fixture({ eventError: { code: 'maintenance', status: 503, retryAfter: '30' } });
    await renderReady();
    testing.fireEvent.click(testing.screen.getByText('Focus'));
    testing.fireEvent.change(testing.screen.getByLabelText('Title'), { target: { value: 'Revised focus' } });
    testing.fireEvent.click(testing.screen.getByText('Next'));
    await testing.waitFor(() => assert.match(dom.window.document.querySelector('[role="alert"]')?.textContent ?? '', /Try again in 30 seconds/));
    assert.ok(testing.screen.getByText('Focus'));
    assert.equal((testing.screen.getByLabelText('Title') as HTMLInputElement).value, 'Revised focus');
    assert.ok((testing.screen.getByText('Save event') as HTMLButtonElement).disabled);
  });

  it('request_in_progress_same_key', async () => {
    const server = fixture({ writeErrors: ['request_in_progress'] });
    await renderReady();
    testing.fireEvent.click(testing.screen.getByText('New event'));
    testing.fireEvent.change(testing.screen.getByLabelText('Title'), { target: { value: 'Meeting' } });
    testing.fireEvent.click(testing.screen.getByText('Save event'));
    await testing.waitFor(() => assert.equal(server.writes, 2));
    const writes = server.calls.filter((call) => call.init.method === 'POST');
    assert.equal(writes.length, 2);
    assert.equal(writes[0].init.body, writes[1].init.body);
    assert.equal((writes[0].init.headers as Record<string, string>)['Idempotency-Key'], (writes[1].init.headers as Record<string, string>)['Idempotency-Key']);
    assert.equal(testing.screen.queryByText('Calendar unavailable'), null);
  });

  it('feed_busy_visible', async () => {
    fixture({ eventError: { code: 'feed_busy', status: 503 } });
    await renderReady();
    testing.fireEvent.click(testing.screen.getByText('Next'));
    await testing.waitFor(() => assert.match(testing.screen.getByRole('alert').textContent ?? '', /temporarily unavailable/));
    assert.ok(testing.screen.getByText('Focus'));
    assert.equal(testing.screen.queryByText('No events in this range.'), null);
  });

  it('all_day_cross_zone', async () => {
    const server = fixture();
    await renderReady();
    testing.fireEvent.click(testing.screen.getByText('Focus'));
    assert.equal((testing.screen.getByLabelText('Starts') as HTMLInputElement).value, '2026-10-29');
    assert.equal((testing.screen.getByLabelText('Ends') as HTMLInputElement).value, '2026-10-30');
    testing.fireEvent.click(testing.screen.getByText('Save event'));
    await testing.waitFor(() => assert.equal(server.writes, 1));
    const body = JSON.parse(String(server.calls.find((call) => call.init.method === 'PATCH')?.init.body));
    assert.equal(body.start, '2026-10-29');
    assert.equal(body.end, '2026-10-30');
  });


  it('month_week_day_agenda', async () => {
    const server = fixture();
    await renderReady();
    for (const view of ['Week', 'Day', 'Agenda', 'Month']) {
      testing.fireEvent.click(testing.screen.getByText(view));
      assert.ok(testing.screen.getByText('Focus'));
    }
    assert.ok(server.calls.some((call) => call.url.includes('/events?')));
  });

  it('enrollment_qr_and_expiry', async () => {
    const server = fixture();
    await renderReady();
    testing.fireEvent.change(testing.screen.getByLabelText('Enrollment label'), { target: { value: 'Phone' } });
    testing.fireEvent.click(testing.screen.getByText('Create enrollment'));
    await testing.waitFor(() => assert.ok(testing.screen.getByAltText('Enrollment QR code')));
    assert.ok(testing.screen.getByText('https://calendar.example.com/enroll/fictional'));
    testing.fireEvent.click(testing.screen.getByText('Done'));
    assert.equal(testing.screen.queryByText('https://calendar.example.com/enroll/fictional'), null);
    assert.ok(server.calls.some((call) => call.url.includes('/enrollment-sessions') && call.init.method === 'POST'));
  });

  it('agent_request_human_approval', async () => {
    const server = fixture({ sessions: [{ id: 'session-1', label: 'Agent phone', platform: 'android', status: 'pending', expires_at: '2099-01-01T00:00:00Z', etag: 'session-etag' }] });
    await renderReady();
    await testing.waitFor(() => assert.ok(testing.screen.getByText('Approve request')));
    testing.fireEvent.click(testing.screen.getByText('Approve request'));
    await testing.waitFor(() => assert.ok(server.calls.some((call) => call.url.endsWith('/enrollment-sessions/session-1/approve'))));
    const call = server.calls.find((item) => item.url.endsWith('/enrollment-sessions/session-1/approve'))!;
    assert.equal((call.init.headers as Record<string, string>)['If-Match'], 'session-etag');
  });

  it('manual_fallback', async () => {
    fixture();
    await renderReady();
    assert.ok(testing.screen.getByText(/Manual setup is available/));
  });

  it('feed_full_busy_one_time_url', async () => {
    const server = fixture();
    await renderReady();
    testing.fireEvent.change(testing.screen.getByLabelText('Feed label'), { target: { value: 'Family' } });
    testing.fireEvent.click(testing.screen.getByRole('group', { name: 'Calendars to include' }).querySelector('input')!);
    testing.fireEvent.click(testing.screen.getByText('Create feed'));
    await testing.waitFor(() => assert.ok(testing.screen.getByText('https://calendar.example.com/feeds/fictional')));
    const call = server.calls.find((item) => item.url.endsWith('/feed-links') && item.init.method === 'POST');
    assert.deepEqual(JSON.parse(String(call?.init.body)), { label: 'Family', calendar_ids: ['calendar-1'], mode: 'full' });
    testing.fireEvent.click(testing.screen.getByText('Done'));
    testing.fireEvent.change(testing.screen.getByLabelText('Feed label'), { target: { value: 'Availability' } });
    testing.fireEvent.change(testing.screen.getByLabelText('Feed mode'), { target: { value: 'busy' } });
    testing.fireEvent.click(testing.screen.getByText('Create feed'));
    await testing.waitFor(() => assert.equal(server.calls.filter((item) => item.url.endsWith('/feed-links') && item.init.method === 'POST').length, 2));
    const busy = server.calls.filter((item) => item.url.endsWith('/feed-links') && item.init.method === 'POST')[1];
    assert.equal(JSON.parse(String(busy.init.body)).mode, 'busy');
  });

  it('feed_rotate_revoke', async () => {
    const server = fixture({ feeds: [{ id: 'feed-1', label: 'Family', mode: 'busy', status: 'active', calendar_ids: ['calendar-1'], expires_at: null, etag: 'feed-etag' }] });
    await renderReady();
    await testing.waitFor(() => assert.ok(testing.screen.getByText('Rotate URL')));
    testing.fireEvent.click(testing.screen.getByText('Rotate URL'));
    await testing.waitFor(() => assert.ok(server.calls.some((call) => call.url.endsWith('/feed-links/feed-1/rotate'))));
    const call = server.calls.find((item) => item.url.endsWith('/feed-links/feed-1/rotate'))!;
    assert.equal((call.init.headers as Record<string, string>)['If-Match'], 'feed-etag');
    testing.fireEvent.click(testing.screen.getByText('Done'));
    testing.fireEvent.click(testing.screen.getByText('Revoke', { selector: 'button' }));
    await testing.waitFor(() => assert.ok(server.calls.some((item) => item.url.endsWith('/feed-links/feed-1') && item.init.method === 'DELETE')));
  });

  it('calendar_crud_default_delete', async () => {
    const server = fixture({ accountDefault: null });
    await renderReady();
    testing.fireEvent.click(testing.screen.getByText('Make default'));
    await testing.waitFor(() => assert.ok(server.calls.some((call) => call.url.endsWith('/account/default-calendar'))));
    testing.fireEvent.change(testing.screen.getByLabelText('Calendar name'), { target: { value: 'New calendar' } });
    testing.fireEvent.click(testing.screen.getByText('Create calendar'));
    await testing.waitFor(() => assert.ok(server.calls.some((call) => call.url.endsWith('/calendars') && call.init.method === 'POST')));
    testing.fireEvent.change(testing.screen.getByLabelText('Calendar name'), { target: { value: 'Renamed' } });
    testing.fireEvent.click(testing.screen.getByText('Rename selected'));
    await testing.waitFor(() => assert.ok(server.calls.some((call) => call.url.endsWith('/calendars/calendar-1') && call.init.method === 'PATCH')));
    assert.equal((server.calls.find((call) => call.url.endsWith('/calendars/calendar-1') && call.init.method === 'PATCH')?.init.headers as Record<string, string>)['If-Match'], 'calendar-etag');
    dom.window.confirm = () => true;
    testing.fireEvent.click(testing.screen.getByText('Delete selected'));
    await testing.waitFor(() => assert.ok(server.calls.some((call) => call.url.endsWith('/calendars/calendar-1') && call.init.method === 'DELETE')));
  });

  it('person_context_and_no_secret_storage', async () => {
    const server = fixture();
    const localWrites: string[] = [];
    const sessionWrites: string[] = [];
    const localSet = dom.window.localStorage.setItem.bind(dom.window.localStorage);
    const sessionSet = dom.window.sessionStorage.setItem.bind(dom.window.sessionStorage);
    dom.window.localStorage.setItem = ((key: string, value: string) => { localWrites.push(key); localSet(key, value); }) as typeof dom.window.localStorage.setItem;
    dom.window.sessionStorage.setItem = ((key: string, value: string) => { sessionWrites.push(key); sessionSet(key, value); }) as typeof dom.window.sessionStorage.setItem;
    await renderReady();
    assert.ok(testing.screen.getByText('Your signed-in calendar account'));
    assert.ok(server.calls.every((call) => (call.init.credentials ?? 'include') === 'include'));
    assert.deepEqual(localWrites, []);
    assert.deepEqual(sessionWrites, []);
  });
});
