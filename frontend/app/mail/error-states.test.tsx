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

/** EO-SWALLOWED-EMPTY-FIX-1 (E4): the three new failed-read signals render. */
describe('EO-SWALLOWED-EMPTY-FIX-1 E4: failed-read signals in the UI', () => {
  it('a mailbox whose counts read FAILED shows the ! badge, not 0', async () => {
    const { render, screen } = testing;
    const { AccountButton } = await import('./folders-pane');
    render(
      <AccountButton
        active={false}
        onClick={() => undefined}
        tag="#444"
        name="Acme"
        sub="desk@example.com"
        count={0}
        countError
      />,
    );
    const badge = screen.getByText('!');
    assert.equal(
      badge.getAttribute('title'),
      'Unread count could not load - the mail engine is unreachable',
    );
  });

  it('a completed counts read still shows the number (success unchanged)', async () => {
    const { render, screen } = testing;
    const { AccountButton } = await import('./folders-pane');
    render(
      <AccountButton
        active={false}
        onClick={() => undefined}
        tag="#444"
        name="Acme"
        sub="desk@example.com"
        count={5}
      />,
    );
    assert.ok(screen.getByText('5'));
    assert.equal(screen.queryByText('!'), null);
  });

  it('a FAILED folder read renders the could-not-load line, not the empty rail', async () => {
    const { render } = testing;
    const { CustomFoldersSection } = await import('./folders-pane');
    const ok = async () => ({ ok: true as const });
    render(
      <CustomFoldersSection
        folders={[]}
        loadError
        activeId={null}
        onSelect={() => undefined}
        onCreate={ok}
        onRename={ok}
        onDelete={ok}
      />,
    );
    assert.match(
      document.body.textContent ?? '',
      /Couldn't load folders - the mail engine is unreachable\./,
    );
    assert.doesNotMatch(document.body.textContent ?? '', /No folders yet/);
  });

  it('a completed folder read with no folders keeps the empty rail (success unchanged)', async () => {
    const { render } = testing;
    const { CustomFoldersSection } = await import('./folders-pane');
    const ok = async () => ({ ok: true as const });
    render(
      <CustomFoldersSection
        folders={[]}
        activeId={null}
        onSelect={() => undefined}
        onCreate={ok}
        onRename={ok}
        onDelete={ok}
      />,
    );
    assert.match(document.body.textContent ?? '', /No folders yet/);
    assert.doesNotMatch(document.body.textContent ?? '', /Couldn't load folders/);
  });

  it('server metrics with available:false render the rail counters as n/a', async () => {
    const { waitFor } = testing;
    const response = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/me/workspaces')) {
        return response({
          workspaces: [
            { workspace_id: WS, slug: 'acme', display_name: 'Acme', role: 'OWNER', is_default: true },
          ],
        });
      }
      if (url.includes('/agent-activity')) return response({ items: [], count: 0 });
      if (url.includes('/agent-metrics')) {
        return response({ triaged: 0, sent: 0, awaiting: 0, window_days: 7, available: false });
      }
      throw new Error(`Unexpected fixture URL: ${url}`);
    }) as typeof fetch;
    const { AppRouterContext } = await import(
      'next/dist/shared/lib/app-router-context.shared-runtime'
    );
    const { ActiveWorkspaceProvider } = await import('../../components/ActiveWorkspaceProvider');
    const { AgentRail } = await import('../../components/mail/AgentRail');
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
    await waitFor(() => {
      const cells = Array.from(document.querySelectorAll('div[tabindex]'));
      const values = cells.map((c) => c.querySelector('div:first-child')?.textContent);
      assert.ok(values.includes('n/a'), `expected an n/a counter, saw: ${values.join(',')}`);
    });
  });
});
