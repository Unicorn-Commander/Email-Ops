import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import type { EmailHealthReport } from '../lib/api';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com',
});
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
// React 19 reads navigator at import; Node 20 (CI) has no global navigator, so
// expose jsdom's to keep the suite green off Node 22+ where it exists natively.
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

let testing: typeof import('@testing-library/react');
let QueueRow: typeof import('./EmailHealthPanel').QueueRow;
before(async () => {
  testing = await import('@testing-library/react');
  QueueRow = (await import('./EmailHealthPanel')).QueueRow;
});

afterEach(() => testing.cleanup());

function queue(overrides: Partial<EmailHealthReport['queue']>): EmailHealthReport['queue'] {
  return {
    pending_approvals: 0,
    oldest_pending_age_hours: null,
    failed_sends_7d: 0,
    unknown_outcome_7d: 0,
    oldest_unknown_outcome_age_hours: null,
    ...overrides,
  };
}

/** The value node next to the "Unknown outcome · 7d" label. */
function unknownOutcomeValue(getByText: (text: string) => HTMLElement): HTMLElement {
  const label = getByText('Unknown outcome · 7d');
  const value = label.nextElementSibling;
  assert.ok(value instanceof HTMLElement, 'value node follows the label');
  return value;
}

describe('EmailHealthPanel unknown-outcome stat', () => {
  it('renders the count and oldest age with fail tone when unknown outcomes exist', () => {
    const { getByText } = testing.render(
      <QueueRow queue={queue({ unknown_outcome_7d: 64, oldest_unknown_outcome_age_hours: 100 })} />,
    );
    // ageLabel(100) is day-based ("4.2d"), not "100h".
    const value = unknownOutcomeValue(getByText);
    assert.equal(value.textContent, '64 (oldest 4.2d)');
    assert.match(value.className, /text-danger/);
    assert.doesNotMatch(value.className, /text-success/);
  });

  it('renders a bare count with ok tone when there are no unknown outcomes', () => {
    const { getByText } = testing.render(<QueueRow queue={queue({ unknown_outcome_7d: 0 })} />);
    const value = unknownOutcomeValue(getByText);
    assert.equal(value.textContent, '0');
    assert.match(value.className, /text-success/);
    assert.doesNotMatch(value.className, /text-danger/);
  });
});
