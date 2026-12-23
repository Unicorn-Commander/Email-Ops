import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

import * as linkNoticeModule from './LinkReturnNotice';
import { linkNoticeWords, providerFromFixedList, readLinkReturn } from './LinkReturnNotice';

let api: typeof import('../../lib/api');

before(async () => {
  api = await import('../../lib/api');
});

const NOT_LOGGED_IN =
  'You are not signed in here any more. Nothing was connected. Sign in, then press Connect again.';
const GENERIC = 'The mailbox could not be connected. Nothing was changed. Please try again.';

describe('EO-CONNECT-SAYS-1 (send-back P1-1): reading the link return', () => {
  it('link_error is never treated as a success even when linked is present', () => {
    const outcome = readLinkReturn('?linked=gmail&link_error=cancelled');
    assert.equal(outcome.hadReturnParams, true);
    assert.equal(outcome.outcome.kind, 'notice');
    assert.notEqual(outcome.outcome.kind, 'success');
  });

  it('the provider name is trusted only from the fixed list', () => {
    assert.deepEqual(providerFromFixedList('gmail'), 'gmail');
    assert.deepEqual(providerFromFixedList('microsoft'), 'microsoft');
    assert.equal(providerFromFixedList('<script>'), null);
    assert.equal(providerFromFixedList('https://evil.example.com'), null);
    assert.equal(providerFromFixedList(''), null);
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
  it('not_logged_in says our own session is missing', () => {
    assert.equal(linkNoticeWords({ kind: 'not_logged_in' }), NOT_LOGGED_IN);
  });

  it('each value of the closed list has its own words; an empty one is an error', () => {
    const kinds = ['other_person', 'cancelled', 'unconfirmed', 'expired'] as const;
    const seen = new Set<string>();
    for (const kind of kinds) {
      const r = readLinkReturn(`?link_error=${kind}`);
      assert.deepEqual(r.outcome, { kind: 'notice', notice: { kind } });
      seen.add(linkNoticeWords({ kind }));
    }
    assert.equal(seen.size, 4);
    assert.deepEqual(readLinkReturn('?link_error=').outcome, {
      kind: 'notice',
      notice: { kind: 'other_error' },
    });
    assert.deepEqual(readLinkReturn('?linked=gmail&link_error=').outcome.kind, 'notice');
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
            code: 'link_unavailable',
            message: 'This account cannot be connected from here right now. Please contact support.',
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
            /Please contact support/.test(err.message),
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
        await assert.rejects(
          api.startProviderLink('gmail', () => assert.fail('must not navigate')),
          (err: unknown) =>
            err instanceof Error &&
            err.message === 'Connecting could not start. Nothing was changed. Try again in a moment.',
        );
      },
    );
  });

  it('a 502 page without a body becomes the plain sentence, not the technical fallback', async () => {
    await withFetch(
      (async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })) as typeof fetch,
      async () => {
        await assert.rejects(
          api.startProviderLink('gmail', () => assert.fail('must not navigate')),
          (err: unknown) =>
            err instanceof Error &&
            err.message === 'Connecting could not start. Nothing was changed. Try again in a moment.',
        );
      },
    );
  });
});
