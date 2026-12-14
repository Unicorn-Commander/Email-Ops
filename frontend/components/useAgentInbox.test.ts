/**
 * EO-STATUS-GUARD-1C (P3-b): the bulk-reject loop must survive a 409.
 *
 * Since #216 a reject that lost the race to an approve (or a double-submit
 * hitting an already-REJECTED item) answers 409 "This approval is no longer
 * pending." The old loop aborted there, leaving the REST of the selection
 * unrejected with a red error. The policy under test: a 409 counts as
 * "already handled" and the loop CONTINUES; any other error still stops the
 * batch; a 401 ends it as a lapsed session; and the caller gets ONE summary
 * line when some items had already been decided elsewhere.
 *
 * node:test, hermetic: the loop is exercised through the hook's extracted
 * driver with a fake per-item reject. Fictional ids only, no network.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError } from '../lib/api';
import { bulkRejectIds, formatBulkRejectSummary } from './useAgentInbox';

describe('bulkRejectIds (EO-STATUS-GUARD-1C P3-b)', () => {
  it('a 409 in the middle is counted as already handled and the others still reject', async () => {
    const attempted: string[] = [];
    const result = await bulkRejectIds(['a', 'b', 'c', 'd'], async (id) => {
      attempted.push(id);
      if (id === 'b') throw new ApiError(409, 'This approval is no longer pending.');
    });
    assert.deepEqual(attempted, ['a', 'b', 'c', 'd']);
    assert.equal(result.rejected, 3);
    assert.equal(result.alreadyHandled, 1);
    assert.equal(result.error, undefined);
    assert.notEqual(result.sessionExpired, true);
  });

  it('a non-409 error still stops the batch with the error surfaced', async () => {
    const attempted: string[] = [];
    const result = await bulkRejectIds(['a', 'b', 'c'], async (id) => {
      attempted.push(id);
      if (id === 'b') throw new ApiError(500, 'Mail server grumpy.');
    });
    assert.deepEqual(attempted, ['a', 'b']);
    assert.equal(result.rejected, 1);
    assert.equal(result.alreadyHandled, 0);
    assert.ok(result.error instanceof ApiError);
    assert.equal((result.error as ApiError).message, 'Mail server grumpy.');
  });

  it('a 401 ends the batch as a lapsed session (no further attempts)', async () => {
    const attempted: string[] = [];
    const result = await bulkRejectIds(['a', 'b', 'c'], async (id) => {
      attempted.push(id);
      if (id === 'a') throw new ApiError(401, 'Session expired.');
    }, { isSessionExpired: (err) => err instanceof ApiError && err.status === 401 });
    assert.deepEqual(attempted, ['a']);
    assert.equal(result.sessionExpired, true);
    assert.equal(result.rejected, 0);
  });

  it('the summary line mentions both counts only when something was already handled', () => {
    assert.equal(formatBulkRejectSummary(3, 1), '3 items rejected, 1 already handled by another review.');
    assert.equal(formatBulkRejectSummary(1, 1), '1 item rejected, 1 already handled by another review.');
    // All-clean bulk rejects keep the page's plain "N items rejected." default.
    assert.equal(formatBulkRejectSummary(4, 0), null);
  });
});
