import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { providerName } from './cleaner-model';

describe('providerName (EO-FIRST-RUN-BATCH-1 E3)', () => {
  it('shows just the provider name', () => {
    assert.equal(providerName('gmail'), 'Gmail');
    assert.equal(providerName('microsoft'), 'Microsoft 365');
  });

  it('never shows an address: the linked account carries no email of its own', () => {
    for (const provider of ['gmail', 'microsoft'] as const) {
      assert.equal(providerName(provider).includes('@'), false);
    }
  });

  it('never leaks the internal broker hostname', () => {
    for (const provider of ['gmail', 'microsoft'] as const) {
      const label = providerName(provider);
      assert.equal(label.includes('broker'), false);
      assert.equal(label.includes('email-ops.local'), false);
    }
  });
});
