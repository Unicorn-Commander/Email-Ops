import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { inspect } from 'node:util';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com/domains',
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
for (const key of ['Event', 'CustomEvent', 'MouseEvent', 'PointerEvent', 'KeyboardEvent'] as const) {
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
Object.defineProperty(globalThis, 'self', { value: dom.window, configurable: true, writable: true });

let testing: typeof import('@testing-library/react');

before(async () => {
  testing = await import('@testing-library/react');
});
afterEach(() => {
  testing.cleanup();
  dom.window.localStorage.clear();
});

const RAW_SERVER_DETAIL =
  'connect ECONNREFUSED 10.20.30.40:53 ns1.resolver.internal.example token=sk-secret-value';

// FS3-1: fake diagnostic carried by a rejected (non-ApiError) transport failure.
const TRANSPORT_DETAIL = 'ECONNREFUSED 10.0.0.5:5432 SECRET-XYZ';

const domainRow = {
  id: 'dom-1',
  domain: 'example.com',
  verified: false,
  verificationRequestedAt: null,
  verifiedAt: null,
  lastVerificationCheckAt: null,
  lastVerificationError: null,
  recordName: null,
  recordType: null,
  recordValue: null,
};

type Mode =
  | 'server-boom'
  | 'gateway-html'
  | 'forbidden'
  | 'invalid'
  | 'diagnostic-400'
  | 'conflict-409'
  | 'conflict-known'
  | 'transport-list'
  | 'transport-verify'
  | 'ready'
  | 'ready-empty'
  | 'ready-verified';

/** Hermetic fixture: no network. Switchable mail-domains responses per mode. */
function fixture(getMode: () => Mode) {
  const response = (body: unknown, status = 200, type = 'application/json') =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': type },
    });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/auth/me/workspaces')) {
      return response({
        workspaces: [
          {
            workspace_id: 'ws-1',
            slug: 'acme',
            display_name: 'Acme',
            role: 'owner',
            is_default: true,
          },
        ],
      });
    }
    if (url.endsWith('/mail-domains')) {
      const mode = getMode();
      if (mode === 'transport-list') throw new Error(`connect ${TRANSPORT_DETAIL} (transport)`);
      if (mode === 'server-boom') return response({ message: RAW_SERVER_DETAIL }, 500);
      if (mode === 'gateway-html') return response('<html><body>Bad Gateway</body></html>', 502, 'text/html');
      if (mode === 'forbidden') {
        return response(
          { message: 'Mail domain verification requires workspace ADMIN or OWNER role.' },
          403,
        );
      }
      if (mode === 'ready-empty') return response({ items: [], count: 0 });
      if (mode === 'ready-verified') return response({ items: [{ ...domainRow, verified: true }], count: 1 });
      return response({ items: [domainRow], count: 1 });
    }
    if (url.endsWith('/verification')) {
      const mode = getMode();
      if (mode === 'transport-verify') throw new Error(`connect ${TRANSPORT_DETAIL} (transport)`);
      if (mode === 'diagnostic-400') {
        return response(
          { message: `zone file parse failed at ns1.resolver.internal.example ${RAW_SERVER_DETAIL}` },
          400,
        );
      }
      if (mode === 'conflict-409') {
        return response({ message: `claim row lock timeout on mail_domain dom-1 ${RAW_SERVER_DETAIL}` }, 409);
      }
      if (mode === 'conflict-known') {
        return response(
          { message: 'Mail domain "example.com" is already bound to another workspace.' },
          409,
        );
      }
      return response({ message: 'Invalid mail domain "not a domain".' }, 400);
    }
    throw new Error(`Unexpected fixture URL: ${url}`);
  }) as typeof fetch;
}

// Keep the original arguments. JSON.stringify omits non-enumerable Error.message.
function spyConsoleError() {
  const original = console.error;
  const calls: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    calls.push(args);
  };
  return { calls, restore: () => (console.error = original) };
}

