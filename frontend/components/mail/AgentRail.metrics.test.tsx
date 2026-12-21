import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com/mail',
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
// React 19 reads navigator at import; Node 20 (CI) has no global navigator, so
// expose jsdom's to keep the suite green off Node 22+ where it exists natively.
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
const elementProto = dom.window.HTMLElement.prototype;
elementProto.scrollIntoView = () => undefined;
elementProto.scrollTo = () => undefined;
elementProto.hasPointerCapture = () => false;
elementProto.releasePointerCapture = () => undefined;
elementProto.setPointerCapture = () => undefined;

let testing: typeof import('@testing-library/react');

before(async () => {
  testing = await import('@testing-library/react');
});
afterEach(() => {
  testing.cleanup();
  dom.window.localStorage.clear();
});

const WS = 'workspace-1';

/**
 * EO-SWALLOWED-EMPTY-FIX-1 (E2): a REJECTED agent-metrics fetch (network, 401,
 * 5xx) must not render the zeroed defaults as truth - Triaged/Sent show n/a,
 * like the server-side available:false signal. The success path is unchanged.
 * No network: every /api/v1 call is served by this fixture.
 */
function fixture(metricsResponse: () => Response) {
  const response = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/auth/me/workspaces')) {
      return response({
        workspaces: [
          {
            workspace_id: WS,
            slug: 'acme',
            display_name: 'Acme',
            role: 'OWNER',
            is_default: true,
          },
        ],
      });
    }
    if (url.includes('/agent-activity')) return response({ items: [], count: 0 });
    if (url.includes('/agent-metrics')) return metricsResponse();
    throw new Error(`Unexpected fixture URL: ${url}`);
  }) as typeof fetch;
}

async function renderRail() {
  const { AppRouterContext } = await import(
    'next/dist/shared/lib/app-router-context.shared-runtime'
  );
  const { ActiveWorkspaceProvider } = await import('../../components/ActiveWorkspaceProvider');
  const { AgentRail } = await import('./AgentRail');
  const router = { push: () => undefined, replace: () => undefined };
  testing.render(
    <AppRouterContext.Provider value={router as never}>
      <ActiveWorkspaceProvider>
        <AgentRail
          collapsed={false}
          onExpand={() => undefined}
          onCollapse={() => undefined}
          pendingCount={0}
          agents={[]}
          agentsAvailable={false}
          selectedMailboxId={null}
          paused={false}
          onSetAutonomy={async () => ({ ok: true })}
        />
      </ActiveWorkspaceProvider>
    </AppRouterContext.Provider>,
  );
  const { fireEvent, screen } = testing;
  fireEvent.click(screen.getByRole('button', { name: 'Activity' }));
}

function statValue(label: string): string | null {
  for (const cell of Array.from(document.querySelectorAll('div[tabindex]'))) {
    const labelEl = cell.querySelector('div:last-child');
    if ((labelEl?.textContent ?? '').trim() === label) {
      return cell.querySelector('div:first-child')?.textContent ?? null;
    }
  }
  return null;
}

describe('AgentRail metrics fetch failures (EO-SWALLOWED-EMPTY-FIX-1 E2)', () => {
  it('a rejected metrics fetch shows n/a on Triaged/Sent, not a bare 0', async () => {
    const { waitFor } = testing;
    fixture(() => new Response(JSON.stringify({ message: 'boom' }), { status: 500 }));
    await renderRail();
    await waitFor(() => assert.equal(statValue('Triaged'), 'n/a'));
    assert.equal(statValue('Sent'), 'n/a');
  });

  it('success path unchanged: a completed read shows its real counts', async () => {
    const { waitFor } = testing;
    fixture(() =>
      new Response(
        JSON.stringify({ triaged: 3, sent: 2, awaiting: 0, window_days: 7 }),
        { status: 200 },
      ),
    );
    await renderRail();
    await waitFor(() => assert.equal(statValue('Triaged'), '3'));
    assert.equal(statValue('Sent'), '2');
  });
});
