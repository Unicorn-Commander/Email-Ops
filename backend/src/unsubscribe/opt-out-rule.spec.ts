import { EmailMessageCategory, OptOutCategory, SuppressedRecipientReason } from '@prisma/client';
import { isBlocked } from './opt-out-rule';

/**
 * EO-UNSUB-S1: the 3.3 truth table of design EO-UNSUB-CATEGORY-1. 21 tests:
 * the 18 cells of the 3.3 table (6 states x 3 categories) plus 3 legacy
 * UNSUBSCRIBED cells. UNSPECIFIED is checked like PRODUCT, so its three rows
 * mirror PRODUCT's.
 */
describe('isBlocked: the 3.3 truth table (EO-UNSUB-CATEGORY-1)', () => {
  const noRows = { optOuts: [], suppressions: [] };
  const optOut = {
    optOuts: [{ email: 'reader@example.test', category: OptOutCategory.PRODUCT }],
    suppressions: [],
  };
  const legacyUnsubscribed = {
    optOuts: [],
    suppressions: [
      { email: 'reader@example.test', reason: SuppressedRecipientReason.UNSUBSCRIBED },
    ],
  };
  const bounced = {
    optOuts: [],
    suppressions: [{ email: 'reader@example.test', reason: SuppressedRecipientReason.BOUNCED }],
  };
  const complaint = {
    optOuts: [],
    suppressions: [
      { email: 'reader@example.test', reason: SuppressedRecipientReason.COMPLAINT },
    ],
  };
  const manual = {
    optOuts: [],
    suppressions: [{ email: 'reader@example.test', reason: SuppressedRecipientReason.MANUAL }],
  };
  const optOutAndBounced = {
    optOuts: [{ email: 'reader@example.test', category: OptOutCategory.PRODUCT }],
    suppressions: [{ email: 'reader@example.test', reason: SuppressedRecipientReason.BOUNCED }],
  };

  it('no rows: PRODUCT delivers', () => {
    expect(isBlocked(EmailMessageCategory.PRODUCT, noRows)).toBe(false);
  });

  it('no rows: UNSPECIFIED delivers', () => {
    expect(isBlocked(EmailMessageCategory.UNSPECIFIED, noRows)).toBe(false);
  });

  it('no rows: SERVICE delivers', () => {
    expect(isBlocked(EmailMessageCategory.SERVICE, noRows)).toBe(false);
  });

  it('opt-out PRODUCT row: PRODUCT blocked', () => {
    expect(isBlocked(EmailMessageCategory.PRODUCT, optOut)).toBe(true);
  });

  it('opt-out PRODUCT row: UNSPECIFIED blocked (checked as PRODUCT)', () => {
    expect(isBlocked(EmailMessageCategory.UNSPECIFIED, optOut)).toBe(true);
  });

  it('opt-out PRODUCT row: SERVICE delivers', () => {
    expect(isBlocked(EmailMessageCategory.SERVICE, optOut)).toBe(false);
  });

  it('legacy UNSUBSCRIBED suppression row: PRODUCT blocked (counts as a product opt-out)', () => {
    expect(isBlocked(EmailMessageCategory.PRODUCT, legacyUnsubscribed)).toBe(true);
  });

  it('legacy UNSUBSCRIBED suppression row: UNSPECIFIED blocked (checked as PRODUCT)', () => {
    expect(isBlocked(EmailMessageCategory.UNSPECIFIED, legacyUnsubscribed)).toBe(true);
  });

  it('legacy UNSUBSCRIBED suppression row: SERVICE delivers (product opt-out only)', () => {
    expect(isBlocked(EmailMessageCategory.SERVICE, legacyUnsubscribed)).toBe(false);
  });

  it('BOUNCED: PRODUCT blocked', () => {
    expect(isBlocked(EmailMessageCategory.PRODUCT, bounced)).toBe(true);
  });

  it('BOUNCED: UNSPECIFIED blocked', () => {
    expect(isBlocked(EmailMessageCategory.UNSPECIFIED, bounced)).toBe(true);
  });

  it('BOUNCED: SERVICE blocked (hard block)', () => {
    expect(isBlocked(EmailMessageCategory.SERVICE, bounced)).toBe(true);
  });

  it('COMPLAINT: PRODUCT blocked', () => {
    expect(isBlocked(EmailMessageCategory.PRODUCT, complaint)).toBe(true);
  });

  it('COMPLAINT: UNSPECIFIED blocked', () => {
    expect(isBlocked(EmailMessageCategory.UNSPECIFIED, complaint)).toBe(true);
  });

  it('COMPLAINT: SERVICE blocked (hard block)', () => {
    expect(isBlocked(EmailMessageCategory.SERVICE, complaint)).toBe(true);
  });

  it('MANUAL: PRODUCT blocked', () => {
    expect(isBlocked(EmailMessageCategory.PRODUCT, manual)).toBe(true);
  });

  it('MANUAL: UNSPECIFIED blocked', () => {
    expect(isBlocked(EmailMessageCategory.UNSPECIFIED, manual)).toBe(true);
  });

  it('MANUAL: SERVICE blocked (hard block)', () => {
    expect(isBlocked(EmailMessageCategory.SERVICE, manual)).toBe(true);
  });

  it('opt-out AND hard block: PRODUCT blocked (the hard block wins)', () => {
    expect(isBlocked(EmailMessageCategory.PRODUCT, optOutAndBounced)).toBe(true);
  });

  it('opt-out AND hard block: UNSPECIFIED blocked (the hard block wins)', () => {
    expect(isBlocked(EmailMessageCategory.UNSPECIFIED, optOutAndBounced)).toBe(true);
  });

  it('opt-out AND hard block: SERVICE blocked (the hard block wins)', () => {
    expect(isBlocked(EmailMessageCategory.SERVICE, optOutAndBounced)).toBe(true);
  });
});
