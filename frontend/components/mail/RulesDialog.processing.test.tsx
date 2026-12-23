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
let RulesDialog: typeof import('./RulesDialog').RulesDialog;
let PROCESSING_OFF_TEXT: string;

// The dialog fetches via apiGet -> fetch; steer the one rules call per test.
let listPayload: { rules: unknown[]; processing: 'on' | 'off' | undefined } = {
  rules: [],
  processing: 'off',
};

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
  const mod = await import('./RulesDialog');
  RulesDialog = mod.RulesDialog;
  PROCESSING_OFF_TEXT = mod.PROCESSING_OFF_TEXT;
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => listPayload,
  })) as unknown as typeof fetch;
});

afterEach(() => {
  testing.cleanup();
  dom.window.localStorage.clear();
});

function renderDialog(processing: 'on' | 'off') {
  listPayload = { rules: [], processing };
  return testing.render(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(RulesDialog, {
        open: true,
        onClose: () => undefined,
        workspaceId: 'ws-1',
        mailboxId: 'mb-1',
        mailboxLabel: 'owner@example.test',
        folders: [],
      }),
    ),
  );
}

describe('RulesDialog processing honesty (EO-WATCHER-WORDS-1)', () => {
  it('swaps the promise for the off notice when the mailbox does not process automatically', async () => {
    renderDialog('off');
    await testing.waitFor(
      () => {
        assert.ok(
          (document.body.textContent ?? '').includes(PROCESSING_OFF_TEXT),
          'expected the off notice in the dialog',
        );
      },
      { timeout: 5000 },
    );
    const text = document.body.textContent ?? '';
    assert.doesNotMatch(text, /so your inbox sorts itself/);
    assert.doesNotMatch(
      text,
      /Automatically file, archive, or mark mail as it arrives in owner@example\.test\./,
    );
  });

  it('keeps the automatic-filing promise when the mailbox does process automatically', async () => {
    renderDialog('on');
    await testing.waitFor(
      () => {
        assert.match(
          document.body.textContent ?? '',
          /Automatically file, archive, or mark mail as it arrives in owner@example\.test\./,
        );
      },
      { timeout: 5000 },
    );
    const text = document.body.textContent ?? '';
    assert.match(text, /so your inbox sorts itself/);
    assert.doesNotMatch(text, /They do not run on new mail in this mailbox at the moment./);
  });

  it('names the mailbox without promising either outcome when the state is unknown', async () => {
    // A response with no processing field must not let the dialog claim the
    // mail is filed — or that it is not.
    listPayload = { rules: [], processing: undefined };
    testing.render(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(RulesDialog, {
          open: true,
          onClose: () => undefined,
          workspaceId: 'ws-1',
          mailboxId: 'mb-1',
          mailboxLabel: 'owner@example.test',
          folders: [],
        }),
      ),
    );
    await testing.waitFor(
      () => {
        assert.match(
          document.body.textContent ?? '',
          /Rules can file, archive, or mark the mail that arrives in this mailbox\./,
        );
      },
      { timeout: 5000 },
    );
    const text = document.body.textContent ?? '';
    assert.doesNotMatch(text, /so your inbox sorts itself/);
    assert.doesNotMatch(text, /They do not run on new mail in this mailbox at the moment./);
    assert.doesNotMatch(
      text,
      /Automatically file, archive, or mark mail as it arrives in owner@example\.test\./,
    );
  });
});
