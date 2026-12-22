import {
  adoptEngineAccountEnabled,
  removalDeactivatesMailboxes,
  tenancyEnabled,
} from './feature-flags';

/**
 * EO-CONFIG-3: the shared flag parser must trim. Before this fix truthy('true ')
 * was false while PrismaService's own read of EMAIL_OPS_TENANCY_ENABLED trimmed
 * (the two parsers disagreed on the tenancy switch). We test the parser through
 * tenancyEnabled (default ON when unset) with an injected getter, so no real
 * process.env is touched: trimmed + case-insensitive true/1/yes/on read true,
 * trimmed + case-insensitive false/0/no/off read false, and empty keeps the
 * documented default (ON).
 */
describe('the shared feature-flag boolean parser (via tenancyEnabled)', () => {
  const get =
    (value: string | undefined) =>
    (key: string): string | undefined =>
      key === 'EMAIL_OPS_TENANCY_ENABLED' ? value : undefined;

  it('reads a padded + cased true as true: "true " and " TRUE" -> true', () => {
    expect(tenancyEnabled(get('true '))).toBe(true);
    expect(tenancyEnabled(get(' TRUE'))).toBe(true);
    expect(tenancyEnabled(get('true'))).toBe(true);
    expect(tenancyEnabled(get('1'))).toBe(true);
    expect(tenancyEnabled(get('yes'))).toBe(true);
    expect(tenancyEnabled(get('on'))).toBe(true);
  });

  it('reads an empty value as the fallback (the documented default stays ON)', () => {
    expect(tenancyEnabled(get(''))).toBe(true);
    expect(tenancyEnabled(get(undefined))).toBe(true);
    expect(tenancyEnabled(get('   '))).toBe(true);
  });

  it('reads a padded + cased false as false: "false " -> false', () => {
    expect(tenancyEnabled(get('false '))).toBe(false);
    expect(tenancyEnabled(get('FALSE'))).toBe(false);
    expect(tenancyEnabled(get('0'))).toBe(false);
    expect(tenancyEnabled(get('no'))).toBe(false);
    expect(tenancyEnabled(get('off'))).toBe(false);
  });
});

/**
 * EO-REMOVAL-DEACTIVATE-1: the mailbox-deactivate flag is default-OFF (a
 * removal leaves mailboxes active until the seat's pre-line turns it on) and
 * parses with the same shared truthy idiom.
 */
describe('EO_REMOVAL_DEACTIVATES_MAILBOXES (default OFF)', () => {
  const get =
    (value: string | undefined) =>
    (key: string): string | undefined =>
      key === 'EO_REMOVAL_DEACTIVATES_MAILBOXES' ? value : undefined;

  it('unset, empty or junk keeps the OFF default: a removal deactivates nothing', () => {
    expect(removalDeactivatesMailboxes(get(undefined))).toBe(false);
    expect(removalDeactivatesMailboxes(get(''))).toBe(false);
    expect(removalDeactivatesMailboxes(get('  '))).toBe(false);
    expect(removalDeactivatesMailboxes(get('maybe'))).toBe(false);
  });

  it('any falsy word, trimmed and any case, stays OFF', () => {
    for (const word of ['false', 'FALSE ', '0', 'no', 'off', 'Off']) {
      expect(removalDeactivatesMailboxes(get(word))).toBe(false);
    }
  });

  it('any truthy word, trimmed and any case, turns the deactivate ON', () => {
    for (const word of ['true', 'TRUE', 'true ', '1', 'yes', 'on', ' ON']) {
      expect(removalDeactivatesMailboxes(get(word))).toBe(true);
    }
  });
});

/**
 * EO-ADOPT-ENGINE-ACCOUNT-1 (L2): the adoption flag is default-OFF (the door
 * is dormant; a fresh create still refuses an engine-held login with the
 * AUD-EO-2 409) and parses with the same shared truthy idiom.
 */
describe('ADOPT_ENGINE_ACCOUNT_ENABLED (default OFF)', () => {
  const get =
    (value: string | undefined) =>
    (key: string): string | undefined =>
      key === 'ADOPT_ENGINE_ACCOUNT_ENABLED' ? value : undefined;

  it('unset, empty or junk keeps the OFF default: the adoption door is dormant', () => {
    expect(adoptEngineAccountEnabled(get(undefined))).toBe(false);
    expect(adoptEngineAccountEnabled(get(''))).toBe(false);
    expect(adoptEngineAccountEnabled(get('  '))).toBe(false);
    expect(adoptEngineAccountEnabled(get('maybe'))).toBe(false);
  });

  it('any falsy word, trimmed and any case, stays OFF', () => {
    for (const word of ['false', 'FALSE ', '0', 'no', 'off', 'Off']) {
      expect(adoptEngineAccountEnabled(get(word))).toBe(false);
    }
  });

  it('any truthy word, trimmed and any case, turns the adoption door ON', () => {
    for (const word of ['true', 'TRUE', 'true ', '1', 'yes', 'on', ' ON']) {
      expect(adoptEngineAccountEnabled(get(word))).toBe(true);
    }
  });
});
