import { tenancyEnabled } from './feature-flags';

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
