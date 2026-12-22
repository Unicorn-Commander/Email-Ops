// EO-HEADER-OVERLAP-1: the shared top bar must not lie over itself when the
// right rail eats its width (1280 screen, rail open). Guards on the built-in
// yielding rules: the brand text never wraps, the provider badge is never
// squeezed, and the stop switch (Pause all agents) stays rendered with the
// rail open AND closed.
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
  dom.window.localStorage.setItem(
    'user',
    JSON.stringify({ id: 'u-1', email: 'dana@example.com' }),
  );
  // Hermetic: every API read answers with the smallest useful payload.
  const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/connected-accounts')) {
      return response({ accounts: [{ provider: 'gmail', linked: true }] });
    }
    return response({});
  }) as typeof fetch;
});

afterEach(() => testing.cleanup());

async function renderTopbar(railOpen: boolean) {
  const { AppRouterContext } = await import(
    'next/dist/shared/lib/app-router-context.shared-runtime'
  );
  const { ConnectedAccountsProvider } = await import('./ConnectedAccountsProvider');
  const { Topbar } = await import('./AppShell');
  const router = { push: () => undefined, replace: () => undefined };
  return testing.render(
    <AppRouterContext.Provider value={router as never}>
      <ConnectedAccountsProvider>
        <Topbar
          onToggleRail={() => undefined}
          railOpen={railOpen}
          agentsPaused={false}
          onTogglePause={() => undefined}
        />
      </ConnectedAccountsProvider>
    </AppRouterContext.Provider>,
  );
}

describe('Topbar header-overlap guards (EO-HEADER-OVERLAP-1)', () => {
  it('keeps the brand text on one line (whitespace-nowrap)', async () => {
    const { getByText } = await renderTopbar(true);
    const brand = getByText((_, element) =>
      element?.tagName === 'DIV' && (element.textContent ?? '').startsWith('Email-Ops'),
    );
    assert.match(brand.className, /whitespace-nowrap/);
    // "/ Command" is a suffix that can be hidden first; the name stays.
    assert.ok(brand.textContent?.includes('/ Command'));
  });

  it('never squeezes the round provider badge (shrink-0)', async () => {
    const { container } = await renderTopbar(true);
    const badge = container.querySelector('header span.rounded-full');
    assert.ok(badge instanceof dom.window.HTMLElement, 'provider badge renders');
    assert.match(badge.className, /shrink-0/);
  });

  it('names the picker with the active space even when its text gives way', async () => {
    const { getByRole } = await renderTopbar(true);
    const picker = getByRole('button', { name: /Switch space: All inboxes/ });
    assert.ok(picker.className.includes('max-w-[170px]'));
  });

  for (const railOpen of [true, false]) {
    it(`renders the Pause all agents stop switch with the rail ${railOpen ? 'open' : 'closed'}`, async () => {
      const { getByRole } = await renderTopbar(railOpen);
      const pause = getByRole('button', { name: 'Pause all agents' });
      assert.ok(pause.className.includes('inline-flex'));
    });
  }
});
