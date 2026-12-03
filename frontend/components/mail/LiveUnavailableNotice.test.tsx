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
// React 19 reads navigator at import; Node 20 (CI) has no global navigator, so
// expose jsdom's to keep the suite green off Node 22+ where it exists natively.
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

let testing: typeof import('@testing-library/react');
let LiveUnavailableNotice: typeof import('./LiveUnavailableNotice').LiveUnavailableNotice;
before(async () => {
  testing = await import('@testing-library/react');
  LiveUnavailableNotice = (await import('./LiveUnavailableNotice')).LiveUnavailableNotice;
});

describe('EO-SILENT-F1b: live-unavailable inbox notice', () => {
  it('states plainly that the mail server was unreachable and rows are saved mail', () => {
    const { render, screen } = testing;
    render(<LiveUnavailableNotice />);
    const line = screen.getByRole('status');
    assert.equal(
      line.textContent,
      'The mail server could not be reached. Showing messages saved earlier; new mail may be missing.',
    );
  });
});
