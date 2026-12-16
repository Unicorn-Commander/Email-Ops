import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import type { AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { AgentInboxItemView } from '../../lib/api';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com',
});
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
// React 19 reads navigator at import; Node 20 (CI) has no global navigator, so
// expose jsdom's to keep the suite green off Node 22+ where it exists natively.
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
// The panel runs an entrance transition through requestAnimationFrame; jsdom has no rAF.
if (typeof (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame !== 'function') {
  const g = globalThis as { requestAnimationFrame: unknown; cancelAnimationFrame: unknown };
  g.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown;
  g.cancelAnimationFrame = (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>);
}

let testing: typeof import('@testing-library/react');
let React: typeof import('react');
let ReviewPanel: typeof import('./ReviewPanel').ReviewPanel;
before(async () => {
  React = (await import('react')) as unknown as typeof import('react');
  testing = await import('@testing-library/react');
  ReviewPanel = (await import('./ReviewPanel')).ReviewPanel;
});

afterEach(() => testing.cleanup());

// useRouter (next/navigation) throws unless an AppRouterContext is mounted.
const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
};

function item(overrides: Partial<AgentInboxItemView> = {}): AgentInboxItemView {
  return {
    id: 'item',
    message_id: 'message',
    kind: 'EMAIL',
    approval_tier: 'mailbox_owner',
    approval_reason: null,
    state: 'pending',
    drafted_by: 'fictional-agent',
    summary: 'Fictional item',
    to_address: 'recipient@example.test',
    from_address: 'sender@example.test',
    subject: 'Fictional subject',
    body_preview: null,
    body_sha256: null,
    thread_id: null,
    kit_id: null,
    reviewed_by_uc_uid: null,
    reviewed_at: null,
    review_note: null,
    approval_note: null,
    created_at: '2026-11-03T23:40:00.000Z',
    ...overrides,
  };
}

function renderPanel(item: AgentInboxItemView) {
  return testing.render(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(ReviewPanel, {
        open: true,
        onClose: () => {},
        // null workspace id: no detail hydration fetch, so the item is used as-is.
        workspaceId: null,
        subject: { kind: 'item', item },
        agent: null,
        trusted: null,
      }),
    ),
  );
}

const NOTE_LABEL = 'Note for the approver (not sent)';

describe('ReviewPanel approver note block (EO-APPROVAL-NOTE-2 P3-4)', () => {
  it('renders the note block when a note is present', () => {
    renderPanel(item({ approval_note: 'Ship the renewal reminder.' }));
    const region = testing.screen.getByRole('region', { name: NOTE_LABEL });
    assert.match(region.textContent ?? '', /Ship the renewal reminder\./);
  });

  it('renders NO note block when approval_note is null (blank = no note)', () => {
    renderPanel(item({ approval_note: null }));
    assert.equal(testing.screen.queryByRole('region', { name: NOTE_LABEL }), null);
  });

  it('renders NO note block when approval_note is an empty string', () => {
    renderPanel(item({ approval_note: '' }));
    assert.equal(testing.screen.queryByRole('region', { name: NOTE_LABEL }), null);
  });
});
