import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com/agents',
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
  'NodeFilter',
] as const) {
  Object.defineProperty(globalThis, key, {
    value: dom.window[key],
    configurable: true,
    writable: true,
  });
}
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
Object.defineProperty(globalThis, 'navigator', {
  value: dom.window.navigator,
  configurable: true,
  writable: true,
});
Object.defineProperty(globalThis, 'self', { value: dom.window, configurable: true, writable: true });

let testing: typeof import('@testing-library/react');

before(async () => {
  testing = await import('@testing-library/react');
});
afterEach(() => {
  testing.cleanup();
  dom.window.localStorage.clear();
});

const WS = 'ws-1';

function agentView(key: string, name: string, mailboxAddress: string | null) {
  return {
    id: `agent-${key}`,
    key,
    display_name: name,
    description: null,
    mailbox_account_id: mailboxAddress ? `mb-${key}` : null,
    mailbox_address: mailboxAddress,
    autonomy_level: 'L1_APPROVE_TO_SEND',
    recipient_policy: null,
    active: true,
    pending_count: 0,
    mailboxes: [],
    tier: 'UNSPECIFIED',
    manager_agent_key: null,
    paused: false,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  };
}

function rosterItem(key: string, name: string, address: string | null, unread: number | null) {
  return {
    agent: {
      id: `agent-${key}`,
      name,
      handle: key,
      mailbox: address ? { id: `mb-${key}`, address, provider: 'stalwart' } : null,
    },
    mailbox: { address, unread, pending: 0 },
  };
}

/**
 * EO-AGENT-VIEW-UNREAD-UNKNOWN-1 fixtures (fictional fleet, no network):
 * one agent whose unread is null (counts read failed), one with a real 0,
 * one with a real number. `calls.roster` lets assertions wait for the fetch.
 */
function fixture(unreadByAgent: Record<string, number | null>) {
  const calls = { roster: 0 };
  const response = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/auth/me/workspaces')) {
      return response({
        workspaces: [
          { workspace_id: WS, slug: 'acme', display_name: 'Acme', role: 'owner', is_default: true },
        ],
      });
    }
    if (url.includes('/agents/mailboxes')) {
      calls.roster += 1;
      return response({
        items: [
          rosterItem('ops-fail', 'Ops-Fail', 'ops-fail@example.com', unreadByAgent.fail),
          rosterItem('ops-zero', 'Ops-Zero', 'ops-zero@example.com', unreadByAgent.zero),
          rosterItem('ops-many', 'Ops-Many', 'ops-many@example.com', unreadByAgent.many),
        ],
        count: 3,
      });
    }
    if (url.endsWith(`/workspaces/${WS}/agents`)) {
      return response({
        items: [
          agentView('ops-fail', 'Ops-Fail', 'ops-fail@example.com'),
          agentView('ops-zero', 'Ops-Zero', 'ops-zero@example.com'),
          agentView('ops-many', 'Ops-Many', 'ops-many@example.com'),
        ],
        count: 3,
      });
    }
    if (url.endsWith(`/workspaces/${WS}/spaces`)) return response({ items: [], count: 0 });
    if (url.endsWith(`/workspaces/${WS}/mailboxes`)) return response({ items: [], count: 0 });
    if (url.includes('/agent-activity')) return response({ items: [], count: 0 });
    if (url.includes('/email-health')) {
      return response({ statusCode: 500, message: 'email health unavailable in fixture' }, 500);
    }
    throw new Error(`Unexpected fixture URL: ${url}`);
  }) as typeof fetch;
  return calls;
}

async function renderPage(calls: { roster: number }) {
  const { AppRouterContext } = await import(
    'next/dist/shared/lib/app-router-context.shared-runtime'
  );
  const { ActiveWorkspaceProvider } = await import('../../components/ActiveWorkspaceProvider');
  const { ActiveSpaceProvider } = await import('../../components/ActiveSpaceProvider');
  const { default: Page } = await import('./page');
  const router = { push: () => undefined, replace: () => undefined };
  testing.render(
    <AppRouterContext.Provider value={router as never}>
      <ActiveWorkspaceProvider>
        <ActiveSpaceProvider>
          <Page />
        </ActiveSpaceProvider>
      </ActiveWorkspaceProvider>
    </AppRouterContext.Provider>,
  );
  // Wait for the roster to answer and the cards to re-render with it.
  await testing.waitFor(() => assert.ok(calls.roster >= 1));
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function bodyTextWithUnread(unreadByAgent: Record<string, number | null>): Promise<string> {
  const { screen } = testing;
  const calls = fixture(unreadByAgent);
  await renderPage(calls);
  await testing.waitFor(() =>
    assert.ok(screen.getByText('Ops-Fail'), 'the fleet rendered before asserting unread states'),
  );
  return dom.window.document.body.textContent ?? '';
}

describe('EO-AGENT-VIEW-UNREAD-UNKNOWN-1: the agents page never says "0 unread" on a failed read', () => {
  it('a null (failed / missing) unread shows "Unread unknown", not 0', async () => {
    const text = await bodyTextWithUnread({ fail: null, zero: 0, many: 4 });
    assert.ok(text.includes('Unread unknown'), 'the unknown marker shows in the badge place');
    const failCard = text.indexOf('Ops-Fail');
    const slice = text.slice(failCard, text.indexOf('Ops-Zero'));
    assert.ok(slice.includes('Unread unknown'), 'the marker sits on the failed agent card');
    assert.equal(slice.includes('0 unread'), false, 'a failed read never renders "0 unread"');
    assert.ok(text.includes('4 unread'), 'a real count still badges');
  });

  it('a real 0 shows no badge and no unknown marker', async () => {
    const text = await bodyTextWithUnread({ fail: 2, zero: 0, many: 4 });
    assert.equal(text.includes('Unread unknown'), false);
    assert.equal(text.includes('0 unread'), false);
    assert.ok(text.includes('2 unread') && text.includes('4 unread'));
  });
});
