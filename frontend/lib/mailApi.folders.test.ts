import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { foldersReadFailed } from './mailApi';

/**
 * EO-SWALLOWED-EMPTY-FIX-1 (F2, hermetic): the folder rail must treat only an
 * explicit unavailable status as a FAILED read. An older backend (no status)
 * and a completed read (ok, even empty) must keep the current calm behaviour —
 * the rail says "could not load" ONLY when the server flags the outage.
 */
describe('EO-SWALLOWED-EMPTY-FIX-1 (F2): foldersReadFailed', () => {
  it('flags engine_unreachable (and other unavailable statuses) as a failed read', () => {
    assert.equal(foldersReadFailed({ status: 'engine_unreachable' }), true);
    assert.equal(foldersReadFailed({ status: 'provider_error' }), true);
  });

  it('a completed read stays calm: ok, absent status, empty folders', () => {
    assert.equal(foldersReadFailed({ status: 'ok' }), false);
    // An older backend sends no status at all: the empty rail stays the truth.
    assert.equal(foldersReadFailed({}), false);
  });
});
