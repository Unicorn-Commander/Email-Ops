import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { scheduleTimeError, userTimeZone } from './scheduleTime';

describe('schedule time validation', () => {
  const now = new Date('2026-11-14T12:00:00.000Z');

  it('rejects past and invalid values but accepts a future instant', () => {
    assert.equal(scheduleTimeError(new Date('2026-11-14T11:59:59.000Z'), now), 'Pick a time in the future.');
    assert.equal(scheduleTimeError(new Date('not-a-date'), now), 'Pick a time in the future.');
    assert.equal(scheduleTimeError(new Date('2026-11-14T12:00:01.000Z'), now), null);
  });

  it('exposes the browser timezone used by datetime-local', () => {
    assert.equal(userTimeZone(), Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time');
  });
});
