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

const calendar = { id: 'calendar-1', mailbox_id: 'account-1', display_name: 'Personal', timezone: 'America/New_York' };
const event = {
  id: 'event-1', uid: 'uid-1', mailbox_id: 'account-1', calendar_id: 'calendar-1',
  summary: 'Focus', start: '2026-10-29', end: '2026-10-30', all_day: true,
  description: null, location: null, attendees: [], etag: 'etag-1',
};

type Call = { url: string; init: RequestInit };
function fixture(options: { calendars?: unknown[]; events?: unknown[]; eventError?: { code: string; status: number; retryAfter?: string }; writeErrors?: string[] } = {}) {
  const calls: Call[] = [];
  let eventReads = 0;
  let writes = 0;
  const response = (body: unknown, status = 200, retryAfter?: string) => new Response(JSON.stringify(body), {
    status, headers: retryAfter ? { 'Retry-After': retryAfter } : {},
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.includes('/calendars')) return response({ items: options.calendars ?? [calendar], count: (options.calendars ?? [calendar]).length });
    if (url.includes('/devices')) return response({ items: [], count: 0 });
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
  it('signed_in_without_mailbox', async () => {
    const server = fixture();
    await renderReady();
    assert.ok(server.calls.some((call) => call.url.endsWith('/calendars')));
    assert.ok(server.calls.some((call) => call.url.includes('/devices?')));
    assert.ok(server.calls.filter((call) => call.url.includes('/calendars') || call.url.includes('/devices')).every((call) => !call.url.includes('mailbox_id=') && !call.url.includes('mailboxId=')));
    assert.equal(testing.screen.queryByText('Choose a mailbox above'), null);
  });

  it('empty_is_not_outage', async () => {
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

  it('request_in_progress_reuses_key', async () => {
    const server = fixture({ writeErrors: ['request_in_progress'] });
    await renderReady();
    testing.fireEvent.click(testing.screen.getByText('New event'));
    testing.fireEvent.change(testing.screen.getByLabelText('Title'), { target: { value: 'Meeting' } });
    testing.fireEvent.click(testing.screen.getByText('Save event'));
    await testing.waitFor(() => assert.equal(server.writes, 2));
    const writes = server.calls.filter((call) => call.init.method === 'POST');
    assert.equal(writes.length, 2);
    assert.equal(writes[0].init.body, writes[1].init.body);
    assert.equal(testing.screen.queryByText('Calendar unavailable'), null);
  });

  it('feed_busy_preserves_display', async () => {
    fixture({ eventError: { code: 'feed_busy', status: 503 } });
    await renderReady();
    testing.fireEvent.click(testing.screen.getByText('Next'));
    await testing.waitFor(() => assert.match(testing.screen.getByRole('alert').textContent ?? '', /temporarily unavailable/));
    assert.ok(testing.screen.getByText('Focus'));
    assert.equal(testing.screen.queryByText('No events in this range.'), null);
  });

  it('calendar_dates_stay_dates', async () => {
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
