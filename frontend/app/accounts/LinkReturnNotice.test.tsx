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
// React 19 reads navigator at import; Node 20 (CI) has no global navigator.
Object.defineProperty(globalThis, 'navigator', {
  value: dom.window.navigator,
  configurable: true,
  writable: true,
});
Object.defineProperty(globalThis, 'self', {
  value: dom.window,
  configurable: true,
  writable: true,
});

let testing: typeof import('@testing-library/react');
let link: typeof import('./LinkReturnNotice');
let api: typeof import('../../lib/api');

before(async () => {
  testing = await import('@testing-library/react');
  link = await import('./LinkReturnNotice');
  api = await import('../../lib/api');
});

afterEach(() => {
  testing.cleanup();
  dom.window.sessionStorage.clear();
});

function storage() {
  return dom.window.sessionStorage;
}

const NOT_LOGGED_IN_GMAIL =
  'Your sign-in has ended, so Gmail could not be connected. Sign in again, then come back to Accounts: connecting Gmail resumes by itself.';
const GENERIC = 'The mailbox could not be connected. Nothing was changed. Please try again.';

describe('EO-CONNECT-SAYS-1: reading the link return', () => {
  it('link_error is never treated as a success even when linked is present', () => {
    const outcome = link.readLinkReturn('?linked=gmail&link_error=not_logged_in', storage());
    assert.equal(outcome.hadReturnParams, true);
    assert.equal(outcome.outcome.kind, 'notice');
    assert.notEqual(outcome.outcome.kind, 'success');
  });

  it('not_logged_in names the provider from linked when it is on the fixed list', () => {
    for (const provider of ['gmail', 'microsoft'] as const) {
      storage().clear();
      const outcome = link.readLinkReturn(`?linked=${provider}&link_error=not_logged_in`, storage());
      assert.deepEqual(outcome.outcome, {
        kind: 'notice',
        notice: { kind: 'not_logged_in', provider },
      });
    }
  });

  it('not_logged_in with a linked value off the fixed list keeps the notice without a provider', () => {
    const outcome = link.readLinkReturn('?linked=%3Cscript%3E&link_error=not_logged_in', storage());
    assert.deepEqual(outcome.outcome, {
      kind: 'notice',
      notice: { kind: 'not_logged_in', provider: null },
    });
  });

  it('any other link_error value gets the general sentence and never the raw value', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const outcome = link.readLinkReturn(
      `?linked=gmail&link_error=${encodeURIComponent(evil)}`,
      storage(),
    );
    assert.deepEqual(outcome.outcome, { kind: 'notice', notice: { kind: 'other_error' } });
    assert.equal(link.linkNoticeWords({ kind: 'other_error' }), GENERIC);
    const { container } = testing.render(<link.LinkReturnNotice notice={{ kind: 'other_error' }} />);
    assert.ok(!container.innerHTML.includes('onerror'));
    assert.ok(!container.innerHTML.includes('<img'));
  });

  it('EO-CONNECT-LINK-2: other_person and cancelled have their own words, no retry button', () => {
    const OTHER =
      'Your browser is signed in to the sign-in service as somebody else. Nothing was connected. Sign out there or use a private window, then try again.';
    const CANCELLED = 'You stopped before the mailbox was connected. Nothing was changed.';
    const cases = [
      ['other_person', { kind: 'other_person' }, OTHER],
      ['cancelled', { kind: 'cancelled' }, CANCELLED],
    ] as const;
    for (const [value, notice, words] of cases) {
      storage().clear();
      const outcome = link.readLinkReturn(`?link_error=${value}`, storage());
      assert.deepEqual(outcome.outcome, { kind: 'notice', notice });
      assert.equal(link.linkNoticeWords(notice), words);
      const { container } = testing.render(<link.LinkReturnNotice notice={notice} onSignInAgain={() => {}} />);
      assert.ok(container.textContent?.includes(words));
      assert.equal(container.querySelectorAll('button').length, 0);
      testing.cleanup();
    }
  });

  it('EO-CONNECT-LINK-2: failed and every value off the list get the general sentence', () => {
    for (const value of ['failed', 'something_new', 'OTHER_PERSON', 'other_person%20']) {
      const outcome = link.readLinkReturn(`?link_error=${value}`, storage());
      assert.deepEqual(outcome.outcome, { kind: 'notice', notice: { kind: 'other_error' } });
    }
  });

  it('a plain success return clears both intent markers and answers success', () => {
    link.saveConnectIntent('gmail', storage());
    storage().setItem(link.CONNECT_ATTEMPT_KEY, JSON.stringify({ provider: 'gmail', exp: Date.now() + 1000 }));
    const outcome = link.readLinkReturn('?linked=gmail', storage());
    assert.deepEqual(outcome.outcome, { kind: 'success' });
    assert.equal(storage().getItem(link.CONNECT_INTENT_KEY), null);
    assert.equal(storage().getItem(link.CONNECT_ATTEMPT_KEY), null);
  });
});

