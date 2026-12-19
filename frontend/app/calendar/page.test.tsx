import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com/calendar',
});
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
for (const key of [
  'Event',
  'CustomEvent',
  'MouseEvent',
  'PointerEvent',
  'KeyboardEvent',
  'FocusEvent',
  'NodeFilter',
] as const) {
  Object.defineProperty(globalThis, key, {
    value: dom.window[key],
    configurable: true,
    writable: true,
  });
}
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
// React 19 reads navigator at import; Node 20 (CI) has no global navigator, so
// expose jsdom's to keep the suite green off Node 22+ where it exists natively.
Object.defineProperty(globalThis, 'navigator', {
  value: dom.window.navigator,
  configurable: true,
  writable: true,
});
// next/link's prefetch hook calls self.requestIdleCallback; Node has no self.
Object.defineProperty(globalThis, 'self', {
  value: dom.window,
  configurable: true,
  writable: true,
});
const elementProto = dom.window.HTMLElement.prototype;
elementProto.scrollIntoView = () => undefined;
elementProto.hasPointerCapture = () => false;
elementProto.releasePointerCapture = () => undefined;
elementProto.setPointerCapture = () => undefined;

let testing: typeof import('@testing-library/react');

before(async () => {
  testing = await import('@testing-library/react');
});
afterEach(() => {
  testing.cleanup();
  dom.window.localStorage.clear();
});

const WS = 'workspace-1';
const calendar = {
  id: 'calendar-1',
  mailbox_id: 'mb-2',
  href: 'https://calendar.example.com/c',
  display_name: 'Personal',
  timezone: 'America/New_York',
  ctag: 'ctag-1',
};

function mailbox(id: string): Record<string, unknown> {
  return {
    id,
    email_address: `owner-${id}@example.com`,
    display_name: null,
    owner_kind: 'HUMAN',
    owner_key: null,
    kind: 'user',
    provider: 'stalwart',
    provision_state: 'READY',
    is_default: id === 'mb-2',
    postmark_lane: false,
    active: true,
    agent_count: 0,
    created_at: null,
    updated_at: null,
  };
}

/**
 * EO-SILENT-F4: the per-mailbox `failed` flag must reach the UI. The fixture
 * serves the workspace, the legacy calendar backend setting, two mailboxes and
 * a per-mailbox calendar list whose failures are switchable. No network.
 */
function fixture(failingMailboxIds: string[]) {
  const response = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/auth/me/workspaces')) {
      return response({
        workspaces: [
          {
            workspace_id: WS,
            slug: 'acme',
            display_name: 'Acme',
            role: 'OWNER',
            is_default: true,
          },
        ],
      });
    }
    if (url.includes('/settings')) return response({ calendar_backend: 'legacy' });
    if (url.includes('/mailboxes')) {
      return response({ items: [mailbox('mb-1'), mailbox('mb-2')], count: 2 });
    }
    if (url.includes('/calendars')) {
      const mailboxId = new URL(url, 'https://example.com').searchParams.get('mailbox_id');
      if (mailboxId && failingMailboxIds.includes(mailboxId)) {
        return response({ message: 'calendar read exploded' }, 500);
      }
      return response({ items: [calendar], count: 1 });
    }
    if (url.includes('/events')) return response({ items: [], count: 0 });
    if (url.includes('/devices') || url.includes('/feed-links')) {
      return response({ data: [], next_cursor: null });
    }
    throw new Error(`Unexpected fixture URL: ${url}`);
  }) as typeof fetch;
}

async function renderPage() {
  const { AppRouterContext } = await import(
    'next/dist/shared/lib/app-router-context.shared-runtime'
  );
  const { ActiveWorkspaceProvider } = await import(
    '../../components/ActiveWorkspaceProvider'
  );
  const { default: Page } = await import('./page');
  const router = { push: () => undefined, replace: () => undefined };
  testing.render(
    <AppRouterContext.Provider value={router as never}>
      <ActiveWorkspaceProvider>
        <Page />
      </ActiveWorkspaceProvider>
    </AppRouterContext.Provider>,
  );
}

describe('Calendar mailbox failures (EO-SILENT-F4)', () => {
  it('every mailbox failing is an error state, not an empty calendar', async () => {
    const { screen, waitFor } = testing;
    fixture(['mb-1', 'mb-2']);
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText('Calendar unavailable')));
    assert.match(screen.getByText('Calendar unavailable').textContent ?? '', /unavailable/i);
    assert.ok(screen.getByRole('button', { name: 'Try again' }));
    assert.equal(
      screen.queryByText('No calendar is connected for this mailbox.'),
      null,
    );
  });

  it('some mailboxes failing shows a one-line notice naming the count', async () => {
    const { screen, waitFor } = testing;
    fixture(['mb-1']);
    await renderPage();
    await waitFor(() =>
      assert.match(document.body.textContent ?? '', /1 mailbox could not be read/),
    );
    // The readable mailbox still renders; this is not the all-failed error.
    assert.equal(screen.queryByText('Calendar unavailable'), null);
    assert.ok(screen.getByText('Personal'));
  });

  it('no failures shows no notice', async () => {
    const { screen, waitFor } = testing;
    fixture([]);
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText('Personal')));
    assert.equal(
      (document.body.textContent ?? '').includes('could not be read'),
      false,
    );
  });
});

describe('Calendar zero-mailbox empty state (EO-FIRST-RUN-BATCH-1 E2)', () => {
  it('renders a connect-mailbox empty state with no codename and no Try again', async () => {
    const { screen, waitFor } = testing;
    const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/me/workspaces')) {
        return response({
          workspaces: [
            { workspace_id: WS, slug: 'acme', display_name: 'Acme', role: 'OWNER', is_default: true },
          ],
        });
      }
      if (url.includes('/settings')) return response({ calendar_backend: 'legacy' });
      if (url.includes('/mailboxes')) return response({ items: [], count: 0 });
      throw new Error(`Unexpected fixture URL: ${url}`);
    }) as typeof fetch;
    await renderPage();
    await waitFor(() =>
      assert.ok(screen.getByText('Connect a mailbox to use the calendar.')),
    );
    const bodyText = document.body.textContent ?? '';
    assert.equal(bodyText.includes('Davis'), false);
    assert.equal(screen.queryByRole('button', { name: 'Try again' }), null);
    assert.equal(bodyText.includes('Calendar unavailable'), false);
    const link = screen.getByRole('link', { name: 'Connect a mailbox' });
    assert.equal(link.getAttribute('href'), '/accounts');
  });

  it('shows no codename anywhere, including the event editor dialog', async () => {
    const { fireEvent, screen, waitFor } = testing;
    fixture([]);
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText('Personal')));
    assert.equal((document.body.textContent ?? '').includes('Davis'), false);
    fireEvent.click(screen.getByRole('button', { name: 'New event' }));
    await waitFor(() =>
      assert.ok(screen.getByText('Your changes are saved to the selected calendar.')),
    );
    assert.equal((document.body.textContent ?? '').includes('Davis'), false);
  });
});