function assertOnlyTransportSummary(calls: unknown[][]) {
  assert.deepEqual(calls, [
    ['[mail-domains] request failed with an unexpected client-side error (details suppressed)'],
  ]);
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

describe('Mail domains error copy (EO-FIRST-SEEN-BATCH-1)', () => {
  it('shows one plain retry message when the list fetch fails with a raw server detail', async () => {
    const { screen, waitFor } = testing;
    const spy = spyConsoleError();
    try {
      fixture(() => 'server-boom');
      await renderPage();
      await waitFor(() => assert.ok(screen.getByText('Could not load mail domains.')));
    } finally {
      spy.restore();
    }
    // Nothing raw in the browser console either (FS2-1): status/code summary only.
    const logged = inspect(spy.calls);
    assert.equal(logged.includes('ECONNREFUSED'), false);
    assert.equal(logged.includes('sk-secret-value'), false);
    assert.equal(logged.includes('ns1.resolver.internal.example'), false);
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.match(bodyText, /Could not load mail domains\. Please try again\./);
    // The raw transport detail never reaches the customer.
    assert.equal(bodyText.includes('ECONNREFUSED'), false);
    assert.equal(bodyText.includes('ns1.resolver.internal.example'), false);
    assert.equal(bodyText.includes('sk-secret-value'), false);
    assert.ok(screen.getByRole('button', { name: 'Try again' }));
  });

  it('hides the dev transport fallback when the gateway returns a non-JSON body', async () => {
    const { screen, waitFor } = testing;
    fixture(() => 'gateway-html');
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText('Could not load mail domains.')));
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.equal(bodyText.includes('failed: 502'), false);
    assert.equal(bodyText.includes('GET /'), false);
    assert.match(bodyText, /Could not load mail domains\. Please try again\./);
  });

  it('keeps a specific plain message for a known access refusal', async () => {
    const { screen, waitFor } = testing;
    fixture(() => 'forbidden');
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText('Could not load mail domains.')));
    assert.ok(
      screen.getByText('You do not have permission to do that in this workspace.'),
      '403 maps to the specific access copy',
    );
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.equal(bodyText.includes('ADMIN or OWNER role'), false);
  });

  it('keeps the specific validation text on a refused TXT request and shows no raw error', async () => {
    const { fireEvent, screen, waitFor } = testing;
    fixture(() => 'ready');
    await renderPage();
    const generate = await screen.findByRole('button', { name: 'Generate TXT record' });
    fireEvent.click(generate);
    await waitFor(() => assert.ok(screen.getByRole('alert')));
    const alert = screen.getByRole('alert');
    assert.equal(alert.textContent, 'Invalid mail domain "not a domain".');
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.equal(bodyText.includes('POST /'), false);
    assert.equal(bodyText.includes('ApiError'), false);
  });

  it('shows the plain fallback for an unrecognized 400 carrying diagnostic text (FS2-1)', async () => {
    const { fireEvent, screen, waitFor } = testing;
    const spy = spyConsoleError();
    try {
      fixture(() => 'diagnostic-400');
      await renderPage();
      const generate = await screen.findByRole('button', { name: 'Generate TXT record' });
      fireEvent.click(generate);
      await waitFor(() => assert.ok(screen.getByRole('alert')));
    } finally {
      spy.restore();
    }
    assert.equal(
      screen.getByRole('alert').textContent,
      'Could not start verification. Please try again.',
    );
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.equal(bodyText.includes('zone file parse failed'), false);
    assert.equal(bodyText.includes('sk-secret-value'), false);
    const logged = inspect(spy.calls);
    assert.equal(logged.includes('zone file parse failed'), false);
    assert.equal(logged.includes('sk-secret-value'), false);
  });

  it('shows the plain fallback for a 409 carrying diagnostic text (FS2-1)', async () => {
    const { fireEvent, screen, waitFor } = testing;
    const spy = spyConsoleError();
    try {
      fixture(() => 'conflict-409');
      await renderPage();
      const generate = await screen.findByRole('button', { name: 'Generate TXT record' });
      fireEvent.click(generate);
      await waitFor(() => assert.ok(screen.getByRole('alert')));
    } finally {
      spy.restore();
    }
    assert.equal(
      screen.getByRole('alert').textContent,
      'Could not start verification. Please try again.',
    );
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.equal(bodyText.includes('claim row lock timeout'), false);
    assert.equal(bodyText.includes('sk-secret-value'), false);
    assert.equal(inspect(spy.calls).includes('sk-secret-value'), false);
  });

  it('still shows the allowlisted conflict copy when the domain is bound elsewhere', async () => {
    const { fireEvent, screen, waitFor } = testing;
    fixture(() => 'conflict-known');
    await renderPage();
    const generate = await screen.findByRole('button', { name: 'Generate TXT record' });
    fireEvent.click(generate);
    await waitFor(() => assert.ok(screen.getByRole('alert')));
    assert.equal(
      screen.getByRole('alert').textContent,
      'Mail domain "example.com" is already bound to another workspace.',
    );
  });

  it('logs no raw diagnostic when the list fetch rejects with a transport Error (FS3-1)', async () => {
    const { screen, waitFor } = testing;
    const spy = spyConsoleError();
    try {
      fixture(() => 'transport-list');
      await renderPage();
      await waitFor(() => assert.ok(screen.getByText('Could not load mail domains.')));
    } finally {
      spy.restore();
    }
    assert.match(
      dom.window.document.body.textContent ?? '',
      /Could not load mail domains\. Please try again\./,
    );
    assertOnlyTransportSummary(spy.calls);
  });

  it('empty list shows the plain ask-us notice instead of the admin-only workflow (E1)', async () => {
    const { screen, waitFor } = testing;
    fixture(() => 'ready-empty');
    await renderPage();
    await waitFor(() =>
      assert.ok(screen.getByText('No mail domains are bound to this workspace.')),
    );
    const bodyText = dom.window.document.body.textContent ?? '';
    assert.equal(bodyText.includes('mail-engine administration workflow'), false);
    assert.match(
      bodyText,
      /To create a new mailbox on your own domain, ask us to connect the domain for you\./,
    );
    assert.equal(screen.getByRole('link', { name: 'ask us' }).getAttribute('href'), '/help');
    assert.equal(
      screen
        .getByRole('link', {
          name: 'Connecting a mailbox you already have (Gmail or Microsoft 365) needs no domain step.',
        })
        .getAttribute('href'),
      '/accounts',
    );
  });

  it('unverified domains show the notice; a verified domain does not (E1)', async () => {
    const { screen, waitFor } = testing;
    fixture(() => 'ready');
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText('example.com')));
    assert.match(
      dom.window.document.body.textContent ?? '',
      /ask us to connect the domain for you/,
    );
    testing.cleanup();
    fixture(() => 'ready-verified');
    await renderPage();
    await waitFor(() => assert.ok(screen.getByText('example.com')));
    assert.equal(
      (dom.window.document.body.textContent ?? '').includes('ask us to connect the domain'),
      false,
    );
  });

  it('logs no raw diagnostic when a verification action rejects with a transport Error (FS3-1)', async () => {
    const { fireEvent, screen, waitFor } = testing;
    const spy = spyConsoleError();
    try {
      fixture(() => 'transport-verify');
      await renderPage();
      const generate = await screen.findByRole('button', { name: 'Generate TXT record' });
      fireEvent.click(generate);
      await waitFor(() => assert.ok(screen.getByRole('alert')));
    } finally {
      spy.restore();
    }
    assert.equal(
      screen.getByRole('alert').textContent,
      'Could not start verification. Please try again.',
    );
    assertOnlyTransportSummary(spy.calls);
  });
});
