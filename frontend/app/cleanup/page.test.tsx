import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com/cleanup',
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

const batch = {
  id: 'batch-1',
  provider: 'gmail',
  action: 'trash',
  mode: 'dry_run',
  state: 'COMPLETED',
  summary: 'Trashed 3 promotional messages',
  params: '{}',
  result: '{}',
  undoable: false,
  created_at: '2026-12-01T10:00:00.000Z',
  updated_at: '2026-12-01T10:00:00.000Z',
};

type ActivityMode = 'fail' | 'empty' | 'items';

/**
 * EO-SILENT-F3: the audit-log fetch must not swallow failures into the empty
 * state. Fixture serves the connected-accounts list plus a switchable audit
 * activity response; nothing leaves the process (no network).
 */
function fixture(getMode: () => ActivityMode) {
  const activityCalls: string[] = [];
  const response = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/connected-accounts')) {
      return response({ accounts: [{ provider: 'gmail', linked: true }] });
    }
    if (url.includes('/cleanup/activity')) {
      activityCalls.push(url);
      const mode = getMode();
      if (mode === 'fail') {
        return response({ message: 'The audit log could not be read.' }, 500);
      }
      return response({ items: mode === 'items' ? [batch] : [] });
    }
    throw new Error(`Unexpected fixture URL: ${url}`);
  }) as typeof fetch;
  return { activityCalls };
}

async function renderPage() {
  dom.window.localStorage.setItem('access_token', 'test-token');
  const { AppRouterContext } = await import(
    'next/dist/shared/lib/app-router-context.shared-runtime'
  );
  const { ConnectedAccountsProvider } = await import(
    '../../components/ConnectedAccountsProvider'
  );
  const { default: Page } = await import('./page');
  const router = { push: () => undefined, replace: () => undefined };
  testing.render(
    <AppRouterContext.Provider value={router as never}>
      <ConnectedAccountsProvider>
        <Page />
      </ConnectedAccountsProvider>
    </AppRouterContext.Provider>,
  );
}

describe('Cleanup audit log (EO-SILENT-F3)', () => {
  it('shows an error state with Retry when the audit fetch fails, not the empty state', async () => {
    const { screen, waitFor } = testing;
    fixture(() => 'fail');
    await renderPage();
    await waitFor(() => assert.ok(screen.getByRole('alert')));
    const alert = screen.getByRole('alert');
    assert.match(alert.textContent ?? '', /Audit log unavailable/);
    assert.match(alert.textContent ?? '', /The audit log could not be read\./);
    assert.ok(screen.getByRole('button', { name: 'Retry' }));
    // The failure must not masquerade as "nothing has run yet".
    assert.equal(screen.queryByText('No audit entries yet.'), null);
    assert.equal(alert.textContent?.includes('\u2014'), false);
  });

  it('Retry recovers: a real empty list still renders the empty state', async () => {
    const { fireEvent, screen, waitFor } = testing;
    let mode: ActivityMode = 'fail';
    fixture(() => mode);
    await renderPage();
    await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Retry' })));
    mode = 'empty';
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => assert.ok(screen.getByText('No audit entries yet.')));
    assert.equal(screen.queryByRole('alert'), null);
  });

  it('Retry recovers: entries render once the fetch succeeds', async () => {
    const { fireEvent, screen, waitFor } = testing;
    let mode: ActivityMode = 'fail';
    const server = fixture(() => mode);
    await renderPage();
    await waitFor(() => assert.ok(screen.getByRole('button', { name: 'Retry' })));
    mode = 'items';
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => assert.ok(screen.getByText('trash · dry_run')));
    assert.equal(screen.queryByRole('alert'), null);
    assert.ok(server.activityCalls.length >= 2);
  });
});