describe('EO-CONNECT-SAYS-1: the connect intent (fixed list, short life, used once)', () => {
  it('round trip: the intent resumes the SAME provider once and is removed before use', () => {
    link.saveConnectIntent('microsoft', storage());
    const outcome = link.readLinkReturn('', storage());
    assert.deepEqual(outcome.outcome, { kind: 'resume', provider: 'microsoft' });
    assert.equal(storage().getItem(link.CONNECT_INTENT_KEY), null);
    // The attempt marker is in place and a second plain arrival resumes nothing.
    assert.notEqual(storage().getItem(link.CONNECT_ATTEMPT_KEY), null);
    assert.deepEqual(link.readLinkReturn('', storage()).outcome, { kind: 'none' });
  });

  it('an intent older than ten minutes resumes nothing and is cleaned up', () => {
    const now = 1_700_000_000_000;
    link.saveConnectIntent('gmail', storage(), now);
    const outcome = link.readLinkReturn('', storage(), now + link.CONNECT_INTENT_TTL_MS + 1);
    assert.deepEqual(outcome.outcome, { kind: 'none' });
    assert.equal(storage().getItem(link.CONNECT_INTENT_KEY), null);
  });

  it('an intent carrying anything but a fixed-list provider name resumes nothing', () => {
    storage().setItem(
      link.CONNECT_INTENT_KEY,
      JSON.stringify({ provider: 'https://evil.example.com', exp: Date.now() + 60_000 }),
    );
    assert.deepEqual(link.readLinkReturn('', storage()).outcome, { kind: 'none' });
    assert.equal(storage().getItem(link.CONNECT_INTENT_KEY), null);
  });

  it('the second not_logged_in return says so and stops: no retry button', () => {
    link.saveConnectIntent('gmail', storage());
    link.readLinkReturn('', storage()); // consumed: the attempt marker is now set
    const outcome = link.readLinkReturn('?linked=gmail&link_error=not_logged_in', storage());
    assert.deepEqual(outcome.outcome, {
      kind: 'notice',
      notice: { kind: 'not_logged_in_again', provider: 'gmail' },
    });
    const { container } = testing.render(
      <link.LinkReturnNotice
        notice={{ kind: 'not_logged_in_again', provider: 'gmail' }}
        onSignInAgain={() => assert.fail('the stopped notice must not offer the retry button')}
      />,
    );
    assert.equal(container.querySelector('button'), null);
    // The marker was taken with the read: a third round cannot be flagged twice.
    assert.equal(storage().getItem(link.CONNECT_ATTEMPT_KEY), null);
  });

  it('an expired attempt marker counts as a fresh first round (button stays)', () => {
    const now = 1_700_000_000_000;
    storage().setItem(link.CONNECT_ATTEMPT_KEY, JSON.stringify({ provider: 'gmail', exp: now - 1 }));
    const outcome = link.readLinkReturn('?linked=gmail&link_error=not_logged_in', storage(), now);
    assert.deepEqual(outcome.outcome, {
      kind: 'notice',
      notice: { kind: 'not_logged_in', provider: 'gmail' },
    });
  });

  it('saveConnectIntent stores only the provider name, drops the old attempt marker', () => {
    storage().setItem(link.CONNECT_ATTEMPT_KEY, JSON.stringify({ provider: 'gmail', exp: Date.now() + 1000 }));
    link.saveConnectIntent('gmail', storage());
    assert.equal(storage().getItem(link.CONNECT_ATTEMPT_KEY), null);
    const raw = storage().getItem(link.CONNECT_INTENT_KEY) ?? '';
    const parsed = JSON.parse(raw) as { provider?: unknown; exp?: unknown };
    assert.equal(parsed.provider, 'gmail');
    assert.ok(typeof parsed.exp === 'number' && parsed.exp > Date.now());
    assert.ok(!raw.includes('http'));
  });
});

