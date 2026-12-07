import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.com' });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

let testing: typeof import('@testing-library/react');
let UndoSendBar: typeof import('./UndoSendBar').UndoSendBar;
before(async () => {
  testing = await import('@testing-library/react');
  UndoSendBar = (await import('./UndoSendBar')).UndoSendBar;
});

describe('undo send verdict', () => {
  it('warns to check Sent and offers no composer restore for an unknown outcome', async () => {
    const { render, screen, waitFor, cleanup } = testing;
    let restored = false;
    render(<UndoSendBar entry={{
      key: 1,
      summary: 'Fictional update',
      expiresAt: Date.now() - 1,
      undo: async () => 'too-late',
      sendNow: async () => 'failed',
      verify: async () => ({ state: 'failed', failureReason: 'send_outcome_unknown' }),
      restore: () => { restored = true; },
    }} onDone={() => undefined} />);
    try {
      await waitFor(() => assert.match(screen.getByRole('status').textContent ?? '', /Outcome unknown, check Sent before retrying/), { timeout: 5_000 });
      assert.equal(screen.queryByRole('button', { name: 'Edit message' }), null);
      assert.equal(restored, false);
    } finally {
      cleanup();
    }
  });
});
