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
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
Object.defineProperty(globalThis, 'navigator', {
  value: dom.window.navigator,
  configurable: true,
  writable: true,
});
Object.defineProperty(globalThis, 'self', { value: dom.window, configurable: true, writable: true });

// EO-CONNECT-SAYS-1 (send-back P2-2): this path reads NO storage any more, so
// a blocked sessionStorage must not stop the page from opening. The getter
// throws for the whole file: every render below must survive it.
Object.defineProperty(dom.window, 'sessionStorage', {
  configurable: true,
  get() {
    throw new Error('sessionStorage is blocked in this fixture');
  },
});

let testing: typeof import('@testing-library/react');

before(async () => {
  testing = await import('@testing-library/react');
});

afterEach(() => {
  testing.cleanup();
  dom.window.localStorage.clear();
  dom.window.history.replaceState({}, '', '/accounts');
  delete (globalThis as { fetch?: unknown }).fetch;
});

const LINK_FAULT_MESSAGE = 'This account cannot be connected from here right now. Please contact support.';
const NOT_LOGGED_IN =
  'You are not signed in here any more. Nothing was connected. Sign in, then press Connect again.';
const COULD_NOT_START =
  'Connecting could not start. Nothing was changed. Try again in a moment.';
const WORDS: Record<string, string> = {
  other_person:
    'Your browser is signed in to the sign-in service as somebody else. Nothing was connected. Sign out there or use a private window, then try again.',
  cancelled: 'You stopped before the mailbox was connected. Nothing was changed.',
  unconfirmed:
    'We could not confirm the connection. Look at the list below: if the mailbox is not shown as connected, press Connect again.',
  expired: 'This attempt to connect is too old. Look at the list below, or press Connect again.',
};
const GENERIC = 'The mailbox could not be connected. Nothing was changed. Please try again.';

let accountsCalls = 0;
const refusedLinkUrls = new Set<string>();
// When set, the link-url answer waits until releaseLinkUrl() is called, so a
// test can observe the in-flight state (all Connect buttons disabled).
let holdLinkUrl = false;
// How the link-url call breaks when it is not a plain 403: the browser's own
// network error, or a 502 page of the proxy with no JSON body.
let linkUrlBreak: 'network' | 'bad-gateway' | 'json-500' | 'json-401' | 'json-429' | null = null;
let gmailNeedsRelink = false;
let releaseLinkUrl: () => void = () => undefined;

