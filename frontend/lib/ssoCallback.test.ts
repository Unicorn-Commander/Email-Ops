import assert from 'node:assert/strict';
import { it } from 'node:test';
import { JSDOM } from 'jsdom';
import { setStoredUser } from './api';
import { completeSsoCallback } from './ssoCallback';

it('ignores a URL token and hydrates only from the cookie session', async () => {
  const dom = new JSDOM('', { url: 'https://example.com/auth/sso-callback?token=attacker-jwt' });
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  const calls: RequestInit[] = [];
  // A token an earlier attacker link pinned: signing in must drop it.
  dom.window.localStorage.setItem('access_token', 'pinned-by-an-old-link');
  Object.assign(globalThis, {
    window: dom.window,
    fetch: async (_url: string, options: RequestInit) => {
      calls.push(options);
      return { ok: true, json: async () => ({ id: 'cookie-user' }) };
    },
  });
  try {
    const paths: string[] = [];
    await completeSsoCallback((path) => paths.push(path));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].credentials, 'include');
    assert.deepEqual(calls[0].headers, {});
    assert.equal(dom.window.localStorage.getItem('access_token'), null);
    assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('user')!), { id: 'cookie-user' });
    assert.equal(paths.length, 1);
  } finally {
    Object.assign(globalThis, { window: originalWindow, fetch: originalFetch });
    dom.window.close();
  }
});

async function land(opts: { stored?: string; status?: number }): Promise<{ paths: string[]; user: string | null }> {
  const dom = new JSDOM('', { url: 'https://example.com/auth/sso-callback?return=https://evil.example' });
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  if (opts.stored) dom.window.sessionStorage.setItem('email-ops:approval-return', opts.stored);
  Object.assign(globalThis, {
    window: dom.window,
    fetch: async () => ({
      ok: !opts.status,
      status: opts.status ?? 200,
      json: async () => ({ id: 'cookie-user' }),
    }),
  });
  try {
    const paths: string[] = [];
    await completeSsoCallback((path) => paths.push(path));
    return { paths, user: dom.window.localStorage.getItem('user') };
  } finally {
    Object.assign(globalThis, { window: originalWindow, fetch: originalFetch });
    dom.window.close();
  }
}

it('lands on /dashboard, or on the approval this browser stored, and nowhere else', async () => {
  assert.deepEqual((await land({})).paths, ['/dashboard']);
  assert.deepEqual((await land({ stored: '/approve#ws.kit' })).paths, ['/approve#ws.kit']);
  for (const stored of [
    'https://evil.example/approve#',
    '//evil.example/approve#',
    '/\\evil.example/approve#',
    'javascript:alert(1)//approve#',
    '/approve.evil#',
  ]) {
    assert.deepEqual((await land({ stored })).paths, ['/dashboard'], stored);
  }
});

it('a callback with no cookie session goes to sign-in and marks nobody signed in', async () => {
  assert.deepEqual(await land({ status: 401 }), { paths: ['/auth/login'], user: null });
});

it('every sign-in (SSO or local) drops a pinned legacy token', () => {
  const dom = new JSDOM('', { url: 'https://example.com/auth/login' });
  const originalWindow = globalThis.window;
  Object.assign(globalThis, { window: dom.window });
  try {
    dom.window.localStorage.setItem('access_token', 'pinned-by-an-old-link');
    setStoredUser({ id: 'local-admin' });
    assert.equal(dom.window.localStorage.getItem('access_token'), null);
  } finally {
    Object.assign(globalThis, { window: originalWindow });
    dom.window.close();
  }
});
