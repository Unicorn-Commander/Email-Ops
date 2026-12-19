import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com/mailboxes',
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

const NOTICE_TEXT =
  'To create a new mailbox on your own domain, ask us to connect the domain for you. ' +
  'Connecting a mailbox you already have (Gmail or Microsoft 365) needs no domain step.';

const RAW_403 =
  'Mail domain "acme.test" is not bound and verified for this workspace; ' +
  'bind it and complete DNS verification before creating mailboxes on it.';

const domainRow = (verified: boolean) => ({
  id: 'dom-1',
  domain: 'acme.test',
  verified,
  verificationRequestedAt: null,
  verifiedAt: verified ? '2026-12-01T00:00:00Z' : null,
  lastVerificationCheckAt: null,
  lastVerificationError: null,
  recordName: null,
  recordType: null,
  recordValue: null,
});

type Mode = 'no-verified-domain' | 'verified-domain' | 'domains-forbidden' | 'create-unbound-403';

/** Hermetic fixture: no network. Switchable domain state per mode. */
function fixture(getMode: () => Mode) {
  // Counts settled /mail-domains calls so assertions never race the fetch.
  const calls = { domains: 0 };
  const response = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.endsWith('/auth/me/workspaces')) {
      return response({
        workspaces: [
          { workspace_id: 'ws-1', slug: 'acme', display_name: 'Acme', role: 'owner', is_default: true },
        ],
      });
    }
    if (url.includes('/email-health')) return response({ message: 'dormant' }, 500);
    if (url.endsWith('/provisioning-policy')) {
      return response({
        human_mailbox_create_mode: 'OPEN',
        human_mailbox_edit_mode: 'OPEN',
        agent_mailbox_create_mode: 'ADMIN_ONLY',
        agent_mailbox_edit_mode: 'ADMIN_ONLY',
        agent_create_mode: 'ADMIN_ONLY',
        agent_edit_mode: 'ADMIN_ONLY',
        approver_min_role: 'ADMIN',
        allow_self_service_own_mailbox: true,
        max_mailboxes_per_workspace: null,
        max_agents_per_workspace: null,
        is_default: true,
      });
    }
    if (url.endsWith('/mail-domains')) {
      calls.domains += 1;
      const mode = getMode();
      if (mode === 'domains-forbidden') {
        return response({ message: 'Mail domain listing requires workspace ADMIN or OWNER role.' }, 403);
      }
      return response({
        items: [domainRow(mode !== 'no-verified-domain')],
        count: 1,
      });
    }
    if (url.endsWith('/mailboxes') || url.includes('/mailboxes?')) {
      if (method === 'POST') {
        if (getMode() === 'create-unbound-403') return response({ message: RAW_403 }, 403);
        return response({ message: 'created' }, 201);
      }
      return response({ items: [], count: 0 });
    }
    throw new Error(`Unexpected fixture URL: ${url}`);
  }) as typeof fetch;
  return calls;
}

/** Wait until the domains fixture has been called and its result settled. */
async function settleDomains(calls: { domains: number }) {
  await testing.waitFor(() => assert.equal(calls.domains, 1));
  // One more tick so the state update from the resolved fetch has rendered.
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function renderPage() {
  const { AppRouterContext } = await import(
    'next/dist/shared/lib/app-router-context.shared-runtime'
  );
  const { ActiveWorkspaceProvider } = await import('../../components/ActiveWorkspaceProvider');
  const { default: Page } = await import('./page');
  const router = { push: () => undefined, replace: () => undefined };
  testing.render(
    <AppRouterContext.Provider value={router as never}>
      <ActiveWorkspaceProvider>
        <Page />
      </ActiveWorkspaceProvider>
    </AppRouterContext.Provider>,
  );
}

describe('Mailboxes day-one dead ends (EO-FIRST-RUN-BATCH-1 E1)', () => {
  it('disables New mailbox and shows the plain notice when no domain is bound and verified', async () => {
    const { screen, waitFor } = testing;
    const calls = fixture(() => 'no-verified-domain');
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText('No mailboxes yet.')));
    await settleDomains(calls);
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.ok(bodyText.includes(NOTICE_TEXT), 'plain notice is shown');
    assert.equal(bodyText.includes('not bound and verified for this workspace'), false);
    const heroNew = screen.getAllByRole('button', { name: 'New mailbox' })[0];
    assert.equal(heroNew.hasAttribute('disabled'), true, 'New mailbox is disabled');
    const askUs = screen.getByRole('link', { name: 'ask us' });
    assert.equal(askUs.getAttribute('href'), '/help');
    const accountsLink = screen.getByRole('link', {
      name: 'Connecting a mailbox you already have (Gmail or Microsoft 365) needs no domain step.',
    });
    assert.equal(accountsLink.getAttribute('href'), '/accounts');
  });

  it('keeps New mailbox enabled when a verified domain exists', async () => {
    const { screen, waitFor } = testing;
    const calls = fixture(() => 'verified-domain');
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText('No mailboxes yet.')));
    await settleDomains(calls);
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.equal(bodyText.includes(NOTICE_TEXT), false);
    const heroNew = screen.getAllByRole('button', { name: 'New mailbox' })[0];
    assert.equal(heroNew.hasAttribute('disabled'), false);
  });

  it('does not disable on a guess when the domains call fails', async () => {
    const { screen, waitFor } = testing;
    const calls = fixture(() => 'domains-forbidden');
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText('No mailboxes yet.')));
    await settleDomains(calls);
    const heroNew = screen.getAllByRole('button', { name: 'New mailbox' })[0];
    assert.equal(heroNew.hasAttribute('disabled'), false);
  });

  it('maps the raw unbound-domain 403 in the dialog to the plain notice', async () => {
    const { fireEvent, screen, waitFor } = testing;
    const calls = fixture(() => 'create-unbound-403');
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText('No mailboxes yet.')));
    await settleDomains(calls);
    fireEvent.click(screen.getAllByRole('button', { name: 'New mailbox' })[0]);
    const email = await screen.findByLabelText('Email address');
    fireEvent.change(email, { target: { value: 'ops@acme.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create mailbox' }));
    await waitFor(() =>
      assert.ok((dom.window.document.body.textContent ?? '').includes(NOTICE_TEXT)),
    );
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.equal(bodyText.includes('not bound and verified for this workspace'), false);
    assert.equal(bodyText.includes('bind it and complete DNS verification'), false);
  });
});
