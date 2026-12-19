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

/** Calls to the cleanup-activity endpoint, so assertions wait for the fetch. */
let activityCalls = 0;

/** Hermetic fixture: linked account, clean stats, switchable cleanup activity. */
function fixture(activityItems: unknown[]) {
  activityCalls = 0;
  dom.window.localStorage.setItem('user', JSON.stringify({ id: 'u-1', email: 'dana@example.com' }));
  const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/connected-accounts/gmail/cleanup/activity')) {
      activityCalls += 1;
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

/** A cleanup batch as the activity endpoint returns it (states from the API). */
function batch(state: string) {
  return {
    id: `batch-${state}`,
    provider: 'gmail',
    action: 'trash',
    mode: 'trash',
    state,
    summary: 'Trashed 30 threads',
    params: '',
    result: '',
    backup_ref: null,
    undoable: false,
  };
}

/** Wait until the cleanup-activity fixture has been called and settled. */
async function settleActivity() {
  await testing.waitFor(() => assert.ok(activityCalls >= 1));
  // One more tick so the state update from the resolved fetch has rendered.
  await new Promise((resolve) => setTimeout(resolve, 10));
}

/** Render with the given activity items and return the settled page text. */
async function renderWithActivity(activityItems: unknown[]): Promise<string> {
  const { screen, waitFor } = testing;
  fixture(activityItems);
  await renderPage();
  await waitFor(() => assert.ok(screen.getByText(/Inbox's clean\. Nothing needs you\./)));
  await settleActivity();
  return dom.window.document.body.textContent ?? '';
}

describe('Dashboard AllClear sweep copy (EO-FIRST-RUN-BATCH-1 E5)', () => {
  it('never claims a sweep on an inbox that has none', async () => {
    const bodyText = await renderWithActivity([]);
    assert.equal(bodyText.includes(SWEEP_LINE), false);
    assert.ok(bodyText.includes(NEUTRAL_LINE));
  });

  for (const state of ['pending', 'rejected', 'failed', 'undone', 'canceled']) {
    it(`shows the neutral line when the only batch is ${state}`, async () => {
      const bodyText = await renderWithActivity([batch(state)]);
      assert.equal(
        bodyText.includes(SWEEP_LINE),
        false,
        `a ${state} batch freed nothing, so no sweep claim`,
      );
      assert.ok(bodyText.includes(NEUTRAL_LINE));
    });
  }

  it('keeps the sweep line once a completed batch exists', async () => {
    const bodyText = await renderWithActivity([batch('completed')]);
    assert.ok(bodyText.includes(SWEEP_LINE));
    assert.equal(bodyText.includes(NEUTRAL_LINE), false);
  });
});
