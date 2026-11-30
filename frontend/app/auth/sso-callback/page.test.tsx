import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com/auth/sso-callback?token=attacker-jwt',
});
const fetches: { url: string; headers: unknown }[] = [];
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async (url: string, init: RequestInit) => {
    fetches.push({ url, headers: init.headers });
    return { ok: true, json: async () => ({ id: 'cookie-user' }) };
  },
});
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

let testing: typeof import('@testing-library/react');
before(async () => {
  testing = await import('@testing-library/react');
});
after(() => testing.cleanup());

it('the callback page ignores ?token= and signs in from the cookie session only', async () => {
  const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime');
  const { SearchParamsContext } = await import('next/dist/shared/lib/hooks-client-context.shared-runtime');
  const { default: Page } = await import('./page');
  const replaced: string[] = [];
  const router = { replace: (path: string) => replaced.push(path) };
  testing.render(
    <AppRouterContext.Provider value={router as never}>
      <SearchParamsContext.Provider value={new URLSearchParams(dom.window.location.search) as never}>
        <Page />
      </SearchParamsContext.Provider>
    </AppRouterContext.Provider>,
  );
  await testing.waitFor(() => assert.deepEqual(replaced, ['/dashboard']));
  assert.equal(fetches.length, 1);
  assert.deepEqual(fetches[0].headers, {});
  assert.equal(dom.window.localStorage.getItem('access_token'), null);
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('user')!), { id: 'cookie-user' });
});
