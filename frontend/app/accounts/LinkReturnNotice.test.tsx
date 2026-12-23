import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

import * as linkNoticeModule from './LinkReturnNotice';
import { linkNoticeWords, providerFromFixedList, readLinkReturn } from './LinkReturnNotice';

let api: typeof import('../../lib/api');

before(async () => {
  api = await import('../../lib/api');
});

const NOT_LOGGED_IN_GMAIL =
  'Gmail could not be connected, because the sign-in service did not recognise your browser. Nothing was changed. This is a fault on our side, not in your mailbox.';
const NOT_LOGGED_IN_M365 =
  'Microsoft 365 could not be connected, because the sign-in service did not recognise your browser. Nothing was changed. This is a fault on our side, not in your mailbox.';
const NOT_LOGGED_IN_NO_PROVIDER =
  'The mailbox could not be connected, because the sign-in service did not recognise your browser. Nothing was changed. This is a fault on our side, not in your mailbox.';
const GENERIC = 'The mailbox could not be connected. Nothing was changed. Please try again.';

describe('EO-CONNECT-SAYS-1 (send-back P1-1): reading the link return', () => {
  it('link_error is never treated as a success even when linked is present', () => {
    const outcome = readLinkReturn('?linked=gmail&link_error=not_logged_in');
    assert.equal(outcome.hadReturnParams, true);
    assert.equal(outcome.outcome.kind, 'notice');
    assert.notEqual(outcome.outcome.kind, 'success');
  });

  it('not_logged_in names the provider only from the fixed list', () => {
    assert.deepEqual(providerFromFixedList('gmail'), 'gmail');
    assert.deepEqual(providerFromFixedList('microsoft'), 'microsoft');
    assert.equal(providerFromFixedList('<script>'), null);
    assert.equal(providerFromFixedList('https://evil.example.com'), null);
    assert.equal(providerFromFixedList(''), null);
  });

  it('a linked value off the fixed list keeps the notice without a provider', () => {
    const outcome = readLinkReturn('?linked=%3Cscript%3E&link_error=not_logged_in');
    assert.deepEqual(outcome.outcome, {
      kind: 'notice',
      notice: { kind: 'not_logged_in', provider: null },
    });
  });

  it('any other link_error value gets the general sentence, never the raw value', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const outcome = readLinkReturn(`?linked=gmail&link_error=${encodeURIComponent(evil)}`);
    assert.deepEqual(outcome.outcome, { kind: 'notice', notice: { kind: 'other_error' } });
    const words = linkNoticeWords({ kind: 'other_error' });
    assert.equal(words, GENERIC);
    assert.ok(!words.includes('onerror'));
    assert.ok(!words.includes('<img'));
  });

  it('a plain linked return answers success', () => {
    assert.deepEqual(readLinkReturn('?linked=gmail').outcome, { kind: 'success' });
  });

  it('a plain arrival has no outcome at all: no storage, no resume', () => {
    assert.deepEqual(readLinkReturn(''), {
      outcome: { kind: 'none' },
      hadReturnParams: false,
    });
  });
});

describe('EO-CONNECT-SAYS-1 (send-back P1-1): the words, no button', () => {
  it('not_logged_in says the sign-in service did not recognise the browser, naming Gmail', () => {
    assert.equal(linkNoticeWords({ kind: 'not_logged_in', provider: 'gmail' }), NOT_LOGGED_IN_GMAIL);
  });

  it('not_logged_in names Microsoft 365 with the person-facing label', () => {
    assert.equal(
      linkNoticeWords({ kind: 'not_logged_in', provider: 'microsoft' }),
      NOT_LOGGED_IN_M365,
    );
  });

  it('not_logged_in without a known provider still says the sentence', () => {
    assert.equal(
      linkNoticeWords({ kind: 'not_logged_in', provider: null }),
      NOT_LOGGED_IN_NO_PROVIDER,
    );
  });

  it('the module exports no sign-in button, intent or storage helper any more', () => {
    const exported = Object.keys(linkNoticeModule).sort();
    assert.deepEqual(exported, ['linkNoticeWords', 'providerFromFixedList', 'readLinkReturn']);
  });
});

describe('EO-CONNECT-SAYS-1: startProviderLink, the ONE function every button runs', () => {
  const withFetch = async <T,>(
    impl: typeof fetch,
    run: () => Promise<T>,
  ): Promise<T> => {
    const previous = globalThis.fetch;
    globalThis.fetch = impl;
    try {
      return await run();
    } finally {
      globalThis.fetch = previous;
    }
  };

  it('follows the minted URL through the navigate seam', async () => {
    await withFetch(
      (async () =>
        new Response(JSON.stringify({ url: 'https://auth.example.com/link' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
      async () => {
        const seen: string[] = [];
        await api.startProviderLink('gmail', (url) => seen.push(url));
        assert.deepEqual(seen, ['https://auth.example.com/link']);
      },
    );
  });

  it('a 403 refusal throws the server message and navigates nowhere', async () => {
    await withFetch(
      (async () =>
        new Response(
          JSON.stringify({
            code: 'forbidden',
            message: 'Could not start account linking: your SSO session may have expired.',
          }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
      async () => {
        const seen: string[] = [];
        await assert.rejects(
          api.startProviderLink('microsoft', (url) => seen.push(url)),
          (err: unknown) =>
            err instanceof api.ApiError &&
            err.status === 403 &&
            /SSO session may have expired/.test(err.message),
        );
        assert.deepEqual(seen, []);
      },
    );
  });

  it('a network failure throws too, so the caller can show it', async () => {
    await withFetch(
      (async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch,
      async () => {
        await assert.rejects(api.startProviderLink('gmail', () => assert.fail('must not navigate')));
      },
    );
  });
});
