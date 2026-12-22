import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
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

before(async () => {
  testing = await import('@testing-library/react');
  notice = await import('./NeedsReconnectNotice');
});

afterEach(() => testing.cleanup());

const NOTICE_TEXT =
  'Sign in again to resume this mailbox and its calendar. New mail stopped arriving here because your sign-in ended.';

describe('EO-REFRESH-RECONNECT-2: needs-reconnect notice on the Accounts card', () => {
  it('shows the notice with the exact text, a status role and a Sign in again button', () => {
    const { screen } = testing;
    testing.render(<notice.NeedsReconnectNotice signInAgain={() => undefined} />);
    const status = screen.getByRole('status');
    const noticeParagraph = status.querySelector('p');
    assert.ok(noticeParagraph, 'the notice carries a text paragraph');
    assert.equal(noticeParagraph!.textContent, NOTICE_TEXT);
    const button = screen.getByRole('button', { name: 'Sign in again' });
    assert.equal(button.hasAttribute('disabled'), false);
  });

  it('the Sign in again button runs the existing sign-out-and-sign-in path once', () => {
    const { fireEvent, screen } = testing;
    let clicks = 0;
    testing.render(<notice.NeedsReconnectNotice signInAgain={() => (clicks += 1)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in again' }));
    assert.equal(clicks, 1);
  });

  it('the notice carries no em dash and makes no network call', () => {
    const originalFetch = globalThis.fetch;
    const fetchCalls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      fetchCalls.push(String(input));
      throw new Error('Network is forbidden in this test');
    }) as typeof fetch;
    try {
      const { screen } = testing;
      testing.render(<notice.NeedsReconnectNotice signInAgain={() => undefined} />);
      const text = screen.getByRole('status').textContent ?? '';
      assert.equal(text.includes('\u2014'), false);
      assert.equal(text.includes('\u2013'), false);
      assert.equal(text.toLowerCase().includes('broker'), false);
      assert.deepEqual(fetchCalls, []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // The card's own decision, on the REAL helper the card calls: strict true
  // shows the notice; false, null (the server read failed) and a missing
  // field keep the card exactly as today.
  it('renders the notice only when needsReconnect is strictly true', () => {
    assert.equal(notice.showsNeedsReconnectNotice({ provider: 'gmail', linked: true, needsReconnect: true }), true);
    assert.equal(notice.showsNeedsReconnectNotice({ provider: 'gmail', linked: true, needsReconnect: false }), false);
    assert.equal(notice.showsNeedsReconnectNotice({ provider: 'gmail', linked: true, needsReconnect: null }), false);
    assert.equal(notice.showsNeedsReconnectNotice({ provider: 'gmail', linked: true }), false);
  });
});
