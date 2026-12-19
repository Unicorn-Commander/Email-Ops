import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com/dashboard',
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
for (const key of ['Event', 'CustomEvent', 'MouseEvent', 'PointerEvent', 'KeyboardEvent'] as const) {
  Object.defineProperty(globalThis, key, {
    value: dom.window[key],
    configurable: true,
    writable: true,
  });
}
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
Object.defineProperty(globalThis, 'navigator', {
  value: dom.window.navigator,
  configurable: true,
  writable: true,
});
Object.defineProperty(globalThis, 'self', { value: dom.window, configurable: true, writable: true });

let testing: typeof import('@testing-library/react');

before(async () => {
  testing = await import('@testing-library/react');
});
afterEach(() => {
  testing.cleanup();
  dom.window.localStorage.clear();
});

const SWEEP_LINE = 'Last sweep freed estimated storage safely.';
const NEUTRAL_LINE = 'Nothing needs your attention right now.';

/** Hermetic fixture: linked account, clean stats, switchable cleanup activity. */
function fixture(activityItems: unknown[]) {
  dom.window.localStorage.setItem('user', JSON.stringify({ id: 'u-1', email: 'dana@example.com' }));
  const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/connected-accounts/gmail/cleanup/activity')) {
      return response({ items: activityItems });
    }
    if (url.includes('/connected-accounts/gmail/stats')) {
      return response({
        available: true,
        provider: 'gmail',
        stats: {
          total_messages: 12,
          total_threads: 9,
          unread_count: 0,
          promotional_count: 0,
          social_count: 0,
          storage_used_bytes: 1000,
          storage_limit_bytes: 10000,
        },
      });
    }
    if (url.endsWith('/connected-accounts')) {
      return response({ accounts: [{ provider: 'gmail', linked: true }] });
    }
    throw new Error(`Unexpected fixture URL: ${url}`);
  }) as typeof fetch;
}

async function renderPage() {
  const { AppRouterContext } = await import(
    'next/dist/shared/lib/app-router-context.shared-runtime'
  );
  const { ConnectedAccountsProvider } = await import('../../components/ConnectedAccountsProvider');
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

describe('Dashboard AllClear sweep copy (EO-FIRST-RUN-BATCH-1 E5)', () => {
  it('never claims a sweep on an inbox that has none', async () => {
    const { screen, waitFor } = testing;
    fixture([]);
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText(/Inbox's clean\. Nothing needs you\./)));
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.equal(bodyText.includes(SWEEP_LINE), false);
    assert.ok(bodyText.includes(NEUTRAL_LINE));
  });

  it('keeps the sweep line once cleanup activity exists', async () => {
    const { screen, waitFor } = testing;
    fixture([
      {
        id: 'batch-1',
        provider: 'gmail',
        action: 'trash',
        mode: 'trash',
        state: 'done',
        summary: 'Trashed 30 threads',
        params: '',
        result: '',
        backup_ref: null,
        undoable: false,
      },
    ]);
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText(/Inbox's clean\. Nothing needs you\./)));
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.ok(bodyText.includes(SWEEP_LINE));
    assert.equal(bodyText.includes(NEUTRAL_LINE), false);
  });
});
