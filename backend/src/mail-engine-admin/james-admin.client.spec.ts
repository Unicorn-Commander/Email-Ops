import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JamesAdminClient } from './james-admin.client';
import {
  DEFAULT_MAILBOX_QUOTA_BYTES,
  JMAP_DELEGATION_REVOKE_FAILED,
} from './mail-engine-admin.constants';

/**
 * JamesAdminClient is the degrade-clean mail-engine ADMIN adapter (James
 * WebAdmin). The load-bearing guarantee: with JAMES_WEBADMIN_URL unset it is
 * fully dormant — every mutation reports provisioned:false and every list
 * returns [] WITHOUT a network call, and nothing throws. When configured it
 * drives the WebAdmin REST surface (PUT /domains, PUT /users, /quota, /address).
 */
function makeConfig(env: Record<string, string | undefined>): ConfigService {
  return { get: (k: string) => env[k] } as unknown as ConfigService;
}

function statusResponse(status = 204, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body ?? {},
  } as unknown as Response;
}

describe('JamesAdminClient', () => {
  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
    jest.restoreAllMocks();
  });

  describe('degrade-clean: JAMES_WEBADMIN_URL unset (dormant)', () => {
    const client = new JamesAdminClient(makeConfig({}));

    it('isConfigured() is false', () => {
      expect(client.isConfigured()).toBe(false);
    });

    it('mutations report provisioned:false WITHOUT any fetch', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as any;
      await expect(client.ensureDomain('acme.test')).resolves.toMatchObject({ provisioned: false });
      await expect(client.ensureAccount('a@acme.test')).resolves.toMatchObject({
        provisioned: false,
      });
      await expect(client.setQuota('a@acme.test', 1024)).resolves.toMatchObject({
        provisioned: false,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('lists return [] WITHOUT any fetch', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as any;
      await expect(client.listDomains()).resolves.toEqual([]);
      await expect(client.listAccounts()).resolves.toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('configured: WebAdmin REST', () => {
    const CONFIGURED = { JAMES_WEBADMIN_URL: 'http://james.test:8000/' };

    it('isConfigured() is true', () => {
      expect(new JamesAdminClient(makeConfig(CONFIGURED)).isConfigured()).toBe(true);
    });

    it('ensureDomain PUTs /domains/{domain} and reports provisioned', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(statusResponse(204));
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      const r = await client.ensureDomain('acme.test');
      expect(r.provisioned).toBe(true);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe('http://james.test:8000/domains/acme.test');
      expect(init.method).toBe('PUT');
    });

    it('ensureDomain treats a 409 (already exists) as idempotent success', async () => {
      global.fetch = jest.fn().mockResolvedValue(statusResponse(409)) as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(client.ensureDomain('acme.test')).resolves.toMatchObject({ provisioned: true });
    });

    it('ensureAccount ensures the domain, creates the user with a password, and provisions', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(statusResponse(204));
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      const r = await client.ensureAccount('alice@acme.test', { quotaBytes: 1073741824 });
      expect(r.provisioned).toBe(true);

      const calls = fetchSpy.mock.calls.map((c) => ({
        url: c[0] as string,
        init: c[1] as RequestInit,
      }));
      // domain ensured first
      expect(calls.some((c) => c.url.endsWith('/domains/acme.test'))).toBe(true);
      // user created with a password body
      const userCall = calls.find((c) => /\/users\/alice%40acme\.test$/.test(c.url));
      expect(userCall).toBeDefined();
      expect(userCall!.init.method).toBe('PUT');
      expect(JSON.parse(userCall!.init.body as string)).toHaveProperty('password');
      // standard mailboxes pre-created
      expect(calls.some((c) => /\/mailboxes\/INBOX$/.test(c.url))).toBe(true);
      // quota applied as a raw integer body
      const quotaCall = calls.find((c) => /\/quota\/users\/.+\/size$/.test(c.url));
      expect(quotaCall!.init.body).toBe('1073741824');
    });

    it('ensureAccount applies the 5 GiB default quota when none is specified', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(statusResponse(204));
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));

      await expect(client.ensureAccount('alice@acme.test')).resolves.toMatchObject({
        provisioned: true,
      });

      const quotaCall = fetchSpy.mock.calls.find((call) =>
        /\/quota\/users\/.+\/size$/.test(call[0] as string),
      );
      expect(quotaCall?.[1].body).toBe(String(DEFAULT_MAILBOX_QUOTA_BYTES));
    });

    it('ensureAccount({ mustCreate }) refuses an existing login (409) without touching it', async () => {
      const fetchSpy = jest.fn(async (url: string, init: RequestInit) =>
        /\/users\/[^/]+$/.test(url) && init.method === 'PUT'
          ? statusResponse(409)
          : statusResponse(204),
      );
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));

      await expect(
        client.ensureAccount('ceo@acme.test', { mustCreate: true }),
      ).resolves.toMatchObject({ provisioned: false, existed: true });
      const urls = fetchSpy.mock.calls.map((c) => c[0] as string);
      expect(urls.some((u) => /authorizedUsers|mailboxes|quota/.test(u))).toBe(false);
    });

    it('AUD-EO-2: ensureAccount({ mustCreate }) never PUTs a domain when the user PUT 409s', async () => {
      const fetchSpy = jest.fn(async (url: string, init: RequestInit) =>
        /\/users\/[^/]+$/.test(url) && init.method === 'PUT'
          ? statusResponse(409)
          : statusResponse(204),
      );
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));

      await expect(
        client.ensureAccount('ceo@Org-A.Example.', { mustCreate: true }),
      ).resolves.toMatchObject({ provisioned: false, existed: true });
      const urls = fetchSpy.mock.calls.map((c) => c[0] as string);
      expect(urls.some((u) => u.includes('/domains/'))).toBe(false);
    });

    it('AUD-EO-2: the engine only ever learns the CANONICAL domain spelling', async () => {
      // First user PUT rejected (unknown domain), then the canonical domain is
      // ensured and the create retried.
      let userPuts = 0;
      const fetchSpy = jest.fn(async (url: string, init: RequestInit) => {
        if (/\/users\/[^/]+$/.test(url) && init.method === 'PUT') {
          userPuts += 1;
          return statusResponse(userPuts === 1 ? 400 : 204);
        }
        return statusResponse(204);
      });
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));

      await expect(
        client.ensureAccount('new.hire@Org-A.Example.', { mustCreate: true }),
      ).resolves.toMatchObject({ provisioned: true });
      const domainUrls = fetchSpy.mock.calls
        .map((c) => c[0] as string)
        .filter((u) => u.includes('/domains/'));
      expect(domainUrls).toEqual(['http://james.test:8000/domains/org-a.example']);
    });

    it('ensureAccount without mustCreate PUTs the canonical domain too', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(statusResponse(204));
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await client.ensureAccount('alice@ACME.Test');
      const domainUrls = fetchSpy.mock.calls
        .map((c) => c[0] as string)
        .filter((u) => u.includes('/domains/'));
      expect(domainUrls.every((u) => u.endsWith('/domains/acme.test'))).toBe(true);
    });

    it('ensureAccount without mustCreate still treats a 409 as idempotent success', async () => {
      global.fetch = jest.fn().mockResolvedValue(statusResponse(409)) as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(client.ensureAccount('ceo@acme.test')).resolves.toMatchObject({
        provisioned: true,
      });
    });

    it('listDomains maps the string array', async () => {
      global.fetch = jest.fn().mockResolvedValue(statusResponse(200, ['a.test', 'b.test'])) as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(client.listDomains()).resolves.toEqual([
        { domain: 'a.test' },
        { domain: 'b.test' },
      ]);
    });

    it('listAccounts maps the {username} array to addresses', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValue(
          statusResponse(200, [{ username: 'a@x.test' }, { username: 'b@x.test' }]),
        ) as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(client.listAccounts()).resolves.toEqual([
        { address: 'a@x.test' },
        { address: 'b@x.test' },
      ]);
    });

    it('reports provisioned:false (never throws) on a transport error', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(client.ensureDomain('acme.test')).resolves.toMatchObject({ provisioned: false });
    });

    // EO-ERRMASK-FIX-1b: a FAILED list is not an EMPTY list. An outage that
    // returned [] made autoconfig answer 400 "Domain is not hosted here" for
    // a hosted domain (and let any reader mistake absence for truth); the
    // lists now answer a retryable 503 instead. Mutations keep the
    // degrade-clean provisioned:false contract.
    describe('list failure honesty (EO-ERRMASK-FIX-1b)', () => {
      it('listDomains transport error throws ServiceUnavailableException (never [])', async () => {
        global.fetch = jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED')) as any;
        const client = new JamesAdminClient(makeConfig(CONFIGURED));
        await expect(client.listDomains()).rejects.toBeInstanceOf(ServiceUnavailableException);
      });

      it('listDomains HTTP 5xx throws ServiceUnavailableException', async () => {
        global.fetch = jest.fn().mockResolvedValue(statusResponse(503)) as any;
        const client = new JamesAdminClient(makeConfig(CONFIGURED));
        await expect(client.listDomains()).rejects.toBeInstanceOf(ServiceUnavailableException);
      });

      it('listAccounts transport error / HTTP 5xx throw ServiceUnavailableException', async () => {
        global.fetch = jest.fn().mockRejectedValue(new Error('socket hang up')) as any;
        const client = new JamesAdminClient(makeConfig(CONFIGURED));
        await expect(client.listAccounts()).rejects.toBeInstanceOf(ServiceUnavailableException);
        global.fetch = jest.fn().mockResolvedValue(statusResponse(500)) as any;
        await expect(client.listAccounts()).rejects.toBeInstanceOf(ServiceUnavailableException);
      });

      it('a bad-JSON success body throws ServiceUnavailableException, not []', async () => {
        global.fetch = jest
          .fn()
          .mockResolvedValue({ ok: true, status: 200, json: async () => ({ oops: true }) }) as any;
        const client = new JamesAdminClient(makeConfig(CONFIGURED));
        await expect(client.listDomains()).rejects.toBeInstanceOf(ServiceUnavailableException);
      });

      it('a genuine empty list stays an empty list (200 [])', async () => {
        global.fetch = jest.fn().mockResolvedValue(statusResponse(200, [])) as any;
        const client = new JamesAdminClient(makeConfig(CONFIGURED));
        await expect(client.listDomains()).resolves.toEqual([]);
        await expect(client.listAccounts()).resolves.toEqual([]);
      });
    });
  });

  describe('JMAP delegation grant (the half-bound-mailbox fix)', () => {
    // Without the grant, a freshly minted account is invisible to the JMAP
    // /session accounts map and the data plane silently reads the PRIMARY's
    // inbox instead — so ensureAccount must delegate the new account to the
    // JAMES_JMAP_BASIC principal, and a failed grant must FAIL the provisioning.
    const CONFIGURED = {
      JAMES_WEBADMIN_URL: 'http://james.test:8000',
      JAMES_JMAP_BASIC: 'hq@suite.test:s3cret',
    };
    const GRANT_URL =
      'http://james.test:8000/users/alice%40acme.test/authorizedUsers/hq%40suite.test';

    it('ensureAccount PUTs /users/{addr}/authorizedUsers/{principal} (delegate = the JAMES_JMAP_BASIC user)', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(statusResponse(204));
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(client.ensureAccount('alice@acme.test')).resolves.toMatchObject({
        provisioned: true,
      });
      const grantCall = fetchSpy.mock.calls.find((c) => c[0] === GRANT_URL);
      expect(grantCall).toBeDefined();
      expect((grantCall![1] as RequestInit).method).toBe('PUT');
    });

    it('treats an already-granted 409 as idempotent success', async () => {
      global.fetch = jest
        .fn()
        .mockImplementation(async (url: string) =>
          /\/authorizedUsers\//.test(url) ? statusResponse(409) : statusResponse(204),
        ) as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(client.ensureAccount('alice@acme.test')).resolves.toMatchObject({
        provisioned: true,
      });
    });

    it('FAILS the provisioning when the grant fails (an ungranted mailbox is mis-bound)', async () => {
      const fetchSpy = jest
        .fn()
        .mockImplementation(async (url: string) =>
          /\/authorizedUsers\//.test(url) ? statusResponse(500) : statusResponse(204),
        );
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      const r = await client.ensureAccount('alice@acme.test');
      expect(r.provisioned).toBe(false);
      expect(r.reason).toMatch(/grantJmapDelegation\(alice@acme\.test -> hq@suite\.test\)/);
      expect(r.reason).toMatch(/500/);
      // the engine user itself WAS created — the failure is precisely the grant
      expect(
        fetchSpy.mock.calls.some((c) => /\/users\/alice%40acme\.test$/.test(c[0] as string)),
      ).toBe(true);
    });

    it('FAILS the provisioning on a grant transport error (still never throws)', async () => {
      global.fetch = jest.fn().mockImplementation(async (url: string) => {
        if (/\/authorizedUsers\//.test(url)) throw new Error('ECONNRESET');
        return statusResponse(204);
      }) as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      const r = await client.ensureAccount('alice@acme.test');
      expect(r.provisioned).toBe(false);
      expect(r.reason).toMatch(/transport error/);
    });

    it('does not self-delegate when provisioning the principal itself (case-insensitive)', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(statusResponse(204));
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(client.ensureAccount('HQ@suite.test')).resolves.toMatchObject({
        provisioned: true,
      });
      expect(fetchSpy.mock.calls.some((c) => /authorizedUsers/.test(c[0] as string))).toBe(false);
    });

    it('skips the grant (still provisions, loudly logged) when JAMES_JMAP_BASIC is unset', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(statusResponse(204));
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(
        makeConfig({ JAMES_WEBADMIN_URL: 'http://james.test:8000' }),
      );
      await expect(client.ensureAccount('alice@acme.test')).resolves.toMatchObject({
        provisioned: true,
      });
      expect(fetchSpy.mock.calls.some((c) => /authorizedUsers/.test(c[0] as string))).toBe(false);
    });
  });

  // EO-ADOPT-ENGINE-ACCOUNT-1: the delegation grant/revoke primitives, factored
  // out of / added alongside ensureAccount. NO behavior change: the grant is the
  // exact PUT ensureAccount always sent; the revoke is its inverse with a 404
  // counting as already revoked and every other failure failing closed with the
  // fixed code (never engine response body text).
  describe('JMAP delegation grant/revoke primitives (EO-ADOPT-ENGINE-ACCOUNT-1)', () => {
    const CONFIGURED = {
      JAMES_WEBADMIN_URL: 'http://james.test:8000',
      JAMES_JMAP_BASIC: 'hq@suite.test:s3cret',
    };
    const DELEGATION_URL =
      'http://james.test:8000/users/alice%40acme.test/authorizedUsers/hq%40suite.test';

    it('ensureAccount still grants through the factored primitive (same PUT as before)', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(statusResponse(204));
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(client.ensureAccount('alice@acme.test')).resolves.toMatchObject({
        provisioned: true,
      });
      const grantCall = fetchSpy.mock.calls.find((c) => c[0] === DELEGATION_URL);
      expect(grantCall).toBeDefined();
      expect((grantCall![1] as RequestInit).method).toBe('PUT');
    });

    it('grantJmapDelegation sends exactly the PUT and nothing else', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(statusResponse(204));
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(client.grantJmapDelegation('alice@acme.test', 'hq@suite.test')).resolves.toEqual(
        { provisioned: true, reason: null },
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe(DELEGATION_URL);
      expect((init as RequestInit).method).toBe('PUT');
    });

    it('grantJmapDelegation fails closed with the same reason string ensureAccount used', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValue(statusResponse(500, { error: 'boom body' })) as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      const r = await client.grantJmapDelegation('alice@acme.test', 'hq@suite.test');
      expect(r).toEqual({
        provisioned: false,
        reason: 'grantJmapDelegation(alice@acme.test -> hq@suite.test) → HTTP 500',
      });
    });

    it('revokeJmapDelegation sends exactly the DELETE', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(statusResponse(204));
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(
        client.revokeJmapDelegation('alice@acme.test', 'hq@suite.test'),
      ).resolves.toEqual({ provisioned: true, reason: null });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe(DELEGATION_URL);
      expect((init as RequestInit).method).toBe('DELETE');
    });

    it('revokeJmapDelegation counts a 404 as already revoked (success)', async () => {
      global.fetch = jest.fn().mockResolvedValue(statusResponse(404)) as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(
        client.revokeJmapDelegation('alice@acme.test', 'hq@suite.test'),
      ).resolves.toEqual({ provisioned: true, reason: null });
    });

    it('revokeJmapDelegation fails closed on 500 with the fixed code, never body text', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValue(statusResponse(500, { error: 'secret engine detail' })) as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      const r = await client.revokeJmapDelegation('alice@acme.test', 'hq@suite.test');
      expect(r).toEqual({ provisioned: false, reason: JMAP_DELEGATION_REVOKE_FAILED });
      expect(JSON.stringify(r)).not.toMatch(/secret engine detail/i);
    });

    it('revokeJmapDelegation fails closed on a transport error too (never throws)', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as any;
      const client = new JamesAdminClient(makeConfig(CONFIGURED));
      await expect(
        client.revokeJmapDelegation('alice@acme.test', 'hq@suite.test'),
      ).resolves.toEqual({ provisioned: false, reason: JMAP_DELEGATION_REVOKE_FAILED });
    });

    it('both primitives are degrade-clean when the engine is not configured', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as any;
      const client = new JamesAdminClient(makeConfig({}));
      await expect(client.grantJmapDelegation('a@x.test', 'p@x.test')).resolves.toMatchObject({
        provisioned: false,
      });
      await expect(client.revokeJmapDelegation('a@x.test', 'p@x.test')).resolves.toMatchObject({
        provisioned: false,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});

/** EO-ADOPT-ENGINE-ACCOUNT-1 (L3): verifyLogin is the proof of control. */
describe('JamesAdminClient failure log lines on the adopt path carry a digest, not the address', () => {
  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
    jest.restoreAllMocks();
  });
  const ADDR = 'dana.private@acme.test';
  const PRINCIPAL = 'hq@suite.test';
  const make = () =>
    new JamesAdminClient(
      makeConfig({
        JAMES_WEBADMIN_URL: 'http://james.test:8000',
        JAMES_JMAP_BASIC: 'hq@suite.test:pw',
      }),
    );

  it.each([
    ['HTTP 500', () => jest.fn().mockResolvedValue(statusResponse(500))],
    ['a transport error', () => jest.fn().mockRejectedValue(new Error('boom'))],
  ])(
    'setPassword, grant and revoke failing with %s log no address and no path with it',
    async (_n, mk) => {
      const lines: string[] = [];
      for (const l of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        jest
          .spyOn(Logger.prototype, l)
          .mockImplementation((m: unknown) => void lines.push(String(m)));
      }
      global.fetch = mk() as any;
      const c = make();
      await c.setPassword(ADDR, 'pw-new');
      await c.grantJmapDelegation(ADDR, PRINCIPAL);
      await c.revokeJmapDelegation(ADDR, PRINCIPAL);
      const blob = lines.join('\n');
      expect(lines.length).toBeGreaterThanOrEqual(3);
      expect(blob).toMatch(/addr#[0-9a-f]{10}/);
      expect(blob).not.toContain('dana');
      expect(blob).not.toContain('acme.test');
      expect(blob).not.toContain(encodeURIComponent(ADDR));
    },
  );
});

