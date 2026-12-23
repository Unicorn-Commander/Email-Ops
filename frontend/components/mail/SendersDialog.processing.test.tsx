import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com',
});
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  Node: dom.window.Node,
  Element: dom.window.Element,
  DocumentFragment: dom.window.DocumentFragment,
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
for (const key of [
  'Event',
  'CustomEvent',
  'MouseEvent',
  'PointerEvent',
  'KeyboardEvent',
  'FocusEvent',
  'NodeFilter',
] as const) {
  Object.defineProperty(globalThis, key, {
    value: dom.window[key],
    configurable: true,
    writable: true,
  });
}
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
// React 19 reads navigator at import; Node 20 (CI) has no global navigator.
Object.defineProperty(globalThis, 'navigator', {
  value: dom.window.navigator,
  configurable: true,
  writable: true,
});
// next/link's prefetch hook calls self.requestIdleCallback; Node has no self.
Object.defineProperty(globalThis, 'self', {
  value: dom.window,
  configurable: true,
  writable: true,
});
if (
  typeof (dom.window as unknown as { requestIdleCallback?: unknown }).requestIdleCallback !==
  'function'
) {
  const idle = dom.window as unknown as {
    requestIdleCallback: (cb: () => void) => number;
    cancelIdleCallback: (id: number) => void;
  };
  idle.requestIdleCallback = (cb) => setTimeout(() => cb(), 0) as unknown as number;
  idle.cancelIdleCallback = (id) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
}
const elementProto = dom.window.HTMLElement.prototype;
elementProto.scrollIntoView = () => undefined;
elementProto.hasPointerCapture = () => false;
elementProto.releasePointerCapture = () => undefined;
elementProto.setPointerCapture = () => undefined;

let testing: typeof import('@testing-library/react');
let React: typeof import('react');
let SendersDialog: typeof import('./SendersDialog').SendersDialog;

// The exact copy the dialog must show, keyed by the workspace's processing
// state: one pair of sentences for every list (blocked, trusted, or both).
const OFF_LIST = 'This list is saved. It does not run at the moment for the mailboxes you can see.';
const PARTIAL_LIST =
  'This list is saved. It does not run at the moment for some of the mailboxes you can see.';

type Processing = 'on' | 'off' | 'partial' | undefined;

interface Policy {
  id: string;
  scope: 'ADDRESS' | 'DOMAIN';
  pattern: string;
  kind: 'BLOCK' | 'ALLOW';
  reason: string | null;
  set_by_uc_uid: string | null;
  set_by_agent_key: string | null;
  created_at: string;
  updated_at: string;
}

function policy(kind: 'BLOCK' | 'ALLOW', pattern: string): Policy {
  return {
    id: `sp-${kind}-${pattern}`,
    scope: 'ADDRESS',
    pattern,
    kind,
    reason: null,
    set_by_uc_uid: null,
    set_by_agent_key: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

// The dialog fetches via apiGet -> fetch; steer the one list call per test.
let listPayload: { items: Policy[]; count: number; processing?: Processing } = {
  items: [],
  count: 0,
  processing: 'off',
};
let failFetch = false;

// useRouter (next/navigation) throws unless an AppRouterContext is mounted.
const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
};

before(async () => {
  React = (await import('react')) as unknown as typeof import('react');
  testing = await import('@testing-library/react');
  const mod = await import('./SendersDialog');
  SendersDialog = mod.SendersDialog;
  globalThis.fetch = (async () => {
    if (failFetch) throw new Error('network down');
    return { ok: true, status: 200, json: async () => listPayload };
  }) as unknown as typeof fetch;
});

afterEach(() => {
  testing.cleanup();
  failFetch = false;
  dom.window.localStorage.clear();
});

function renderDialog(payload: { items: Policy[]; processing?: Processing }) {
  listPayload = {
    items: payload.items,
    count: payload.items.length,
    processing: payload.processing,
  };
  return testing.render(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(SendersDialog, {
        open: true,
        onClose: () => undefined,
        workspaceId: 'ws-1',
      }),
    ),
  );
}

