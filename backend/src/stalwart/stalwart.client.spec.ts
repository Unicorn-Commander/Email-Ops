import { ConfigService } from '@nestjs/config';
import { StalwartClient } from './stalwart.client';

/**
 * StalwartClient is the degrade-clean mail-engine adapter. The load-bearing
 * guarantee: with the STALWART_* config unset, it is fully dormant — reads
 * return [] and sends return accepted:false (lane=null) WITHOUT any network
 * call, and nothing throws. When configured, the read path hits JMAP and the
 * transactional send routes Postmark.
 */
function makeConfig(env: Record<string, string | undefined>): ConfigService {
  return { get: (k: string) => env[k] } as unknown as ConfigService;
}

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as unknown as Response;
}

describe('StalwartClient', () => {
  it.each([
    ['explicit rejection', { notCreated: { sub: { type: 'forbidden' } } }, 'stalwart submission explicitly rejected'],
    ['submission accepted without Email id', { created: { sub: { id: 'submission-1' } } }, 'UNKNOWN_OUTCOME'],
  ])('%s is classified before a scheduler retry', async (_label, submission, reason) => {
    const client = new StalwartClient(makeConfig({ STALWART_JMAP_URL: 'https://mail.example.com/jmap' }));
    jest.spyOn(client as any, 'jmap').mockResolvedValue([
      ['Email/set', { created: {} }, '0'],
      ['EmailSubmission/set', submission, '1'],
    ]);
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

  describe('degrade-clean: STALWART_* unset (dormant)', () => {
    const client = new StalwartClient(makeConfig({}));

    it('isConfigured() is false', () => {
      expect(client.isConfigured()).toBe(false);
    });

    it('listThreads / listMessages return [] WITHOUT any fetch', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as any;
      await expect(client.listThreads('desk@x.test', 'jane@acme.test')).resolves.toEqual([]);
      await expect(client.listMessages('desk@x.test', 'thread-1')).resolves.toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('send returns accepted:false (lane=null) WITHOUT any fetch', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as any;
      const r = await client.send(
        'desk@x.test',
        { fromAddress: 'desk@x.test', toAddress: 'jane@acme.test', subject: 's', body: 'b' },
        true,
      );
      expect(r.accepted).toBe(false);
      expect(r.lane).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('ERR-EO-1: the unconfigured reason never names env vars (detail goes to the log)', async () => {
      const warn = jest.spyOn((client as any).logger, 'warn').mockImplementation(() => undefined);
      const r = await client.send(
        'desk@x.test',
        { fromAddress: 'desk@x.test', toAddress: 'jane@acme.test', subject: 's', body: 'b' },
        true,
      );
      expect(r.accepted).toBe(false);
      // The approver-facing reason is a fixed category with no env-var names.
      expect(r.reason).toBe('mail engine not configured — nothing was sent');
      expect(r.reason).not.toMatch(/STALWART|POSTMARK|_TOKEN|env/i);
      // The operational detail (env-var names) is logged, never returned.
      const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('STALWART_*');
      expect(logged).toContain('POSTMARK_SERVER_TOKEN');
    });
  });

  describe('webmail-wave additions: NOT SUPPORTED on the legacy engine (degrade-clean, never throw)', () => {
    const client = new StalwartClient(makeConfig({}));

    it('listFolderThreads / getThreadDetail / setThreadRead / getMailboxCounts / downloadBlob / uploadBlob all degrade clean WITHOUT any fetch', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as any;
      await expect(
        client.listFolderThreads('desk@x.test', { folder: 'inbox', limit: 10, offset: 0 }),
      ).resolves.toEqual({
        threads: [],
      });
      await expect(client.getThreadDetail('desk@x.test', 'thread-1')).resolves.toEqual([]);
      await expect(client.setThreadRead('desk@x.test', 'thread-1', true)).resolves.toBe(false);
      await expect(client.getMailboxCounts('desk@x.test')).resolves.toBeNull();
      await expect(client.downloadBlob('desk@x.test', 'blob-1')).resolves.toBeNull();
      await expect(
        client.uploadBlob('desk@x.test', Buffer.from('x'), 'text/plain', 'f.txt'),
      ).resolves.toBeNull();
      await expect(client.getMessageHeaders('desk@x.test', 'msg-1')).resolves.toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('configured: JMAP read + Postmark transactional send', () => {
    const CONFIGURED = {
      STALWART_JMAP_URL: 'https://mail.example.test/jmap/',
      STALWART_JMAP_TOKEN: 'jmap-token',
      POSTMARK_SERVER_TOKEN: 'pm-token',
    };

    it('isConfigured() is true', () => {
      expect(new StalwartClient(makeConfig(CONFIGURED)).isConfigured()).toBe(true);
    });

    it('listThreads posts JMAP and maps the threads projection', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(
        jsonResponse({
          methodResponses: [
            [
              'Email/query',
              {
                threads: [
                  {
                    id: 'thread-1',
                    subject: 'Proposal',
                    messageCount: 2,
                    unread: true,
                    lastMessageAt: '2026-06-02T10:00:00Z',
                    lastSnippet: 'hi',
                    participants: [{ email: 'jane@acme.test', name: 'Jane' }],
                  },
                ],
              },
              '0',
            ],
          ],
        }),
      );
      global.fetch = fetchSpy as any;
      const client = new StalwartClient(makeConfig(CONFIGURED));
      const threads = await client.listThreads('desk@x.test', 'jane@acme.test');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe('https://mail.example.test/jmap');
      expect(init.headers['Authorization']).toBe('Bearer jmap-token');
      expect(threads[0]).toMatchObject({
        id: 'thread-1',
        subject: 'Proposal',
        messageCount: 2,
        unread: true,
      });
      expect(threads[0].participants).toEqual([{ address: 'jane@acme.test', name: 'Jane' }]);
    });

    it('transactional send routes to the Postmark API and maps the MessageID', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(jsonResponse({ MessageID: 'pm-123' }));
      global.fetch = fetchSpy as any;
      const client = new StalwartClient(makeConfig(CONFIGURED));
      const r = await client.send(
        'desk@x.test',
        {
          fromAddress: 'desk@x.test',
          fromName: 'Desk',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
        },
        true,
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy.mock.calls[0][0]).toBe('https://api.postmarkapp.com/email');
      expect(fetchSpy.mock.calls[0][1].headers['X-Postmark-Server-Token']).toBe('pm-token');
      expect(r).toMatchObject({ accepted: true, lane: 'postmark', providerMessageId: 'pm-123' });
    });

    it('includes inline attachments in the Postmark provider message', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(jsonResponse({ MessageID: 'pm-attached' }));
      global.fetch = fetchSpy as any;
      const client = new StalwartClient(makeConfig(CONFIGURED));
      await expect(
        client.send(
          'desk@x.test',
          {
            fromAddress: 'desk@x.test',
            toAddress: 'jane@acme.test',
            subject: 'with file',
            body: 'see attached',
            attachments: [
              { name: 'brief.pdf', type: 'application/pdf', contentBase64: 'JVBERi0xLjQ=' },
            ],
          },
          true,
        ),
      ).resolves.toMatchObject({ accepted: true, lane: 'postmark' });
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body as string);
      expect(body.Attachments).toEqual([
        { Name: 'brief.pdf', Content: 'JVBERi0xLjQ=', ContentType: 'application/pdf' },
      ]);
    });

    it('refuses an attachment form the legacy lane cannot carry', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as any;
      const client = new StalwartClient(makeConfig(CONFIGURED));
      const result = await client.send(
        'desk@x.test',
        {
          fromAddress: 'desk@x.test',
          toAddress: 'jane@acme.test',
          subject: 'missing blob',
          body: 'b',
          attachments: [{ blobId: 'doc-1', name: 'brief.pdf', type: 'application/pdf' }],
        },
        true,
      );
      expect(result).toMatchObject({ accepted: false, lane: null });
      expect(result.reason).toMatch(/cannot carry/i);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('reads never throw on a transport error: failed listThreads is null (F5), listMessages []', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as any;
      const client = new StalwartClient(makeConfig(CONFIGURED));
      // EO-SWALLOWED-EMPTY-FIX-1 (F5): a FAILED contact-thread read is null,
      // not a silent [] (an outage is not "no threads with this contact").
      await expect(client.listThreads('m', 'a')).resolves.toBeNull();
      await expect(client.listMessages('m', 't')).resolves.toEqual([]);
    });

    it('EO-SWALLOWED-EMPTY-FIX-1 (E1): a 200 carrying only an error methodResponse is a failed read (null), not []', async () => {
      global.fetch = jest.fn().mockResolvedValue(
        jsonResponse({ methodResponses: [['error', { type: 'server-error' }, '0']] }),
      ) as any;
      const client = new StalwartClient(makeConfig(CONFIGURED));
      await expect(client.listThreads('m', 'a')).resolves.toBeNull();
    });

    it('EO-SWALLOWED-EMPTY-FIX-1 (E1): success path unchanged - a completed Email/query with zero threads is []', async () => {
      global.fetch = jest.fn().mockResolvedValue(
        jsonResponse({ methodResponses: [['Email/query', { threads: [] }, '0']] }),
      ) as any;
      const client = new StalwartClient(makeConfig(CONFIGURED));
      await expect(client.listThreads('m', 'a')).resolves.toEqual([]);
    });

    it('a Postmark transport failure returns fixed text with no host or IP:port', async () => {
      global.fetch = jest.fn().mockRejectedValue(
        Object.assign(new Error('getaddrinfo ENOTFOUND api.postmarkapp.internal'), {
          code: 'ENOTFOUND',
        }),
      ) as any;
      const client = new StalwartClient(makeConfig(CONFIGURED));
      const r = await client.send(
        'desk@x.test',
        {
          fromAddress: 'desk@x.test',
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

    it('a Postmark connection refusal returns the refused category without the target address', async () => {
      global.fetch = jest.fn().mockRejectedValue(
        Object.assign(new Error('connect ECONNREFUSED 10.4.0.11:443'), { code: 'ECONNREFUSED' }),
      ) as any;
      const client = new StalwartClient(makeConfig(CONFIGURED));
      const r = await client.send(
        'desk@x.test',
        {
          fromAddress: 'desk@x.test',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
        },
        true,
      );
      expect(r.accepted).toBe(false);
      expect(r.reason).toMatch(/refused/i);
      expect(r.reason).not.toContain('10.4.0.11');
    });

    it('DESK-26: a Message-ID header becomes the convenience messageId, never header:Message-ID:asText', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(
        jsonResponse({
          methodResponses: [
            ['Email/set', { created: { outbound: { id: 'em-1', threadId: 'th-1' } } }, '0'],
            ['EmailSubmission/set', { created: { sub: { id: 'sub-1' } } }, '1'],
          ],
        }),
      );
      global.fetch = fetchSpy as any;
      const client = new StalwartClient(makeConfig(CONFIGURED));
      const r = await client.send(
        'desk@x.test',
        {
          fromAddress: 'desk@x.test',
          toAddress: 'jane@acme.test',
          subject: 's',
          body: 'b',
          headers: [
            { name: 'Message-ID', value: '<stable-123@example.com>' },
            { name: 'X-UC-Agent-Autoreply', value: '1' },
          ],
        },
        false,
      );
      expect(r).toMatchObject({ accepted: true, lane: 'stalwart', providerMessageId: 'em-1' });
      const emailSet = JSON.parse(fetchSpy.mock.calls[0][1].body as string).methodCalls.find(
        (c: any[]) => c[0] === 'Email/set',
      )[1];
      const outbound = emailSet.create.outbound;
      expect(outbound.messageId).toEqual(['stable-123@example.com']);
      expect(Object.keys(outbound).filter((k) => /^header:message-id/i.test(k))).toEqual([]);
      expect(outbound['header:X-UC-Agent-Autoreply:asText']).toBe('1');
    });
  });
});