describe('JamesAdminClient.verifyLogin (JMAP session as that login)', () => {
  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
    jest.restoreAllMocks();
  });
  const CFG = { JAMES_JMAP_URL: 'http://james.test:8000/jmap/', JAMES_WEBADMIN_URL: 'http://a' };
  const ADDR = 'dana@example.com';
  const PW = 'one-time:with:colons';
  const client = (env: Record<string, string | undefined> = CFG) =>
    new JamesAdminClient(makeConfig(env));

  it('valid: GETs /session with Basic auth as that login, refusing redirects', async () => {
    const f = jest.fn().mockResolvedValue(statusResponse(200, { username: 'Dana@Example.com' }));
    global.fetch = f as any;
    expect(await client().verifyLogin(ADDR, PW)).toBe('valid');
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('http://james.test:8000/jmap/session');
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('error');
    expect(init.headers.Authorization).toBe(
      `Basic ${Buffer.from(`${ADDR}:${PW}`).toString('base64')}`,
    );
  });

  it.each([401, 403])('HTTP %i is invalid', async (st) => {
    global.fetch = jest.fn().mockResolvedValue(statusResponse(st)) as any;
    expect(await client().verifyLogin(ADDR, PW)).toBe('invalid');
  });

  it('a session naming another principal is invalid', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(statusResponse(200, { username: 'hq@example.com' })) as any;
    expect(await client().verifyLogin(ADDR, PW)).toBe('invalid');
  });

  it('a 200 whose body cannot be read is unavailable (503), not invalid (403)', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      status: 200,
      ok: true,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    }) as any;
    expect(await client().verifyLogin(ADDR, PW)).toBe('unavailable');
  });

  it('5xx, transport error and an unconfigured engine are unavailable (not invalid)', async () => {
    global.fetch = jest.fn().mockResolvedValue(statusResponse(503)) as any;
    expect(await client().verifyLogin(ADDR, PW)).toBe('unavailable');
    global.fetch = jest.fn().mockRejectedValue(new Error('boom')) as any;
    expect(await client().verifyLogin(ADDR, PW)).toBe('unavailable');
    const f = jest.fn();
    global.fetch = f as any;
    expect(await client({}).verifyLogin(ADDR, PW)).toBe('unavailable');
    expect(f).not.toHaveBeenCalled();
  });

  it('an address with a colon or an empty password never leaves the process', async () => {
    const f = jest.fn();
    global.fetch = f as any;
    expect(await client().verifyLogin('a:b@example.com', PW)).toBe('invalid');
    expect(await client().verifyLogin(ADDR, '')).toBe('invalid');
    expect(f).not.toHaveBeenCalled();
  });

  it('the password is in no log line', async () => {
    const lines: string[] = [];
    for (const l of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest
        .spyOn(Logger.prototype, l)
        .mockImplementation((m: unknown) => void lines.push(String(m)));
    }
    global.fetch = jest.fn().mockResolvedValue(statusResponse(500)) as any;
    await client().verifyLogin(ADDR, PW);
    global.fetch = jest.fn().mockRejectedValue(new Error(`dial ${PW}`)) as any;
    await client().verifyLogin(ADDR, PW);
    expect(JSON.stringify(lines)).not.toContain(PW);
  });
});
