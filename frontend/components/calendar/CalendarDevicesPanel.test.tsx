import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.com/calendar' });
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
let CalendarDevicesPanel: typeof import('./CalendarDevicesPanel').CalendarDevicesPanel;
before(async () => {
  testing = await import('@testing-library/react');
  CalendarDevicesPanel = (await import('./CalendarDevicesPanel')).CalendarDevicesPanel;
});
afterEach(() => testing.cleanup());

const mailbox = {
  id: 'mb-1',
  email_address: 'fictional@example.com',
  display_name: null,
  owner_kind: 'user',
  owner_key: 'user-1',
  kind: 'hosted',
  provider: 'james',
  provision_state: 'ready',
  is_default: true,
  postmark_lane: false,
  active: true,
  agent_count: 0,
  created_at: null,
  updated_at: null,
};
const device = {
  id: 'dev-1',
  mailbox_id: 'mb-1',
  label: 'Fictional phone',
  davis_app_id: 'app-1',
  created_at: '2026-12-01T08:00:00Z',
  expires_at: '2027-03-01T08:00:00Z',
  revoked_at: null,
  status: 'active',
};

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function renderPanel() {
  testing.render(
    <CalendarDevicesPanel
      workspaceId="ws-1"
      mailboxes={[mailbox] as never}
      mailboxId="mb-1"
    />,
  );
}

describe('CalendarDevicesPanel error copy (EO-FIRST-RUN-BATCH-1 P2-2)', () => {
  it('shows the plain device-key refusal from the API with no codename', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      response({ statusCode: 400, message: 'Device keys work only for a mailbox with a calendar.' }, 400)) as typeof fetch;
    try {
      renderPanel();
      const alert = await testing.screen.findByRole('alert');
      assert.equal(alert.textContent, 'Device keys work only for a mailbox with a calendar.');
      assert.equal((document.body.textContent ?? '').includes('Davis'), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('shows the plain revoke failure from the API with no codename', async () => {
    const originalFetch = globalThis.fetch;
    dom.window.confirm = () => true;
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if ((init.method ?? 'GET') === 'DELETE') {
        return response({ statusCode: 502, message: 'We could not confirm the key was revoked. Try again.' }, 502);
      }
      return response({ items: [device], count: 1 });
    }) as typeof fetch;
    try {
      renderPanel();
      const revoke = await testing.screen.findByRole('button', { name: 'Revoke' });
      testing.fireEvent.click(revoke);
      const alert = await testing.screen.findByRole('alert');
      assert.equal(alert.textContent, 'We could not confirm the key was revoked. Try again.');
      assert.equal((document.body.textContent ?? '').includes('Davis'), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