function fixture(returnQuery = '') {
  accountsCalls = 0;
  refusedLinkUrls.clear();
  holdLinkUrl = false;
  linkUrlBreak = null;
  gmailNeedsRelink = false;
  releaseLinkUrl = () => undefined;
  const gate = new Promise<void>((resolve) => {
    releaseLinkUrl = resolve;
  });
  dom.window.localStorage.setItem('user', JSON.stringify({ id: 'u-1', email: 'dana@example.com' }));
  dom.window.history.replaceState({}, '', `/accounts${returnQuery}`);
  const response = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/auth/me')) return response({ id: 'u-1', email: 'dana@example.com' });
    const linkMatch = url.match(/\/connected-accounts\/(gmail|microsoft)\/link-url/);
    if (linkMatch) {
      if (holdLinkUrl) await gate;
      if (linkUrlBreak === 'network') throw new TypeError('fetch failed: ECONNRESET 10.0.0.1:443');
      if (linkUrlBreak === 'bad-gateway') {
        return new Response('<html><body>502 Bad Gateway nginx/1.25</body></html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (linkUrlBreak === 'json-500')
        return response({ statusCode: 500, message: 'Internal server error' }, 500);
      if (linkUrlBreak === 'json-401')
        return response({ statusCode: 401, message: 'Unauthorized' }, 401);
      if (linkUrlBreak === 'json-429')
        return response({ statusCode: 429, message: 'ThrottlerException: Too Many Requests' }, 429);
      if (refusedLinkUrls.has(linkMatch[1])) {
        return response({ code: 'link_unavailable', message: LINK_FAULT_MESSAGE }, 403);
      }
      return response({ url: `https://auth.example.com/link/${linkMatch[1]}` });
    }
    if (url.endsWith('/connected-accounts')) {
      accountsCalls += 1;
      return response({
        accounts: [
          gmailNeedsRelink
            ? { provider: 'gmail', linked: true, needsReconnect: 'relink' }
            : { provider: 'gmail', linked: false },
          { provider: 'microsoft', linked: false },
        ],
      });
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
  const result = testing.render(
    <AppRouterContext.Provider value={router as never}>
      <ConnectedAccountsProvider>
        <Page />
      </ConnectedAccountsProvider>
    </AppRouterContext.Provider>,
  );
  await testing.waitFor(() => assert.ok(result.container.textContent?.includes('Microsoft mailbox')));
  return result;
}

/** The single announced region directly under the page header (send-back
 *  P2-3 / P3-3): the words of a return and a refused HEADER call, never two. */
function topStatusRegion(container: HTMLElement): Element | null {
  return container.querySelector('header + [role="status"]');
}

/** The account card that owns the given mailbox heading: the first ancestor
 *  of the heading that also contains the card's buttons. */
function cardOf(container: HTMLElement, heading: string): HTMLElement {
  const title = Array.from(container.querySelectorAll('h2')).find((h) =>
    h.textContent?.includes(heading),
  );
  assert.ok(title, `no card heading "${heading}"`);
  let node: HTMLElement | null = title.parentElement;
  while (node && !node.querySelector('button')) node = node.parentElement;
  assert.ok(node, `no card body around "${heading}"`);
  return node;
}

function buttonIn(root: ParentNode, label: string): HTMLButtonElement {
  const button = Array.from(root.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(label),
  );
  assert.ok(button, `no button containing "${label}"`);
  return button as HTMLButtonElement;
}

describe('EO-CONNECT-SAYS-1 (send-back P2-4): AccountsPage shows the truth', () => {
  it('a return with link_error shows the sentence, no success, and cleans the address', async () => {
    fixture('?linked=gmail&link_error=not_logged_in');
    const { container } = await renderPage();
    const region = await testing.waitFor(() => {
      const el = topStatusRegion(container);
      assert.ok(el?.textContent?.includes(NOT_LOGGED_IN), 'the not_logged_in words must show');
      return el as Element;
    });
    // An error is never a success: the announced region carries no button
    // (send-back P1-1) and the Gmail card still says Not connected.
    assert.equal(region.querySelector('button'), null);
    assert.ok(cardOf(container, 'Gmail mailbox').textContent?.includes('Not connected'));
    assert.equal(dom.window.location.search, '');
    assert.equal(dom.window.location.pathname, '/accounts');
    // The accounts were refreshed exactly like a plain return does.
    assert.ok(accountsCalls >= 2);
  });

  it('an unknown link_error carrying markup gets the general sentence, never the raw value', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    fixture(`?linked=${encodeURIComponent('<script>')}&link_error=${encodeURIComponent(evil)}`);
    const { container } = await renderPage();
    await testing.waitFor(() =>
      assert.ok(topStatusRegion(container)?.textContent?.includes(GENERIC)),
    );
    assert.ok(!container.innerHTML.includes('onerror'));
    assert.equal(container.querySelector('img'), null);
    assert.equal(container.querySelector('script'), null);
  });

  it('a plain linked return refreshes, shows no error, and cleans the address', async () => {
    fixture('?linked=gmail');
    const { container } = await renderPage();
    await testing.waitFor(() => assert.ok(accountsCalls >= 2));
    assert.equal(topStatusRegion(container), null);
    assert.ok(!container.textContent?.includes('could not be connected'));
    assert.equal(dom.window.location.search, '');
  });

  it('a 403 of the HEADER connect button shows under the header, not in a card', async () => {
    fixture();
    refusedLinkUrls.add('gmail');
    const { container } = await renderPage();
    const header = container.querySelector('header');
    assert.ok(header);
    testing.fireEvent.click(buttonIn(header, 'Connect Gmail'));
    await testing.waitFor(() =>
      assert.ok(topStatusRegion(container)?.textContent?.includes(LINK_FAULT_MESSAGE)),
    );
    // The region is the single one under the header and holds no button; the
    // Gmail card itself stays clean.
    assert.equal(topStatusRegion(container)?.querySelector('button'), null);
    assert.ok(!container.textContent?.includes('could not be connected'));
  });

  it('a 403 of a CARD connect button shows inside that card, not at the top', async () => {
    fixture();
    refusedLinkUrls.add('microsoft');
    holdLinkUrl = true;
    const { container } = await renderPage();
    const header = container.querySelector('header');
    assert.ok(header);
    testing.fireEvent.click(buttonIn(cardOf(container, 'Microsoft mailbox'), 'Connect M365'));
    // The shared call is in flight: every Connect button is disabled, the
    // header one included (one function for all five buttons).
    await testing.waitFor(() =>
      assert.ok((buttonIn(header, 'Connect') as HTMLButtonElement).disabled),
    );
    releaseLinkUrl();
    const card = cardOf(container, 'Microsoft mailbox');
    await testing.waitFor(() =>
      assert.ok(card.textContent?.includes(LINK_FAULT_MESSAGE)),
    );
    assert.equal(topStatusRegion(container), null);
    assert.ok(!cardOf(container, 'Gmail mailbox').textContent?.includes(LINK_FAULT_MESSAGE));
  });

  for (const kind of Object.keys(WORDS)) it(`link_error=${kind} shows its own words and no success`, async () => {
    fixture(`?linked=gmail&link_error=${kind}`);
    const { container } = await renderPage();
    await testing.waitFor(() =>
      assert.equal(topStatusRegion(container)?.textContent, WORDS[kind]),
    );
    assert.ok(cardOf(container, 'Gmail mailbox').textContent?.includes('Not connected'));
  });

  it('an empty link_error is an error, not a success', async () => {
    fixture('?link_error=');
    const { container } = await renderPage();
    await testing.waitFor(() =>
      assert.equal(topStatusRegion(container)?.textContent, GENERIC),
    );
  });

  for (const [name, how] of [
    ['a network failure', 'network'],
    ['a 502 page without a body', 'bad-gateway'],
    ['a JSON 500 in the stock shape', 'json-500'],
    ['a JSON 401 in the stock shape', 'json-401'],
    ['a JSON 429 in the stock shape', 'json-429'],
  ] as const) it(`${name} becomes the plain sentence, no raw technical text`, async () => {
    fixture();
    linkUrlBreak = how;
    const { container } = await renderPage();
    const header = container.querySelector('header');
    assert.ok(header);
    testing.fireEvent.click(buttonIn(header, 'Connect Gmail'));
    await testing.waitFor(() =>
      assert.equal(topStatusRegion(container)?.textContent, COULD_NOT_START),
    );
    for (const raw of ['ECONNRESET', 'fetch failed', '502', 'nginx', 'GET /', '<html', 'Internal server error', 'Unauthorized', 'Throttler', 'Too Many']) {
      assert.ok(!container.textContent?.includes(raw), `raw text "${raw}" reached the page`);
    }
  });

  it('while one connect call runs EVERY connect button is disabled, Opening only on the pressed one', async () => {
    fixture();
    gmailNeedsRelink = true;
    holdLinkUrl = true;
    const { container } = await renderPage();
    const header = container.querySelector('header') as HTMLElement;
    const gmail = cardOf(container, 'Gmail mailbox');
    const microsoft = cardOf(container, 'Microsoft mailbox');
    // the reconnect notice of the Gmail card is on the page with its own button
    const again = buttonIn(gmail, 'Connect again');
    assert.equal(again.disabled, false);
    testing.fireEvent.click(buttonIn(microsoft, 'Connect M365'));
    await testing.waitFor(() => assert.ok(buttonIn(microsoft, 'Opening').disabled));
    assert.equal(again.disabled, true, 'the reconnect notice button of the other card');
    assert.equal(buttonIn(gmail, 'Reconnect Gmail').disabled, true);
    assert.equal(buttonIn(header, 'Connect').disabled, true);
    // Opening... only on the pressed one
    assert.ok(!gmail.textContent?.includes('Opening'));
    assert.ok(!header.textContent?.includes('Opening'));
    releaseLinkUrl();
  });

  it('a page restored from the back/forward cache is not left on Opening', async () => {
    fixture();
    holdLinkUrl = true;
    const { container } = await renderPage();
    const microsoft = cardOf(container, 'Microsoft mailbox');
    testing.fireEvent.click(buttonIn(microsoft, 'Connect M365'));
    await testing.waitFor(() => assert.ok(buttonIn(microsoft, 'Opening').disabled));
    const event = new dom.window.Event('pageshow') as Event & { persisted: boolean };
    Object.defineProperty(event, 'persisted', { value: true });
    testing.act(() => {
      dom.window.dispatchEvent(event);
    });
    await testing.waitFor(() => assert.equal(buttonIn(microsoft, 'Connect M365').disabled, false));
    releaseLinkUrl();
  });

  it('the page opens when window.sessionStorage throws (send-back P2-2)', async () => {
    // The file-level fixture already makes any sessionStorage read throw.
    fixture();
    assert.throws(() => dom.window.sessionStorage.getItem('anything'));
    const { container } = await renderPage();
    assert.ok(container.textContent?.includes('Connected Accounts'));
    assert.ok(container.textContent?.includes('Gmail mailbox'));
  });
});
