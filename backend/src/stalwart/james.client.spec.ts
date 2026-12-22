import { ConfigService } from '@nestjs/config';
import { JamesClient } from './james.client';

/**
 * JamesClient is the delegation-aware James (JMAP) adapter. Load-bearing here:
 * (1) degrade-clean — with JAMES_JMAP_URL unset it is fully dormant; (2) the
 * DELEGATION map — session.accounts (address→accountId, own + delegated) is
 * cached and account-scoped calls run under the TARGET mailbox's own account,
 * matched case-insensitively; (3) an unknown address re-fetches the session
 * ONCE (a delegation may have been granted since boot) and then falls back to
 * the primary accountId — the pre-delegation behavior.
 */
function makeConfig(env: Record<string, string | undefined>): ConfigService {
  return { get: (k: string) => env[k] } as unknown as ConfigService;
}

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as unknown as Response;
}

function binaryResponse(data: Buffer, contentType: string, ok = true, status = 200): Response {
  return {
    ok,
    status,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null),
    },
    arrayBuffer: async () => data,
  } as unknown as Response;
}

it('James fetch refuses a redirect without resending credentials', async () => {
  const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
    jsonResponse({ location: 'http://169.254.169.254/' }, false, 302),
  );
  try {
    const client = new JamesClient(makeConfig(CONFIGURED));
    const response = await (client as any).fetchWithTimeout('https://james.example.com/session', {
      method: 'GET', headers: { Authorization: 'Basic fictional' },
    });
    expect(response.status).toBe(302);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][1]?.redirect).toBe('manual');
  } finally {
    fetchSpy.mockRestore();
  }
});

/** The live shape: accounts keyed by accountId, `name` = the mailbox address. */
const SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct-hq' },
  accounts: {
    'acct-hq': { name: 'hq@unicorncommander.ai' },
    'acct-sales': { name: 'sales@unicorncommander.ai' },
  },
};

const CONFIGURED = {
  JAMES_JMAP_URL: 'https://james.example.test/jmap/',
  JAMES_JMAP_BASIC: 'hq@unicorncommander.ai:secret',
};

const DSN_MESSAGE_ID = '01a1a700-0258-7aba-b362-58e44b1c7400';
const DSN_RAW_BLOB_ID = 'raw-dsn-555';
const DSN_BOUNDARY = '----=_Part_555_123456.789';
const DSN_STATUS_PART = [
  'Reporting-MTA: dns; mx.example.net',
  '',
  'Final-Recipient: rfc822; mailbox-555@example.com',
  'Action: failed',
  'Status: 5.1.1',
  'Remote-MTA: dns; mx.example.net',
  'Diagnostic-Code: smtp; 550 5.1.1 mailbox unavailable; reference 555-0142',
  '',
].join('\r\n');
const DSN_ORIGINAL_PART = [
  'From: sender-555@example.com',
  'To: mailbox-555@example.com',
  'Subject: Example delivery attempt',
  'Date: Wed, 04 Nov 2026 22:00:00 +0000',
  'Message-ID: <original-555@example.com>',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=UTF-8',
  '',
  'A fictional message for the DSN fixture.',
  '',
].join('\r\n');
const DSN_RAW_MESSAGE = [
  'From: Mail Delivery Subsystem <mailer-daemon@example.net>',
  'To: sender-555@example.com',
  'Date: Wed, 04 Nov 2026 22:00:01 +0000',
  'Subject: Delivery Status Notification (Failure)',
  'Message-ID: <dsn-555@example.net>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/report; report-type=delivery-status;',
  ` boundary="${DSN_BOUNDARY}"`,
  '',
  `--${DSN_BOUNDARY}`,
  'Content-Type: text/plain; charset=UTF-8',
  'Content-Transfer-Encoding: 7bit',
  '',
  'Too many retries failure. Bouncing after 3 retries.',
  '',
  `--${DSN_BOUNDARY}`,
  'Content-Type: message/delivery-status',
  'Content-Transfer-Encoding: 7bit',
  '',
  DSN_STATUS_PART,
  `--${DSN_BOUNDARY}`,
  'Content-Type: message/rfc822',
  'Content-Disposition: attachment; filename="the other list, on video"',
  '',
  DSN_ORIGINAL_PART,
  `--${DSN_BOUNDARY}--`,
  '',
].join('\r\n');
const DSN_SESSION = {
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct-example' },
  accounts: { 'acct-example': { name: 'mailbox-555@example.com' } },
  downloadUrl: 'https://james.example.net/download/{accountId}/{blobId}/{name}?accept={type}',
  uploadUrl: 'https://james.example.net/upload/{accountId}',
};
const DSN_EMAIL = {
  id: DSN_MESSAGE_ID,
  blobId: DSN_RAW_BLOB_ID,
  size: Buffer.byteLength(DSN_RAW_MESSAGE),
  threadId: DSN_MESSAGE_ID,
  from: [{ email: 'mailer-daemon@example.net', name: 'Mail Delivery Subsystem' }],
  to: [{ email: 'sender-555@example.com' }],
  subject: 'Delivery Status Notification (Failure)',
  receivedAt: '2026-11-04T22:00:01.000Z',
  preview: 'Too many retries failure. Bouncing after 3 retries.',
  keywords: { $seen: true },
  messageId: ['dsn-555@example.net'],
  references: [],
  textBody: [{ partId: '2', type: 'text/plain' }],
  bodyValues: { '2': { value: 'Too many retries failure. Bouncing after 3 retries.' } },
  attachments: [
    {
      blobId: `${DSN_MESSAGE_ID}_3`,
      name: 'status.dat',
      type: 'message/delivery-status',
      size: Buffer.byteLength(DSN_STATUS_PART),
      cid: null,
    },
    {
      blobId: `${DSN_MESSAGE_ID}_4`,
      name: 'the other list, on video',
      type: 'message/rfc822',
      size: Buffer.byteLength(DSN_ORIGINAL_PART),
      cid: null,
    },
  ],
};

/** Mock fetch: GET /session serves sessions (in order, last repeats); POST serves JMAP. */
function mockJmapFetch(sessions: unknown[], jmapBody: unknown = { methodResponses: [] }) {
  const fetchSpy = jest.fn().mockImplementation(async (url: string) => {
    if (String(url).endsWith('/session')) {
      const i = sessionCalls(fetchSpy).length - 1;
      return jsonResponse(sessions[Math.min(i, sessions.length - 1)]);
    }
    return jsonResponse(jmapBody);
  });
  return fetchSpy;
}

function sessionCalls(fetchSpy: jest.Mock): unknown[][] {
  return fetchSpy.mock.calls.filter(([u]) => String(u).endsWith('/session'));
}

/** The accountId a POSTed JMAP method call was scoped to. */
function accountIdOf(fetchSpy: jest.Mock, method: string, nth = 0): string | undefined {
  const posts = fetchSpy.mock.calls.filter(([u]) => !String(u).endsWith('/session'));
  const bodies = posts.map(([, init]) => JSON.parse((init as RequestInit).body as string));
  const calls = bodies.flatMap((b) => b.methodCalls as any[]).filter((c) => c[0] === method);
  return calls[nth]?.[1]?.accountId;
}

