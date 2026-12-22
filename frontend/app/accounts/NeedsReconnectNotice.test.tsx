import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { useState } from 'react';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com/accounts',
});
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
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
if (!globalThis.getComputedStyle) {
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
}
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
let notice: typeof import('./NeedsReconnectNotice');
let api: typeof import('../../lib/api');

before(async () => {
  testing = await import('@testing-library/react');
  notice = await import('./NeedsReconnectNotice');
  api = await import('../../lib/api');
});

afterEach(() => testing.cleanup());

const SIGN_IN_TEXT =
  'Sign in again to resume this mailbox and its calendar. New mail stopped arriving here because your sign-in ended.';
const RELINK_TEXT =
  'Connect this mailbox again to resume it and its calendar. New mail stopped arriving here because the link between this mailbox and its provider ended.';

describe('EO-REFRESH-RECONNECT-2 (send-back P1-1): needs-reconnect notice on the Accounts card', () => {
  it('the sign_in notice carries the exact text, a status role and a Sign in again button', () => {
    const { screen } = testing;
    testing.render(
      <notice.NeedsReconnectNotice mode="sign_in" signInAgain={() => undefined} />,
    );
    const status = screen.getByRole('status');
    const noticeParagraph = status.querySelector('p');
    assert.ok(noticeParagraph, 'the notice carries a text paragraph');
    assert.equal(noticeParagraph!.textContent, SIGN_IN_TEXT);
    const button = screen.getByRole('button', { name: 'Sign in again' });
    assert.equal(button.hasAttribute('disabled'), false);
  });

  it('the relink notice says the mailbox must be connected again and offers Connect again', () => {
    const { screen } = testing;
    testing.render(<notice.NeedsReconnectNotice mode="relink" reconnect={() => undefined} />);
    const status = screen.getByRole('status');
    const noticeParagraph = status.querySelector('p');
    assert.ok(noticeParagraph, 'the notice carries a text paragraph');
    assert.equal(noticeParagraph!.textContent, RELINK_TEXT);
    const button = screen.getByRole('button', { name: 'Connect again' });
    assert.equal(button.hasAttribute('disabled'), false);
    assert.throws(() => screen.getByRole('button', { name: 'Sign in again' }));
  });

  // EO-REFRESH-RECONNECT-3: the card disables Connect again while the connect
  // flow is in flight, exactly like its own Connect button, so a second click
  // cannot start a second request.
  it('two clicks with a connect in flight start exactly one request', () => {
    const { fireEvent, render, screen } = testing;
    let requests = 0;
    let resolveFlight: () => void = () => undefined;
    const flight = new Promise<void>((resolve) => {
      resolveFlight = resolve;
    });
    function CardLikeHarness() {
      const [linking, setLinking] = useState(false);
      const connect = () => {
        setLinking(true);
        requests += 1;
        return flight;
      };
      return (
        <notice.NeedsReconnectNotice
          mode="relink"
          reconnect={() => void connect()}
          reconnectDisabled={linking}
        />
      );
    }
    render(<CardLikeHarness />);
    const button = screen.getByRole('button', { name: 'Connect again' });
    fireEvent.click(button);
    fireEvent.click(button);
    assert.equal(requests, 1, 'the second click lands on the disabled button');
    assert.equal(button.hasAttribute('disabled'), true);
    resolveFlight();
  });

  it('the Sign in again button runs the existing sign-out-and-sign-in path once', () => {
    const { fireEvent, screen } = testing;
    let clicks = 0;
    testing.render(
      <notice.NeedsReconnectNotice mode="sign_in" signInAgain={() => (clicks += 1)} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    assert.equal(clicks, 1);
  });

  it('the Connect again button runs the page connect flow once', () => {
    const { fireEvent, screen } = testing;
    let clicks = 0;
    testing.render(<notice.NeedsReconnectNotice mode="relink" reconnect={() => (clicks += 1)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect again' }));
    assert.equal(clicks, 1);
  });

  it('the notices carry no em dash and make no network call', () => {
    const originalFetch = globalThis.fetch;
    const fetchCalls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      fetchCalls.push(String(input));
      throw new Error('Network is forbidden in this test');
    }) as typeof fetch;
    try {
      const { screen } = testing;
      testing.render(<notice.NeedsReconnectNotice mode="sign_in" signInAgain={() => undefined} />);
      testing.render(<notice.NeedsReconnectNotice mode="relink" reconnect={() => undefined} />);
      for (const status of screen.getAllByRole('status')) {
        const text = status.textContent ?? '';
        assert.equal(text.includes('\u2014'), false);
        assert.equal(text.includes('\u2013'), false);
        assert.equal(text.toLowerCase().includes('broker'), false);
      }
      assert.deepEqual(fetchCalls, []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // The card's own decision, on the REAL helper the card calls: the two
  // closed words show their notice; false, null (the server read failed), a
  // missing field and any other value keep the card exactly as today.
  it('resolves the notice mode only from the two closed words', () => {
    const base = { provider: 'gmail' as const, linked: true };
    assert.equal(notice.needsReconnectModeOf({ ...base, needsReconnect: 'sign_in' }), 'sign_in');
    assert.equal(notice.needsReconnectModeOf({ ...base, needsReconnect: 'relink' }), 'relink');
    assert.equal(notice.needsReconnectModeOf({ ...base, needsReconnect: false }), null);
    assert.equal(notice.needsReconnectModeOf({ ...base, needsReconnect: true }), null);
    assert.equal(notice.needsReconnectModeOf({ ...base, needsReconnect: null }), null);
    assert.equal(notice.needsReconnectModeOf(base), null);
  });
});

describe('EO-REFRESH-RECONNECT-2 (send-back P3-4): the real Sign in again path', () => {
  it('clears the stored session and navigates to the existing sign-in address', () => {
    const originalFetch = globalThis.fetch;
    const fetchCalls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      fetchCalls.push(String(input));
      throw new Error('offline by design: logout must swallow this');
    }) as typeof fetch;
    try {
      dom.window.localStorage.setItem('access_token', 'tok');
      dom.window.localStorage.setItem('user', '{"id":"u1"}');
      const navigations: string[] = [];
      notice.signInAgainWithExistingFlow((url) => navigations.push(url));
      assert.equal(dom.window.localStorage.getItem('access_token'), null);
      assert.equal(dom.window.localStorage.getItem('user'), null);
      // The app's existing SSO entry point (lib/api ssoLoginUrl), not a new flow.
      assert.deepEqual(navigations, [api.ssoLoginUrl()]);
      assert.equal(navigations[0], `${api.API_BASE}/auth/keycloak`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
