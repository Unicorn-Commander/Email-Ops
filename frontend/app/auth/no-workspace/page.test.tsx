import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com/auth/no-workspace',
});
const fetches: { url: string; init: RequestInit | undefined }[] = [];
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
  fetch: (async (url: string, init?: RequestInit) => {
    fetches.push({ url, init });
    return { ok: true, json: async () => ({}) };
  }) as typeof fetch,
});
Object.defineProperty(globalThis, 'navigator', {
  value: dom.window.navigator,
  configurable: true,
  writable: true,
});

let testing: typeof import('@testing-library/react');
before(async () => {
  testing = await import('@testing-library/react');
});
after(() => testing.cleanup());

it('explains the missing workspace and signs the visitor out to the login page', async () => {
  const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime');
  const { default: Page } = await import('./page');
  const replaced: string[] = [];
  const router = { replace: (path: string) => replaced.push(path) };
  // Seed a stale session so the sign-out action is observable.
  dom.window.localStorage.setItem('access_token', 'attacker-jwt');
  dom.window.localStorage.setItem('user', JSON.stringify({ id: 'cookie-user' }));

  const { fireEvent, screen } = testing;
  testing.render(
    <AppRouterContext.Provider value={router as never}>
      <Page />
    </AppRouterContext.Provider>,
  );

  assert.match(screen.getByRole('heading', { level: 1 }).textContent ?? '', /No workspace yet/);
  const copy = (screen.getByText(/a member of a workspace yet/).textContent ?? '');
  assert.equal(
    copy,
    'You\u2019re signed in, but your account isn\u2019t a member of a workspace yet. ' +
      'Ask a workspace administrator to invite you.',
  );
  assert.equal(copy.includes('different account'), false);
  assert.equal(copy.includes('\u2014'), false);
  // No network traffic before the visitor acts.
  assert.equal(fetches.length, 0);
  assert.deepEqual(replaced, []);

  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  assert.deepEqual(replaced, ['/auth/login']);
  assert.equal(dom.window.localStorage.getItem('access_token'), null);
  assert.equal(dom.window.localStorage.getItem('user'), null);
  await testing.waitFor(() => assert.equal(fetches.length, 1));
  assert.match(fetches[0].url, /\/auth\/logout$/);
  assert.equal((fetches[0].init as RequestInit).method, 'POST');
});
