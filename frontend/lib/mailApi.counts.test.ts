import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mailboxCountsFailed, unreadBadgeOf, type MailboxCounts } from './mailApi';

/**
 * EO-SWALLOWED-EMPTY-FIX-1 (F1, hermetic): GET .../mail/counts marks a failed
 * per-mailbox read with error:true and zeroed counters. The badges must treat
 * such a row as UNKNOWN ("!", could not load) and never as a real 0 unread.
 * A completed read (no error flag) keeps rendering its count unchanged.
 */
function counts(overrides: Partial<MailboxCounts>): MailboxCounts {
  return {
    mailbox_id: 'mb-1',
    address: 'desk@example.test',
    inbox_unread: 0,
    inbox_total: 0,
    ...overrides,
  };
}

describe('EO-SWALLOWED-EMPTY-FIX-1 (F1): counts error flag is honored', () => {
  it('a failed read (error:true) is failed; its badge is null (unknown), not 0', () => {
    const c = counts({ inbox_unread: 0, inbox_total: 0, error: true });
    assert.equal(mailboxCountsFailed(c), true);
    assert.equal(unreadBadgeOf(c), null);
  });

  it('a string error flag counts as failed too (older/alt shapes)', () => {
    assert.equal(mailboxCountsFailed(counts({ error: 'imap timeout' })), true);
  });

  it('a completed read is not failed; the badge is the real unread count', () => {
    assert.equal(mailboxCountsFailed(counts({ inbox_unread: 4 })), false);
    assert.equal(unreadBadgeOf(counts({ inbox_unread: 4 })), 4);
    assert.equal(unreadBadgeOf(counts({ inbox_unread: 0 })), 0);
    assert.equal(unreadBadgeOf(counts({ inbox_unread: 0, error: null })), 0);
  });
});
