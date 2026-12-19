import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { linkedAccountLabel } from './cleaner-model';

describe('linkedAccountLabel (EO-FIRST-RUN-BATCH-1 E3)', () => {
  it('shows the provider name plus the real account email when known', () => {
    assert.equal(linkedAccountLabel('gmail', 'dana@example.com'), 'Gmail - dana@example.com');
    assert.equal(
      linkedAccountLabel('microsoft', ' dana@example.com '),
      'Microsoft 365 - dana@example.com',
    );
  });

  it('shows just the provider name when the email is unknown', () => {
    assert.equal(linkedAccountLabel('gmail', null), 'Gmail');
    assert.equal(linkedAccountLabel('microsoft', undefined), 'Microsoft 365');
    assert.equal(linkedAccountLabel('gmail', '   '), 'Gmail');
  });

  it('never leaks the internal broker hostname', () => {
    for (const email of ['dana@example.com', null, undefined, '']) {
      for (const provider of ['gmail', 'microsoft'] as const) {
        assert.equal(linkedAccountLabel(provider, email).includes('broker.email-ops.local'), false);
      }
    }
  });
});