describe('SendersDialog processing honesty (EO-WATCHER-WORDS-1)', () => {
  it('shows the off notice for blocked senders when the workspace does not process', async () => {
    renderDialog({ items: [policy('BLOCK', 'spam@example.com')], processing: 'off' });
    await testing.waitFor(
      () => {
        assert.ok(
          (document.body.textContent ?? '').includes(OFF_LIST),
          'expected the off notice in the dialog',
        );
      },
      { timeout: 5000 },
    );
    assert.doesNotMatch(
      document.body.textContent ?? '',
      /does not run at the moment for some of the mailboxes/,
    );
  });

  it('shows the partial notice for blocked senders when some mailboxes do not process', async () => {
    renderDialog({ items: [policy('BLOCK', 'spam@example.com')], processing: 'partial' });
    await testing.waitFor(
      () => {
        assert.ok(
          (document.body.textContent ?? '').includes(PARTIAL_LIST),
          'expected the partial notice in the dialog',
        );
      },
      { timeout: 5000 },
    );
    assert.doesNotMatch(
      document.body.textContent ?? '',
      /does not run at the moment for the mailboxes you can see\./,
    );
  });

  it('shows no notice for blocked senders while every mailbox processes', async () => {
    renderDialog({ items: [policy('BLOCK', 'spam@example.com')], processing: 'on' });
    await testing.waitFor(
      () => {
        assert.match(
          document.body.textContent ?? '',
          /Blocked/,
          'expected the blocked group to render',
        );
      },
      { timeout: 5000 },
    );
    assert.doesNotMatch(document.body.textContent ?? '', /does not run at the moment/);
  });

  it('shows the same notice when only trusted senders are saved', async () => {
    renderDialog({ items: [policy('ALLOW', 'boss@example.com')], processing: 'off' });
    await testing.waitFor(
      () => {
        assert.ok(
          (document.body.textContent ?? '').includes(OFF_LIST),
          'expected the trusted-only off notice in the dialog',
        );
      },
      { timeout: 5000 },
    );
    assert.doesNotMatch(document.body.textContent ?? '', /Blocking is saved/);
  });

  it('shows the same notice when the list holds blocked AND trusted senders', async () => {
    renderDialog({
      items: [policy('BLOCK', 'spam@example.com'), policy('ALLOW', 'boss@example.com')],
      processing: 'partial',
    });
    await testing.waitFor(
      () => {
        assert.ok(
          (document.body.textContent ?? '').includes(PARTIAL_LIST),
          'expected the partial notice for a mixed list in the dialog',
        );
      },
      { timeout: 5000 },
    );
    assert.doesNotMatch(document.body.textContent ?? '', /Blocking is saved/);
  });

  it('claims nothing when the list cannot be read', async () => {
    failFetch = true;
    listPayload = { items: [], count: 0, processing: 'off' };
    testing.render(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(SendersDialog, {
          open: true,
          onClose: () => undefined,
          workspaceId: 'ws-1',
        }),
      ),
    );
    await testing.waitFor(
      () => {
        assert.match(
          document.body.textContent ?? '',
          /Could not load your sender list\./,
          'expected the failed-read message',
        );
      },
      { timeout: 5000 },
    );
    assert.doesNotMatch(document.body.textContent ?? '', /does not run at the moment/);
  });

  it('claims nothing when the answer has no processing field', async () => {
    renderDialog({ items: [policy('BLOCK', 'spam@example.com')], processing: undefined });
    await testing.waitFor(
      () => {
        assert.match(
          document.body.textContent ?? '',
          /Blocked/,
          'expected the blocked group to render',
        );
      },
      { timeout: 5000 },
    );
    assert.doesNotMatch(document.body.textContent ?? '', /does not run at the moment/);
  });
});
