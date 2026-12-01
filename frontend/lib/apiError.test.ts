import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ApiError, apiGet } from './api';

/**
 * ERR-EO-5: an unhandled 5xx body must not show server internals to the user.
 * A 500 WITHOUT a string `code` collapses to the caller's fallback; a coded
 * 5xx (a deliberate server message) and every 4xx pass through unchanged.
 */
async function failWith(status: number, body: unknown): Promise<ApiError> {
  const originalFetch = globalThis.fetch;
  Object.assign(globalThis, {
    fetch: async () => ({ ok: false, status, json: async () => body }),
  });
  try {
    return await apiGet('/boom').then(
      () => {
        throw new assert.AssertionError({ message: 'apiGet should have thrown' });
      },
      (err: unknown) => err as ApiError,
    );
  } finally {
    Object.assign(globalThis, { fetch: originalFetch });
  }
}

it('500 with an uncoded body shows the fallback, never the server message', async () => {
  const err = await failWith(500, { message: 'stack at /app/x.ts' });
  assert.ok(err instanceof ApiError);
  assert.equal(err.status, 500);
  assert.equal(err.message, 'GET /boom failed: 500');
  assert.equal(err.code, undefined);
});

it('500 WITH a code is a deliberate server message: kept verbatim, code kept', async () => {
  const err = await failWith(500, { message: 'Mail engine unavailable', code: 'engine_unavailable' });
  assert.equal(err.message, 'Mail engine unavailable');
  assert.equal(err.code, 'engine_unavailable');
});

it('4xx bodies pass through unchanged', async () => {
  const err = await failWith(400, { message: 'bad email' });
  assert.equal(err.message, 'bad email');
  assert.equal(err.code, undefined);
});
