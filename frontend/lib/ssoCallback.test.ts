import assert from 'node:assert/strict';
import { it } from 'node:test';
import { JSDOM } from 'jsdom';
import { completeSsoCallback } from './ssoCallback';

it('ignores a URL token and hydrates only from the cookie session', async () => {
  const dom = new JSDOM('', { url: 'https://example.com/auth/sso-callback?token=attacker-jwt' });
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  const calls: RequestInit[] = [];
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