describe('EO-CONNECT-SAYS-1: the announced notice', () => {
  it('not_logged_in is a status region with ONE sign-in button naming the provider', () => {
    let clicked = 0;
    const { container } = testing.render(
      <link.LinkReturnNotice
        notice={{ kind: 'not_logged_in', provider: 'gmail' }}
        onSignInAgain={() => {
          clicked += 1;
        }}
      />,
    );
    const status = container.querySelector('[role="status"]');
    assert.ok(status);
    assert.ok(status.textContent?.includes(NOT_LOGGED_IN_GMAIL));
    const buttons = Array.from(status.querySelectorAll('button'));
    assert.equal(buttons.length, 1);
    testing.fireEvent.click(buttons[0]);
    assert.equal(clicked, 1);
    assert.equal(buttons[0].textContent, 'Sign in again, then connect Gmail');
  });

  it('not_logged_in without a known provider says the words and shows no button', () => {
    const { container, getByRole } = testing.render(
      <link.LinkReturnNotice
        notice={{ kind: 'not_logged_in', provider: null }}
        onSignInAgain={() => assert.fail('no provider, no button')}
      />,
    );
    assert.ok(getByRole('status').textContent?.includes('Your sign-in has ended'));
    assert.equal(container.querySelector('button'), null);
  });

  it('the Microsoft 365 label is the person-facing one', () => {
    const { getByRole } = testing.render(
      <link.LinkReturnNotice
        notice={{ kind: 'not_logged_in', provider: 'microsoft' }}
        onSignInAgain={() => undefined}
      />,
    );
    assert.equal(getByRole('button').textContent, 'Sign in again, then connect Microsoft 365');
  });
});

describe('EO-CONNECT-SAYS-1: startProviderLink, the ONE function every button runs', () => {
  afterEach(() => {
    delete (globalThis as { fetch?: unknown }).fetch;
  });

  it('follows the minted URL through the navigate seam', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ url: 'https://auth.example.com/link' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const seen: string[] = [];
    await api.startProviderLink('gmail', (url) => seen.push(url));
    assert.deepEqual(seen, ['https://auth.example.com/link']);
  });

  it('a 403 refusal throws the server message and navigates nowhere', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          code: 'forbidden',
          message: 'Could not start account linking: your SSO session may have expired.',
        }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    const seen: string[] = [];
    await assert.rejects(
      api.startProviderLink('microsoft', (url) => seen.push(url)),
      (err: unknown) =>
        err instanceof api.ApiError &&
        err.status === 403 &&
        /SSO session may have expired/.test(err.message),
    );
    assert.deepEqual(seen, []);
  });

  it('a network failure throws too, so the caller can show it', async () => {
    globalThis.fetch = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    await assert.rejects(api.startProviderLink('gmail', () => assert.fail('must not navigate')));
  });
});
