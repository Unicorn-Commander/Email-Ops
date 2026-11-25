import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SweepBouncesDto } from './unsubscribe.controller';

/**
 * EO-COST-2a: the hard-bounce sweep window is capped at 90 days. The DTO is
 * module-private, so exercise the ValidationPipe contract directly (the same
 * plainToInstance + validate path the global pipe runs): over the cap must
 * yield a validation error (→ 400), at/under it must pass.
 */
describe('SweepBouncesDto (EO-COST-2a since_days cap)', () => {
  function dto(body: Record<string, unknown>) {
    return plainToInstance(SweepBouncesDto, body);
  }

  it.each([
    [undefined, true],
    [1, true],
    [7, true],
    [90, true],
    [91, false],
    [365, false],
  ])('since_days=%s → valid: %s', async (value, expectedValid) => {
    const errors = await validate(dto({ since_days: value, dry_run: true }));
    if (expectedValid) {
      expect(errors).toHaveLength(0);
    } else {
      expect(errors.some((e) => e.property === 'since_days')).toBe(true);
    }
  });

  it('still rejects a non-positive window (min stays 1)', async () => {
    const errors = await validate(dto({ since_days: 0 }));
    expect(errors.some((e) => e.property === 'since_days')).toBe(true);
  });
});