describe('JamesClient', () => {
  it.each([
    ['explicit rejection', { notCreated: { sub: { type: 'forbidden' } } }, 'james submission not created: forbidden'],
    ['submission accepted without Email id', { created: { sub: { id: 'submission-1' } } }, 'UNKNOWN_OUTCOME'],
  ])('%s is classified before a scheduler retry', async (_label, submission, reason) => {
    const client = new JamesClient(makeConfig(CONFIGURED));
    jest.spyOn(client as any, 'resolveMailboxIdForRole').mockResolvedValue('mailbox-1');
    jest.spyOn(client as any, 'jmap').mockImplementation(async (calls: any[]) =>
      calls[0][0] === 'Identity/get'
        ? [['Identity/get', { list: [{ id: 'identity-1', email: 'desk@example.com' }] }, '0']]
        : [['Email/set', { created: {} }, '0'], ['EmailSubmission/set', submission, '1']],
    );
    const result = await client.send('desk@example.com', {
      fromAddress: 'desk@example.com', toAddress: 'reader@example.com', subject: 'Later', body: 'Hello',
    }, false);
    expect(result).toMatchObject({ accepted: false, reason });
  });

  const origFetch = global.fetch;
  afterEach(() => {
    global.fetch = origFetch;
    jest.restoreAllMocks();
  });

  describe('degrade-clean: JAMES_JMAP_URL unset (dormant)', () => {
    const client = new JamesClient(makeConfig({}));

    it('isConfigured() is false and reads return [] WITHOUT any fetch', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as any;
      expect(client.isConfigured()).toBe(false);
      await expect(client.listThreads('desk@x.test', 'jane@acme.test')).resolves.toEqual([]);
      await expect(client.listMessages('desk@x.test', 'thread-1')).resolves.toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('delegation-aware account resolution', () => {
    it('builds the address→accountId map from session.accounts and scopes reads to the delegated account (case-insensitive)', async () => {
      const fetchSpy = mockJmapFetch([SESSION]);
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));

      // Mixed-case mailbox address → the sales account, not the primary.
      await client.listThreads('Sales@UnicornCommander.AI', 'jane@acme.test');
      expect(accountIdOf(fetchSpy, 'Email/query', 0)).toBe('acct-sales');

      // The primary's own mailbox resolves to the primary; the session was
      // fetched exactly once (the map is cached, no per-read /session hit).
      await client.listMessages('hq@unicorncommander.ai', 'thread-1');
      expect(accountIdOf(fetchSpy, 'Thread/get', 1)).toBe('acct-hq');
      expect(sessionCalls(fetchSpy)).toHaveLength(1);
    });

    it('keeps the contact from/to filter on listThreads (real filtering, not the account workaround)', async () => {
      const fetchSpy = mockJmapFetch([SESSION]);
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      await client.listThreads('sales@unicorncommander.ai', 'jane@acme.test');
      const body = JSON.parse(fetchSpy.mock.calls[1][1].body as string);
      const query = body.methodCalls.find((c: any[]) => c[0] === 'Email/query')[1];
      expect(query.filter).toEqual({
        operator: 'OR',
        conditions: [{ from: 'jane@acme.test' }, { to: 'jane@acme.test' }],
      });
    });

    it('falls back to the primary accountId for an unknown address, after ONE session re-fetch', async () => {
      const fetchSpy = mockJmapFetch([SESSION]);
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));

      await client.listThreads('unknown@elsewhere.test', 'jane@acme.test');
      expect(accountIdOf(fetchSpy, 'Email/query', 0)).toBe('acct-hq');
      expect(sessionCalls(fetchSpy)).toHaveLength(2); // boot fetch + the one refresh

      // The same unknown address does NOT re-fetch again (no /session hammering).
      await client.listThreads('unknown@elsewhere.test', 'jane@acme.test');
      expect(accountIdOf(fetchSpy, 'Email/query', 1)).toBe('acct-hq');
      expect(sessionCalls(fetchSpy)).toHaveLength(2);
    });

    it('the one-time session refresh picks up a NEWLY granted delegation', async () => {
      const grown = {
        ...SESSION,
        accounts: { ...SESSION.accounts, 'acct-new': { name: 'new@unicorncommander.ai' } },
      };
      const fetchSpy = mockJmapFetch([SESSION, grown]);
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));

      await client.listThreads('new@unicorncommander.ai', 'jane@acme.test');
      expect(accountIdOf(fetchSpy, 'Email/query', 0)).toBe('acct-new');
      expect(sessionCalls(fetchSpy)).toHaveLength(2);
    });

    it("the JMAP send fallback (no Postmark) runs under the FROM mailbox's delegated account", async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        const body = JSON.parse(init.body as string);
        if (body.methodCalls.some((c: any[]) => c[0] === 'Identity/get')) {
          return jsonResponse({
            methodResponses: [
              [
                'Identity/get',
                { list: [{ id: 'ident-1', email: 'sales@unicorncommander.ai' }] },
                '0',
              ],
            ],
          });
        }
        if (body.methodCalls.some((c: any[]) => c[0] === 'Mailbox/query')) {
          return jsonResponse({
            methodResponses: [['Mailbox/query', { ids: ['mbx-sent-1'] }, '0']],
          });
        }
        return jsonResponse({
          methodResponses: [
            ['Email/set', { created: { outbound: { id: 'em-1', threadId: 'th-1' } } }, '0'],
            ['EmailSubmission/set', { created: { sub: { id: 'sub-1' } } }, '1'],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED)); // no POSTMARK_SERVER_TOKEN
      const r = await client.send(
        'sales@unicorncommander.ai',
        {
          fromAddress: 'sales@unicorncommander.ai',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
          replyTo: 'sender@outside.test',
          headers: [{ name: 'X-Email-Ops-Rule', value: 'rule-1' }],
        },
        false,
      );
      expect(r).toMatchObject({ accepted: true, lane: 'james', providerMessageId: 'em-1' });
      expect(accountIdOf(fetchSpy, 'Identity/get')).toBe('acct-sales');
      expect(accountIdOf(fetchSpy, 'Email/set')).toBe('acct-sales');
      expect(accountIdOf(fetchSpy, 'EmailSubmission/set')).toBe('acct-sales');
      // The outbound Email/set MUST carry mailboxIds (RFC 8621 — James rejects a
      // create with none); this is the regression guard for the send-lane fix.
      const emailSet = JSON.parse(
        fetchSpy.mock.calls.find(
          ([, i]: any) =>
            i?.body && JSON.parse(i.body).methodCalls.some((c: any[]) => c[0] === 'Email/set'),
        )[1].body,
      ).methodCalls.find((c: any[]) => c[0] === 'Email/set')[1];
      expect(emailSet.create.outbound.mailboxIds).toEqual({ 'mbx-sent-1': true });
      expect(emailSet.create.outbound.replyTo).toEqual([{ email: 'sender@outside.test' }]);
      expect(emailSet.create.outbound['header:X-Email-Ops-Rule:asText']).toBe('rule-1');
    });

    it('DESK-26: a Message-ID header becomes the convenience messageId, never header:Message-ID:asText', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        const body = JSON.parse(init.body as string);
        if (body.methodCalls.some((c: any[]) => c[0] === 'Identity/get')) {
          return jsonResponse({
            methodResponses: [
              [
                'Identity/get',
                { list: [{ id: 'ident-1', email: 'sales@unicorncommander.ai' }] },
                '0',
              ],
            ],
          });
        }
        if (body.methodCalls.some((c: any[]) => c[0] === 'Mailbox/query')) {
          return jsonResponse({
            methodResponses: [['Mailbox/query', { ids: ['mbx-sent-1'] }, '0']],
          });
        }
        return jsonResponse({
          methodResponses: [
            ['Email/set', { created: { outbound: { id: 'em-2', threadId: 'th-2' } } }, '0'],
            ['EmailSubmission/set', { created: { sub: { id: 'sub-2' } } }, '1'],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      for (const name of ['Message-ID', 'message-id']) {
        fetchSpy.mockClear();
        const r = await client.send(
          'sales@unicorncommander.ai',
          {
            fromAddress: 'sales@unicorncommander.ai',
            toAddress: 'jane@acme.test',
            subject: 's',
            body: 'b',
            headers: [
              { name: 'X-UC-Agent-Autoreply', value: '1' },
              { name, value: '<stable-123@example.com>' },
            ],
          },
          false,
        );
        expect(r).toMatchObject({ accepted: true, lane: 'james', providerMessageId: 'em-2' });
        const emailSet = JSON.parse(
          fetchSpy.mock.calls.find(
            ([, i]: any) =>
              i?.body && JSON.parse(i.body).methodCalls.some((c: any[]) => c[0] === 'Email/set'),
          )[1].body,
        ).methodCalls.find((c: any[]) => c[0] === 'Email/set')[1];
        const outbound = emailSet.create.outbound;
        expect(outbound.messageId).toEqual(['stable-123@example.com']);
        expect(Object.keys(outbound).filter((k) => /^header:message-id/i.test(k))).toEqual([]);
        expect(outbound['header:X-UC-Agent-Autoreply:asText']).toBe('1');
      }
    });
  });

  describe('webmail-wave additions', () => {
    const SESSION_WITH_BLOB = {
      ...SESSION,
      downloadUrl: 'https://james.example.test/download/{accountId}/{blobId}/{name}?accept={type}',
      uploadUrl: 'https://james.example.test/upload/{accountId}',
    };

    it('listFolderThreads resolves the role Mailbox, scopes Email/query to it, and maps hasAttachment/unread', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        const body = JSON.parse((init as RequestInit).body as string);
        const methods = body.methodCalls.map((c: any[]) => c[0]);
        if (methods.length === 1 && methods[0] === 'Mailbox/query') {
          return jsonResponse({
            methodResponses: [['Mailbox/query', { ids: ['mbx-archive-1'] }, '0']],
          });
        }
        return jsonResponse({
          methodResponses: [
            ['Email/query', { ids: ['em-1'], total: 1 }, '0'],
            [
              'Email/get',
              {
                list: [
                  {
                    id: 'em-1',
                    blobId: 'raw-em-1',
                    size: 2048,
                    threadId: 'th-1',
                    subject: 'Hi',
                    from: [{ email: 'a@x.test' }],
                    to: [{ email: 'b@x.test' }],
                    receivedAt: '2026-01-01T00:00:00Z',
                    preview: 'hey',
                    keywords: {},
                    mailboxIds: { 'mbx-archive-1': true },
                    hasAttachment: true,
                  },
                ],
              },
              '1',
            ],
            ['Thread/get', { list: [{ id: 'th-1', emailIds: ['em-1'] }] }, '2'],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));

      const result = await client.listFolderThreads('sales@unicorncommander.ai', {
        folder: 'archive',
        limit: 20,
        offset: 0,
        query: 'invoice',
      });

      expect(result.threads).toHaveLength(1);
      expect(result.threads[0]).toMatchObject({ id: 'th-1', unread: true, hasAttachments: true });

      // The role resolved is 'archive' (the folder->role map), and the Email/query
      // filter combines the text search with inMailbox (search-v2 builder) — real filtering.
      const roleCall = JSON.parse(
        fetchSpy.mock.calls.find(([, init]: any) => {
          if (!init?.body) return false;
          const b = JSON.parse(init.body);
          return b.methodCalls.some((c: any[]) => c[0] === 'Mailbox/query');
        })[1].body,
      ).methodCalls.find((c: any[]) => c[0] === 'Mailbox/query')[1];
      expect(roleCall.filter).toEqual({ role: 'archive' });

      const queryCall = JSON.parse(
        fetchSpy.mock.calls.find(([, init]: any) => {
          if (!init?.body) return false;
          const b = JSON.parse(init.body);
          return b.methodCalls.some((c: any[]) => c[0] === 'Email/query');
        })[1].body,
      ).methodCalls.find((c: any[]) => c[0] === 'Email/query')[1];
      expect(queryCall.filter).toEqual({
        operator: 'AND',
        conditions: [{ text: 'invoice' }, { inMailbox: 'mbx-archive-1' }],
      });
      expect(queryCall.position).toBe(0);
      expect(queryCall.limit).toBe(20);
    });

    it('filters collapsed threads by message mailbox membership', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        const body = JSON.parse((init as RequestInit).body as string);
        const methods = body.methodCalls.map((c: any[]) => c[0]);
        if (methods.length === 1 && methods[0] === 'Mailbox/query') {
          return jsonResponse({
            methodResponses: [['Mailbox/query', { ids: ['mbx-inbox-1'] }, '0']],
          });
        }
        if (methods.length === 1 && methods[0] === 'Email/get') {
          return jsonResponse({
            methodResponses: [
              [
                'Email/get',
                {
                  list: [
                    { id: 'sent-1', threadId: 'thread-sent', mailboxIds: { 'mbx-sent-1': true } },
                    {
                      id: 'mixed-inbox-1',
                      threadId: 'thread-mixed',
                      mailboxIds: { 'mbx-inbox-1': true },
                    },
                    {
                      id: 'mixed-sent-1',
                      threadId: 'thread-mixed',
                      mailboxIds: { 'mbx-sent-1': true },
                    },
                  ],
                },
                '0',
              ],
            ],
          });
        }
        return jsonResponse({
          methodResponses: [
            ['Email/query', { ids: ['sent-1', 'mixed-sent-1'], total: 2 }, '0'],
            [
              'Email/get',
              {
                list: [
                  {
                    id: 'sent-1',
                    threadId: 'thread-sent',
                    subject: 'Sent-only',
                    receivedAt: '2026-01-02T00:00:00Z',
                    keywords: { $seen: true },
                    mailboxIds: { 'mbx-sent-1': true },
                  },
                  {
                    id: 'mixed-sent-1',
                    threadId: 'thread-mixed',
                    subject: 'Mixed',
                    receivedAt: '2026-01-01T00:00:00Z',
                    keywords: { $seen: true },
                    mailboxIds: { 'mbx-sent-1': true },
                  },
                ],
              },
              '1',
            ],
            [
              'Thread/get',
              {
                list: [
                  { id: 'thread-sent', emailIds: ['sent-1'] },
                  { id: 'thread-mixed', emailIds: ['mixed-inbox-1', 'mixed-sent-1'] },
                ],
              },
              '2',
            ],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));

      const result = await client.listFolderThreads('desk@example.test', {
        folder: 'inbox',
        limit: 20,
        offset: 0,
      });

      expect(result.threads.map((thread) => thread.id)).toEqual(['thread-mixed']);
    });

    it('pollInbound baselines on the first poll (captures cursor, returns no backlog)', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        const methods = JSON.parse((init as RequestInit).body as string).methodCalls.map(
          (c: any[]) => c[0],
        );
        if (methods.length === 1 && methods[0] === 'Mailbox/query') {
          return jsonResponse({
            methodResponses: [['Mailbox/query', { ids: ['mbx-inbox-1'] }, '0']],
          });
        }
        return jsonResponse({
          methodResponses: [
            ['Email/query', { ids: ['e1'], total: 1 }, '0'],
            [
              'Email/get',
              {
                list: [
                  {
                    id: 'e1',
                    threadId: 'th-1',
                    subject: 'Hello',
                    from: [{ email: 'a@acme.test' }],
                    receivedAt: '2026-02-01T00:00:00Z',
                  },
                ],
              },
              '1',
            ],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      const res = await client.pollInbound('sales@unicorncommander.ai', null);
      expect(res).toEqual({ cursor: '2026-02-01T00:00:00Z', newMessages: [] });
    });

    it('pollInbound baselines an EMPTY inbox to a non-null cursor (so the first arrival is classified)', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        const methods = JSON.parse((init as RequestInit).body as string).methodCalls.map(
          (c: any[]) => c[0],
        );
        if (methods.length === 1 && methods[0] === 'Mailbox/query') {
          return jsonResponse({
            methodResponses: [['Mailbox/query', { ids: ['mbx-inbox-1'] }, '0']],
          });
        }
        return jsonResponse({
          methodResponses: [
            ['Email/query', { ids: [], total: 0 }, '0'],
            ['Email/get', { list: [] }, '1'],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      const res = await client.pollInbound('sales@unicorncommander.ai', null);
      expect(res?.newMessages).toEqual([]);
      expect(res?.cursor).toMatch(/^\d{4}-\d{2}-\d{2}T/); // a real ISO timestamp, not null
    });

    it('pollInbound returns only messages newer than the cursor, oldest-first', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        const methods = JSON.parse((init as RequestInit).body as string).methodCalls.map(
          (c: any[]) => c[0],
        );
        if (methods.length === 1 && methods[0] === 'Mailbox/query') {
          return jsonResponse({
            methodResponses: [['Mailbox/query', { ids: ['mbx-inbox-1'] }, '0']],
          });
        }
        return jsonResponse({
          methodResponses: [
            ['Email/query', { ids: ['e3', 'e2', 'e1'], total: 3 }, '0'],
            [
              'Email/get',
              {
                list: [
                  {
                    id: 'e3',
                    threadId: 'th-3',
                    subject: 'C',
                    from: [{ email: 'c@x.test' }],
                    receivedAt: '2026-02-03T00:00:00Z',
                  },
                  {
                    id: 'e2',
                    threadId: 'th-2',
                    subject: 'B',
                    from: [{ email: 'b@x.test' }],
                    to: [
                      { email: 'sales@unicorncommander.ai' },
                      { email: 'ops+lists@unicorncommander.ai' },
                    ],
                    receivedAt: '2026-02-02T00:00:00Z',
                  },
                  {
                    id: 'e1',
                    threadId: 'th-1',
                    subject: 'A',
                    from: [{ email: 'a@x.test' }],
                    receivedAt: '2026-02-01T00:00:00Z',
                  },
                ],
              },
              '1',
            ],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      const res = await client.pollInbound('sales@unicorncommander.ai', '2026-02-01T00:00:00Z');
      expect(res?.cursor).toBe('2026-02-03T00:00:00Z');
      expect(res?.newMessages.map((m) => m.threadId)).toEqual(['th-2', 'th-3']); // oldest-first, excludes the cursor msg
      expect(res?.newMessages[0]).toEqual({
        threadId: 'th-2',
        messageId: 'e2',
        fromAddress: 'b@x.test',
        // The REAL To header rides along — the rules engine's 'to' conditions
        // match these, never the polled mailbox's own address as a stand-in.
        toAddresses: ['sales@unicorncommander.ai', 'ops+lists@unicorncommander.ai'],
        subject: 'B',
        receivedAt: '2026-02-02T00:00:00Z',
        messageIdHeader: null,
        forwardedFrom: null,
        // Wave 7: no X-UC-Agent-Autoreply header on the fixture → not an
        // agent auto-reply (the runtime's loop guard reads this flag).
        agentAutoreply: false,
      });
      // A message with no To header degrades to an empty list (header unknown).
      expect(res?.newMessages[1]?.toAddresses).toEqual([]);
    });

    it('pollInbound degrades to null when the inbox role has no mailbox', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        return jsonResponse({ methodResponses: [['Mailbox/query', { ids: [] }, '0']] });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      expect(await client.pollInbound('sales@unicorncommander.ai', null)).toBeNull();
    });

    it('search-v2: parses operators (from:/subject:/has:attachment) into the JMAP filter', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        const methods = JSON.parse((init as RequestInit).body as string).methodCalls.map(
          (c: any[]) => c[0],
        );
        if (methods.length === 1 && methods[0] === 'Mailbox/query') {
          return jsonResponse({
            methodResponses: [['Mailbox/query', { ids: ['mbx-inbox-1'] }, '0']],
          });
        }
        return jsonResponse({
          methodResponses: [
            ['Email/query', { ids: [], total: 0 }, '0'],
            ['Email/get', { list: [] }, '1'],
            ['Thread/get', { list: [] }, '2'],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      await client.listFolderThreads('sales@unicorncommander.ai', {
        folder: 'inbox',
        limit: 20,
        offset: 0,
        query: 'from:alice@acme.test has:attachment invoice',
      });
      const queryCall = JSON.parse(
        fetchSpy.mock.calls.find(([, init]: any) => {
          if (!init?.body) return false;
          return JSON.parse(init.body).methodCalls.some((c: any[]) => c[0] === 'Email/query');
        })[1].body,
      ).methodCalls.find((c: any[]) => c[0] === 'Email/query')[1];
      expect(queryCall.filter).toEqual({
        operator: 'AND',
        conditions: [
          { text: 'invoice' },
          { from: 'alice@acme.test' },
          { hasAttachment: true },
          { inMailbox: 'mbx-inbox-1' },
        ],
      });
    });

    it('listFolderThreads degrades to { threads: [] } when the folder role has no Mailbox', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        return jsonResponse({ methodResponses: [['Mailbox/query', { ids: [] }, '0']] });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      const result = await client.listFolderThreads('hq@unicorncommander.ai', {
        folder: 'spam',
        limit: 10,
        offset: 0,
      });
      expect(result).toEqual({ threads: [] });
    });

    it('EO-SILENT-F1: listFolderThreads flags error:true when the JMAP transport fails (never an empty inbox)', async () => {
      // Transport error (fetch rejects) on the Email/query call.
      const downSpy = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        throw new Error('ECONNREFUSED james.example.test');
      });
      global.fetch = downSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      const down = await client.listFolderThreads('hq@unicorncommander.ai', {
        folder: 'inbox',
        limit: 10,
        offset: 0,
      });
      expect(down).toEqual({ threads: [], error: true });

      // HTTP error (500) on the Email/query call is the same outage.
      const httpSpy = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        return jsonResponse({}, false, 500);
      });
      global.fetch = httpSpy as any;
      const client500 = new JamesClient(makeConfig(CONFIGURED));
      const failed = await client500.listFolderThreads('hq@unicorncommander.ai', {
        folder: 'inbox',
        limit: 10,
        offset: 0,
      });
      expect(failed).toEqual({ threads: [], error: true });
    });

    it('getThreadDetail returns raw HTML/text bodies, cc, threading headers, read state, and attachments', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        const body = JSON.parse((init as RequestInit).body as string);
        const methods = body.methodCalls.map((c: any[]) => c[0]);
        if (methods.includes('Thread/get') && !methods.includes('Email/get')) {
          return jsonResponse({
            methodResponses: [['Thread/get', { list: [{ id: 'th-1', emailIds: ['em-1'] }] }, '0']],
          });
        }
        return jsonResponse({
          methodResponses: [
            ['Thread/get', { list: [{ id: 'th-1', emailIds: ['em-1'] }] }, '0'],
            [
              'Email/get',
              {
                list: [
                  {
                    id: 'em-1',
                    blobId: 'raw-em-1',
                    size: 2048,
                    threadId: 'th-1',
                    from: [{ email: 'a@x.test', name: 'A' }],
                    to: [{ email: 'b@x.test' }],
                    cc: [{ email: 'c@x.test' }],
                    subject: 'Hi',
                    receivedAt: '2026-01-01T00:00:00Z',
                    preview: 'hey',
                    keywords: { $seen: true },
                    messageId: ['abc@x.test'],
                    references: ['zzz@x.test'],
                    htmlBody: [{ partId: 'html' }],
                    textBody: [{ partId: 'text' }],
                    bodyValues: { html: { value: '<p>hi</p>' }, text: { value: 'hi' } },
                    'header:List-Unsubscribe:asText': '<https://example.test/unsubscribe>',
                    'header:List-Unsubscribe-Post:asText': 'List-Unsubscribe=One-Click',
                    'header:X-Email-Ops-Forwarded-From:asText': '<source@outside.test>',
                    attachments: [
                      {
                        blobId: 'blob-1',
                        name: 'f.pdf',
                        type: 'application/pdf',
                        size: 123,
                        cid: null,
                      },
                    ],
                  },
                ],
              },
              '1',
            ],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));

      const [detail] = await client.getThreadDetail('hq@unicorncommander.ai', 'th-1');
      expect(detail).toMatchObject({
        id: 'em-1',
        htmlBody: '<p>hi</p>',
        textBody: 'hi',
        messageIdHeader: 'abc@x.test',
        rawBlobId: 'raw-em-1',
        size: 2048,
        references: ['zzz@x.test'],
        headers: {
          'List-Unsubscribe': '<https://example.test/unsubscribe>',
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          'X-Email-Ops-Forwarded-From': '<source@outside.test>',
        },
        isUnread: false,
        cc: [{ address: 'c@x.test', name: null }],
        attachments: [
          { blobId: 'blob-1', name: 'f.pdf', type: 'application/pdf', size: 123, cid: null },
        ],
      });
      const emailGet = fetchSpy.mock.calls
        .filter(([, init]) => Boolean((init as RequestInit | undefined)?.body))
        .map(([, init]) => JSON.parse((init as RequestInit).body as string))
        .flatMap((body) => body.methodCalls as any[])
        .find((call) => call[0] === 'Email/get');
      expect(emailGet[1].properties).toEqual(
        expect.arrayContaining([
          'blobId',
          'size',
          'header:List-Unsubscribe:asText',
          'header:List-Unsubscribe-Post:asText',
          'header:X-Email-Ops-Forwarded-From:asText',
        ]),
      );
    });

    it('serves James numbered DSN parts and surfaces RFC 3464 fields', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        const textUrl = String(url);
        if (textUrl.endsWith('/session')) return jsonResponse(DSN_SESSION);
        if (textUrl.includes('/download/')) {
          if (textUrl.includes(`${DSN_MESSAGE_ID}_3`) || textUrl.includes(`${DSN_MESSAGE_ID}_4`)) {
            return binaryResponse(Buffer.alloc(0), 'application/octet-stream', false, 404);
          }
          if (textUrl.includes(`/${DSN_RAW_BLOB_ID}/`)) {
            return binaryResponse(Buffer.from(DSN_RAW_MESSAGE), 'message/rfc822');
          }
          return binaryResponse(Buffer.alloc(0), 'application/octet-stream', false, 404);
        }
        const calls = JSON.parse(init!.body as string).methodCalls as any[];
        if (calls.some((call) => call[0] === 'Thread/get')) {
          return jsonResponse({
            methodResponses: [
              ['Thread/get', { list: [{ id: DSN_MESSAGE_ID, emailIds: [DSN_MESSAGE_ID] }] }, '0'],
              ['Email/get', { list: [DSN_EMAIL] }, '1'],
            ],
          });
        }
        if (calls.some((call) => call[0] === 'Email/get')) {
          return jsonResponse({ methodResponses: [['Email/get', { list: [DSN_EMAIL] }, '0']] });
        }
        return jsonResponse({ methodResponses: [] });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(
        makeConfig({ JAMES_JMAP_URL: 'https://james.example.net/jmap/' }),
      );

      const [detail] = await client.getThreadDetail('mailbox-555@example.com', DSN_MESSAGE_ID);
      expect(detail.attachments).toEqual(DSN_EMAIL.attachments);
      expect(detail.dsn).toEqual({
        action: 'failed',
        status: '5.1.1',
        diagnostic_code: 'smtp; 550 5.1.1 mailbox unavailable; reference 555-0142',
        final_recipient: 'rfc822; mailbox-555@example.com',
        remote_mta: 'dns; mx.example.net',
        reporting_mta: 'dns; mx.example.net',
      });

      const status = await client.downloadBlob('mailbox-555@example.com', `${DSN_MESSAGE_ID}_3`);
      const original = await client.downloadBlob('mailbox-555@example.com', `${DSN_MESSAGE_ID}_4`);
      expect(status?.data.toString()).toContain('Diagnostic-Code: smtp; 550 5.1.1');
      expect(original?.data.toString()).toContain('Subject: Example delivery attempt');
      expect(
        fetchSpy.mock.calls.filter(([requestUrl]) => String(requestUrl).includes('/download/'))
          .length,
      ).toBeGreaterThanOrEqual(6);
    });

    it('EO-UP-1: refuses an over-cap blob on Content-Length WITHOUT buffering the body', async () => {
      const CAP = 15 * 1024 * 1024;
      let buffered = false;
      const fetchSpy = jest.fn().mockImplementation(async (url: string) => {
        const textUrl = String(url);
        if (textUrl.endsWith('/session')) return jsonResponse(DSN_SESSION);
        if (textUrl.includes('/download/')) {
          return {
            ok: true,
            status: 200,
            headers: {
              get: (name: string) =>
                name.toLowerCase() === 'content-length'
                  ? String(CAP + 1)
                  : name.toLowerCase() === 'content-type'
                    ? 'application/octet-stream'
                    : null,
            },
            arrayBuffer: async () => {
              buffered = true;
              return new ArrayBuffer(CAP + 1);
            },
          } as unknown as Response;
        }
        return jsonResponse({ methodResponses: [] });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(
        makeConfig({ JAMES_JMAP_URL: 'https://james.example.net/jmap/' }),
      );
      const res = await client.downloadBlob('mailbox-555@example.com', 'blob-16m', CAP);
      expect(res?.tooBig).toBe(true);
      expect(res?.size).toBe(CAP + 1);
      expect(res?.data.length).toBe(0);
      expect(buffered).toBe(false);
    });

    it('KIT-138-H1: caps the EXTRACTED part, not the raw MIME parent: small part on a large parent downloads', async () => {
      const CAP = 15 * 1024 * 1024;
      const BIG_MESSAGE_ID = 'msg-big-555';
      const BIG_RAW_BLOB_ID = 'raw-big-555';
      const BOUNDARY = '----=_Part_big_555';
      const pdfPart = Buffer.concat([
        Buffer.from('%PDF-1.4 small fictional pdf\n'),
        Buffer.alloc(1024, 0x25),
      ]);
      const videoPart = Buffer.alloc(16 * 1024 * 1024, 0x41); // 16 MB over the cap
      const bigRaw = [
        'From: sender-big@example.com',
        'To: mailbox-555@example.com',
        'Subject: Big parent',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed;',
        ` boundary="${BOUNDARY}"`,
        '',
        `--${BOUNDARY}`,
        'Content-Type: application/pdf',
        'Content-Transfer-Encoding: 7bit',
        '',
        pdfPart.toString('binary'),
        `--${BOUNDARY}`,
        'Content-Type: video/mp4',
        'Content-Transfer-Encoding: 7bit',
        '',
        videoPart.toString('binary'),
        `--${BOUNDARY}--`,
        '',
      ].join('\r\n');
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        const textUrl = String(url);
        if (textUrl.endsWith('/session')) return jsonResponse(DSN_SESSION);
        if (textUrl.includes('/download/')) {
          if (textUrl.includes(`/${BIG_RAW_BLOB_ID}/`)) {
            return binaryResponse(Buffer.from(bigRaw, 'binary'), 'message/rfc822');
          }
          return binaryResponse(Buffer.alloc(0), 'application/octet-stream', false, 404);
        }
        const calls = JSON.parse(init!.body as string).methodCalls as any[];
        if (calls.some((call) => call[0] === 'Email/get')) {
          return jsonResponse({
            methodResponses: [
              ['Email/get', { list: [{ id: BIG_MESSAGE_ID, blobId: BIG_RAW_BLOB_ID }] }, '0'],
            ],
          });
        }
        return jsonResponse({ methodResponses: [] });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(
        makeConfig({ JAMES_JMAP_URL: 'https://james.example.net/jmap/' }),
      );

      const small = await client.downloadBlob(
        'mailbox-555@example.com',
        `${BIG_MESSAGE_ID}_2`,
        CAP,
      );
      expect(small?.tooBig).toBeUndefined();
      expect(small?.data.length).toBeGreaterThanOrEqual(pdfPart.length);
      expect(small?.data.length).toBeLessThan(2048);
      expect(small?.data.subarray(0, 10).toString()).toBe('%PDF-1.4 s');

      const big = await client.downloadBlob('mailbox-555@example.com', `${BIG_MESSAGE_ID}_3`, CAP);
      expect(big?.tooBig).toBe(true);
      expect(big?.size ?? 0).toBeGreaterThanOrEqual(videoPart.length);
      expect(big?.data.length).toBe(0);
    });

    it('setThreadRead patches $seen on every message in the thread (two-step: resolve ids, then Email/set)', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        const body = JSON.parse((init as RequestInit).body as string);
        const methods = body.methodCalls.map((c: any[]) => c[0]);
        if (methods.includes('Thread/get')) {
          return jsonResponse({
            methodResponses: [
              ['Thread/get', { list: [{ id: 'th-1', emailIds: ['em-1', 'em-2'] }] }, '0'],
            ],
          });
        }
        return jsonResponse({
          methodResponses: [['Email/set', { updated: { 'em-1': null, 'em-2': null } }, '0']],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));

      const ok = await client.setThreadRead('sales@unicorncommander.ai', 'th-1', true);
      expect(ok).toBe(true);

      const setCall = JSON.parse(
        fetchSpy.mock.calls.find(([, init]: any) => {
          if (!init?.body) return false;
          const b = JSON.parse(init.body);
          return b.methodCalls.some((c: any[]) => c[0] === 'Email/set');
        })[1].body,
      ).methodCalls.find((c: any[]) => c[0] === 'Email/set')[1];
      expect(setCall.update).toEqual({
        'em-1': { 'keywords/$seen': true },
        'em-2': { 'keywords/$seen': true },
      });
      expect(setCall.accountId).toBe('acct-sales');
    });

    it('setThreadRead degrades to false when the thread has no messages', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        return jsonResponse({
          methodResponses: [['Thread/get', { list: [{ id: 'th-1', emailIds: [] }] }, '0']],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      expect(await client.setThreadRead('hq@unicorncommander.ai', 'th-1', false)).toBe(false);
    });

    it('getMailboxCounts reads unreadEmails/totalEmails off the role:inbox Mailbox', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        const body = JSON.parse((init as RequestInit).body as string);
        const methods = body.methodCalls.map((c: any[]) => c[0]);
        if (methods.length === 1 && methods[0] === 'Mailbox/query') {
          return jsonResponse({
            methodResponses: [['Mailbox/query', { ids: ['mbx-inbox-1'] }, '0']],
          });
        }
        return jsonResponse({
          methodResponses: [
            ['Mailbox/query', { ids: ['mbx-inbox-1'] }, '0'],
            [
              'Mailbox/get',
              { list: [{ id: 'mbx-inbox-1', role: 'inbox', unreadEmails: 5, totalEmails: 42 }] },
              '1',
            ],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      expect(await client.getMailboxCounts('hq@unicorncommander.ai')).toEqual({
        inboxUnread: 5,
        inboxTotal: 42,
      });
    });

    it('getMailboxCounts degrades to null when there is no inbox Mailbox', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        return jsonResponse({ methodResponses: [['Mailbox/get', { list: [] }, '1']] });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      expect(await client.getMailboxCounts('hq@unicorncommander.ai')).toBeNull();
    });

    it('downloadBlob fetches the session downloadUrl template, scoped to the mailbox account', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION_WITH_BLOB);
        if (String(url).startsWith('https://james.example.test/download/')) {
          return {
            ok: true,
            status: 200,
            headers: { get: (k: string) => (k === 'content-type' ? 'application/pdf' : null) },
            arrayBuffer: async () => new TextEncoder().encode('hello').buffer,
          } as unknown as Response;
        }
        return jsonResponse({ methodResponses: [] });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));

      const result = await client.downloadBlob('sales@unicorncommander.ai', 'blob-1');
      expect(result).not.toBeNull();
      expect(result?.data.toString()).toBe('hello');
      expect(result?.contentType).toBe('application/pdf');

      const downloadCall = fetchSpy.mock.calls.find(([u]: any) =>
        String(u).startsWith('https://james.example.test/download/'),
      );
      expect(downloadCall[0]).toBe(
        'https://james.example.test/download/acct-sales/blob-1/attachment?accept=application%2Foctet-stream',
      );
    });

    it('downloadBlob degrades to null when the engine has no downloadUrl template', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION); // no downloadUrl
        return jsonResponse({ methodResponses: [] });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      expect(await client.downloadBlob('hq@unicorncommander.ai', 'blob-1')).toBeNull();
    });

    it('uploadBlob POSTs the file bytes to the session uploadUrl template and returns { blobId, type, size }', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION_WITH_BLOB);
        if (String(url).startsWith('https://james.example.test/upload/')) {
          expect((init as RequestInit).method).toBe('POST');
          expect((init as RequestInit).headers).toMatchObject({ 'Content-Type': 'text/plain' });
          return jsonResponse({
            accountId: 'acct-sales',
            blobId: 'blob-new',
            type: 'text/plain',
            size: 11,
          });
        }
        return jsonResponse({ methodResponses: [] });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));

      const result = await client.uploadBlob(
        'sales@unicorncommander.ai',
        Buffer.from('hello world'),
        'text/plain',
        'f.txt',
      );
      expect(result).toEqual({ blobId: 'blob-new', type: 'text/plain', size: 11 });

      const uploadCall = fetchSpy.mock.calls.find(([u]: any) =>
        String(u).startsWith('https://james.example.test/upload/'),
      );
      expect(uploadCall[0]).toBe('https://james.example.test/upload/acct-sales');
    });

    it('getMessageHeaders resolves the real Message-ID + References for a reply built from an internal message id', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        return jsonResponse({
          methodResponses: [
            [
              'Email/get',
              {
                list: [{ id: 'em-orig', messageId: ['orig@x.test'], references: ['root@x.test'] }],
              },
              '0',
            ],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      const headers = await client.getMessageHeaders('hq@unicorncommander.ai', 'em-orig');
      expect(headers).toEqual({ messageIdHeader: 'orig@x.test', references: ['root@x.test'] });
    });

    it('getMessageHeaders degrades to null when the message is unknown', async () => {
      const fetchSpy = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        return jsonResponse({ methodResponses: [['Email/get', { list: [] }, '0']] });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      expect(await client.getMessageHeaders('hq@unicorncommander.ai', 'unknown')).toBeNull();
    });

    it('routes an attachment-bearing send via JMAP EmailSubmission even when Postmark IS configured (attachments cannot cross the Postmark lane)', async () => {
      const CONFIGURED_WITH_POSTMARK = { ...CONFIGURED, POSTMARK_SERVER_TOKEN: 'pm-token' };
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        if (String(url).includes('postmarkapp.com')) {
          throw new Error('must not call Postmark for an attachment-bearing send');
        }
        const body = JSON.parse((init as RequestInit).body as string);
        if (body.methodCalls.some((c: any[]) => c[0] === 'Identity/get')) {
          return jsonResponse({
            methodResponses: [
              [
                'Identity/get',
                { list: [{ id: 'ident-1', email: 'sales@unicorncommander.ai' }] },
                '0',
              ],
            ],
          });
        }
        if (body.methodCalls.some((c: any[]) => c[0] === 'Mailbox/query')) {
          return jsonResponse({
            methodResponses: [['Mailbox/query', { ids: ['mbx-sent-1'] }, '0']],
          });
        }
        return jsonResponse({
          methodResponses: [
            ['Email/set', { created: { outbound: { id: 'em-att-1', threadId: 'th-att-1' } } }, '0'],
            ['EmailSubmission/set', { created: { sub: { id: 'sub-1' } } }, '1'],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED_WITH_POSTMARK));

      const r = await client.send(
        'sales@unicorncommander.ai',
        {
          fromAddress: 'sales@unicorncommander.ai',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
          attachments: [{ blobId: 'blob-1', name: 'f.pdf', type: 'application/pdf' }],
        },
        false,
      );
      expect(r).toMatchObject({ accepted: true, lane: 'james', providerMessageId: 'em-att-1' });

      // The Email/set create carried the attachment reference (the JMAP convenience property).
      const emailSetCall = JSON.parse(
        fetchSpy.mock.calls.find(([, i]: any) => {
          if (!i?.body) return false;
          const b = JSON.parse(i.body);
          return b.methodCalls.some((c: any[]) => c[0] === 'Email/set');
        })[1].body,
      ).methodCalls.find((c: any[]) => c[0] === 'Email/set')[1];
      expect(emailSetCall.create.outbound.attachments).toEqual([
        { blobId: 'blob-1', type: 'application/pdf', name: 'f.pdf' },
      ]);
    });

    it('FAILS LOUD on an attachment send when JMAP is unset — never silently drops the file', async () => {
      // JMAP dormant + Postmark configured + attachments present: the Postmark lane
      // cannot carry the blob, so send() must return accepted:false rather than send
      // WITHOUT the attachment (an accepted:true that dropped the file is worse).
      const client = new JamesClient(makeConfig({ POSTMARK_SERVER_TOKEN: 'pm-token' }));
      const r = await client.send(
        'sales@unicorncommander.ai',
        {
          fromAddress: 'sales@unicorncommander.ai',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
          attachments: [{ blobId: 'blob-1', name: 'f.pdf', type: 'application/pdf' }],
        },
        false,
      );
      expect(r.accepted).toBe(false);
      expect(r.reason).toMatch(/attachments require the JMAP lane/i);
    });

    it('ERR-EO-1 (KIT-138-H1): JamesClient refuse reasons never name env vars; detail goes to the log', async () => {
      const dormant = new JamesClient(makeConfig({}));
      const warn = jest.spyOn((dormant as any).logger, 'warn').mockImplementation(() => undefined);
      const nothing = await dormant.send(
        'hq@unicorncommander.ai',
        {
          fromAddress: 'hq@unicorncommander.ai',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
        },
        true,
      );
      expect(nothing.reason).toBe('mail engine not configured — nothing was sent');
      expect(nothing.reason).not.toContain('JAMES_JMAP_URL');
      expect(nothing.reason).not.toContain('POSTMARK_SERVER_TOKEN');
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('JAMES_JMAP_URL');

      const postmarkOnly = new JamesClient(makeConfig({ POSTMARK_SERVER_TOKEN: 'pm-token' }));
      const att = await postmarkOnly.send(
        'hq@unicorncommander.ai',
        {
          fromAddress: 'hq@unicorncommander.ai',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
          attachments: [{ blobId: 'blob-1', name: 'f.pdf', type: 'application/pdf' }],
        },
        false,
      );
      expect(att.accepted).toBe(false);
      expect(att.reason).not.toContain('JAMES_JMAP_URL');
      expect(att.reason).not.toContain('POSTMARK_SERVER_TOKEN');

      const lane = await postmarkOnly.send(
        'hq@unicorncommander.ai',
        {
          fromAddress: 'hq@unicorncommander.ai',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
        },
        false,
      );
      expect(lane.accepted).toBe(false);
      expect(lane.reason).not.toContain('JAMES_JMAP_URL');
      expect(lane.reason).not.toContain('POSTMARK_SERVER_TOKEN');
    });

    it('a plain TRANSACTIONAL send (no attachments) prefers Postmark when configured, carrying cc/bcc/in-reply-to/references', async () => {
      const CONFIGURED_WITH_POSTMARK = { ...CONFIGURED, POSTMARK_SERVER_TOKEN: 'pm-token' };
      let postmarkBody: any = null;
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        if (String(url).includes('postmarkapp.com')) {
          postmarkBody = JSON.parse((init as RequestInit).body as string);
          return jsonResponse({ MessageID: 'pm-123' });
        }
        throw new Error('must not call JMAP for a plain send when Postmark is configured');
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED_WITH_POSTMARK));

      const r = await client.send(
        'sales@unicorncommander.ai',
        {
          fromAddress: 'sales@unicorncommander.ai',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
          cc: ['cc@acme.test'],
          bcc: ['bcc@acme.test'],
          inReplyTo: 'orig@acme.test',
          references: ['orig@acme.test'],
        },
        true,
      );
      expect(r).toMatchObject({ accepted: true, lane: 'postmark', providerMessageId: 'pm-123' });
      expect(postmarkBody).toMatchObject({
        Cc: 'cc@acme.test',
        Bcc: 'bcc@acme.test',
        Headers: [
          { Name: 'In-Reply-To', Value: '<orig@acme.test>' },
          { Name: 'References', Value: '<orig@acme.test>' },
        ],
      });
    });

    it('a Postmark transport failure returns fixed text with no host or IP:port', async () => {
      const CONFIGURED_WITH_POSTMARK = { ...CONFIGURED, POSTMARK_SERVER_TOKEN: 'pm-token' };
      const fetchSpy = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        throw Object.assign(new Error('getaddrinfo ENOTFOUND api.postmarkapp.internal'), {
          code: 'ENOTFOUND',
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED_WITH_POSTMARK));

      const r = await client.send(
        'sales@unicorncommander.ai',
        {
          fromAddress: 'sales@unicorncommander.ai',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
        },
        true,
      );
      expect(r.accepted).toBe(false);
      expect(r.lane).toBe('postmark');
      expect(r.reason).toMatch(/name lookup failed/i);
      expect(r.reason).not.toContain('api.postmarkapp.internal');
      expect(r.reason).not.toContain('ENOTFOUND');
    });

    it('a NON-transactional plain send routes via James even when Postmark IS configured (the sovereign outreach lane never touches Postmark)', async () => {
      const CONFIGURED_WITH_POSTMARK = { ...CONFIGURED, POSTMARK_SERVER_TOKEN: 'pm-token' };
      const fetchSpy = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        if (String(url).includes('postmarkapp.com')) {
          throw new Error('must not call Postmark for a non-transactional send');
        }
        const body = JSON.parse((init as RequestInit).body as string);
        if (body.methodCalls.some((c: any[]) => c[0] === 'Identity/get')) {
          return jsonResponse({
            methodResponses: [
              [
                'Identity/get',
                { list: [{ id: 'ident-1', email: 'sales@unicorncommander.ai' }] },
                '0',
              ],
            ],
          });
        }
        if (body.methodCalls.some((c: any[]) => c[0] === 'Mailbox/query')) {
          return jsonResponse({
            methodResponses: [['Mailbox/query', { ids: ['mbx-sent-1'] }, '0']],
          });
        }
        return jsonResponse({
          methodResponses: [
            [
              'Email/set',
              { created: { outbound: { id: 'em-cold-1', threadId: 'th-cold-1' } } },
              '0',
            ],
            ['EmailSubmission/set', { created: { sub: { id: 'sub-1' } } }, '1'],
          ],
        });
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED_WITH_POSTMARK));
      const r = await client.send(
        'sales@unicorncommander.ai',
        {
          fromAddress: 'sales@unicorncommander.ai',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
        },
        false,
      );
      expect(r).toMatchObject({ accepted: true, lane: 'james', providerMessageId: 'em-cold-1' });
    });

    it('a NON-transactional send FAILS LOUD when JMAP is unset — never falls back to Postmark', async () => {
      // Postmark configured, JMAP dormant, postmark_lane=false: a silent Postmark
      // fallback would put cold mail on the AUP-protected lane — exactly the bug
      // that stranded the 2026-08-25 outreach seed test. Refuse instead.
      const client = new JamesClient(makeConfig({ POSTMARK_SERVER_TOKEN: 'pm-token' }));
      const r = await client.send(
        'sales@unicorncommander.ai',
        {
          fromAddress: 'sales@unicorncommander.ai',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
        },
        false,
      );
      expect(r.accepted).toBe(false);
      expect(r.lane).toBeNull();
      expect(r.reason).toMatch(/james lane required/i);
    });

    it('toAddresses fans out to multiple recipients on BOTH the Postmark and JMAP send lanes', async () => {
      // Postmark lane: To is comma-joined.
      let postmarkBody: any = null;
      const postmarkFetch = jest
        .fn()
        .mockImplementation(async (url: string, init?: RequestInit) => {
          if (String(url).endsWith('/session')) return jsonResponse(SESSION);
          if (String(url).includes('postmarkapp.com')) {
            postmarkBody = JSON.parse((init as RequestInit).body as string);
            return jsonResponse({ MessageID: 'pm-multi' });
          }
          throw new Error('unexpected JMAP call on the Postmark lane');
        });
      global.fetch = postmarkFetch as any;
      const postmarkClient = new JamesClient(
        makeConfig({ ...CONFIGURED, POSTMARK_SERVER_TOKEN: 'pm-token' }),
      );
      await postmarkClient.send(
        'sales@unicorncommander.ai',
        {
          fromAddress: 'sales@unicorncommander.ai',
          toAddress: 'a@acme.test',
          toAddresses: ['a@acme.test', 'b@acme.test'],
          subject: 's',
          body: 'b',
        },
        true,
      );
      expect(postmarkBody.To).toBe('a@acme.test, b@acme.test');

      // JMAP lane (no Postmark): to is a proper array of EmailAddress objects.
      const jmapFetch = jest.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/session')) return jsonResponse(SESSION);
        const body = JSON.parse((init as RequestInit).body as string);
        if (body.methodCalls.some((c: any[]) => c[0] === 'Identity/get')) {
          return jsonResponse({
            methodResponses: [
              [
                'Identity/get',
                { list: [{ id: 'ident-1', email: 'sales@unicorncommander.ai' }] },
                '0',
              ],
            ],
          });
        }
        if (body.methodCalls.some((c: any[]) => c[0] === 'Mailbox/query')) {
          return jsonResponse({
            methodResponses: [['Mailbox/query', { ids: ['mbx-sent-1'] }, '0']],
          });
        }
        return jsonResponse({
          methodResponses: [
            ['Email/set', { created: { outbound: { id: 'em-multi', threadId: 'th-multi' } } }, '0'],
            ['EmailSubmission/set', { created: { sub: { id: 'sub-1' } } }, '1'],
          ],
        });
      });
      global.fetch = jmapFetch as any;
      const jmapClient = new JamesClient(makeConfig(CONFIGURED));
      await jmapClient.send(
        'sales@unicorncommander.ai',
        {
          fromAddress: 'sales@unicorncommander.ai',
          toAddress: 'a@acme.test',
          toAddresses: ['a@acme.test', 'b@acme.test'],
          subject: 's',
          body: 'b',
        },
        false,
      );
      const emailSetCall = JSON.parse(
        jmapFetch.mock.calls.find(([, i]: any) => {
          if (!i?.body) return false;
          const b = JSON.parse(i.body);
          return b.methodCalls.some((c: any[]) => c[0] === 'Email/set');
        })[1].body,
      ).methodCalls.find((c: any[]) => c[0] === 'Email/set')[1];
      expect(emailSetCall.create.outbound.to).toEqual([
        { email: 'a@acme.test' },
        { email: 'b@acme.test' },
      ]);
    });
  });

  describe('EO-SWALLOWED-EMPTY-FIX-1 (E1): listThreads failed reads are null', () => {
    it('a 200 carrying only an error methodResponse is a failed read (null), not []', async () => {
      const fetchSpy = mockJmapFetch([SESSION], {
        methodResponses: [['error', { type: 'server-error' }, 'c1']],
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      await expect(
        client.listThreads('hq@unicorncommander.ai', 'jane@acme.test'),
      ).resolves.toBeNull();
    });

    it('a 200 whose methodResponses carry no Email/get is a failed read (null)', async () => {
      const fetchSpy = mockJmapFetch([SESSION], {
        methodResponses: [['Email/query', { ids: ['e-1'], total: 1 }, '0']],
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      await expect(
        client.listThreads('hq@unicorncommander.ai', 'jane@acme.test'),
      ).resolves.toBeNull();
    });

    it('success path unchanged: a completed Email/get with no matches is []', async () => {
      const fetchSpy = mockJmapFetch([SESSION], {
        methodResponses: [
          ['Email/query', { ids: [], total: 0 }, '0'],
          ['Email/get', { list: [], notFound: [] }, '1'],
          ['Thread/get', { list: [] }, '2'],
        ],
      });
      global.fetch = fetchSpy as any;
      const client = new JamesClient(makeConfig(CONFIGURED));
      await expect(
        client.listThreads('hq@unicorncommander.ai', 'jane@acme.test'),
      ).resolves.toEqual([]);
    });
  });
});
