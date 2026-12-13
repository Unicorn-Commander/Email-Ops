import {
  BadRequestException,
  NotFoundException,
  NotImplementedException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { attachmentDownloadMaxBytes, composeAttachmentPolicy } from '../email/compose-attachments';
import { JamesClient } from '../stalwart/james.client';
import { MessageDisposition, User } from '@prisma/client';
import { WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { EmailService } from '../email/email.service';
import { MailController } from './mail.controller';

/**
 * MailController (webmail wave): prove the new routes delegate with the
 * resolved workspace + acting sub and honor the FE contract semantics —
 * comma-split to_address, q/offset passthrough, bulk succeeded/failed id
 * arrays, blob 404/501 (never 500), and the Content-Disposition headers on
 * the download. Services are mocked (no DB / engine).
 */
describe('MailController (webmail wave)', () => {
  const WS = '0190a000-7e57-7000-8000-0000000000a1';

  function user(): User {
    const u: WithWorkspaceClaim = {
      id: 'local-1',
      email: 'aaron@magicunicorn.tech',
      username: 'aaron',
      firstName: 'Aaron',
      lastName: 'S',
      avatarUrl: null,
      keycloakId: 'kc-aaron',
      passwordHash: null,
      kcRefreshTokenEnc: null,
      kcRefreshUpdatedAt: null,
      isActive: true,
      lastLoginAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      __ucUid: 'kc-aaron',
      __entitlements: [],
      __workspaceClaim: WS,
    };
    return u as User;
  }

  function make(email: Partial<jest.Mocked<EmailService>>) {
    return new MailController(email as unknown as EmailService);
  }

  it('GET :mailboxId/threads passes q + offset (and clamps limit) through to the service', async () => {
    const listMailboxInboxPage = jest.fn().mockResolvedValue({
      threads: [],
      nextPageToken: null,
      hasMore: false,
      pagingMode: 'offset',
      searchSupported: true,
      reason: null,
      status: 'ok',
    });
    const out = await make({ listMailboxInboxPage }).threads(
      WS,
      user(),
      'mb-1',
      '500',
      'archive',
      'invoice',
      '25',
    );
    expect(listMailboxInboxPage).toHaveBeenCalledWith(
      WS,
      'kc-aaron',
      'mb-1',
      200,
      'archive',
      'invoice',
      25,
      null,
    );
    expect(out.status).toBe('ok');
  });

  it.each([
    'engine_not_configured',
    'engine_unreachable',
    'provider_auth_failed',
    'provider_error',
  ] as const)('GET :mailboxId/threads echoes status=%s on an empty list', async (status) => {
    const listMailboxInboxPage = jest.fn().mockResolvedValue({
      threads: [],
      nextPageToken: null,
      hasMore: false,
      pagingMode: 'page_token',
      searchSupported: true,
      reason: null,
      status,
    });
    const out = await make({ listMailboxInboxPage }).threads(WS, user(), 'mb-1');
    expect(out).toMatchObject({ threads: [], count: 0, status });
    expect(JSON.stringify(out)).not.toMatch(/token=|Bearer /i);
  });

  it('EO-SILENT-F1: GET :mailboxId/threads echoes provider_error with stale rows', async () => {
    const listMailboxInboxPage = jest.fn().mockResolvedValue({
      threads: [{ id: 't-mirror' }],
      nextPageToken: null,
      hasMore: false,
      pagingMode: 'offset',
      searchSupported: true,
      reason: null,
      status: 'provider_error',
      liveUnavailable: true,
    });
    const out = await make({ listMailboxInboxPage }).threads(WS, user(), 'mb-1');
    expect(out).toMatchObject({ status: 'provider_error', live_unavailable: true });
  });

  it('EO-SILENT-F1b: a completed read echoes live_unavailable:false', async () => {
    const listMailboxInboxPage = jest.fn().mockResolvedValue({
      threads: [],
      nextPageToken: null,
      hasMore: false,
      pagingMode: 'offset',
      searchSupported: true,
      reason: null,
      status: 'ok',
      liveUnavailable: false,
    });
    const out = await make({ listMailboxInboxPage }).threads(WS, user(), 'mb-1');
    expect(out).toMatchObject({ status: 'ok', live_unavailable: false });
  });

  it('GET threads/aggregate delegates with folder/limit/q/offset and echoes count + status', async () => {
    const listAggregateInboxPage = jest.fn().mockResolvedValue({
      threads: [{ id: 't1', mailbox_id: 'mb-1', mailbox_address: 'hq@x.test' }],
      searchSupported: true,
      hasMore: false,
      status: 'ok',
    });
    const out = await make({ listAggregateInboxPage }).aggregate(WS, user(), '10', 'inbox', 'hello', '0');
    expect(listAggregateInboxPage).toHaveBeenCalledWith(WS, 'kc-aaron', 'inbox', 10, 'hello', 0);
    expect(out.count).toBe(1);
    expect(out.status).toBe('ok');
    expect(out.threads[0]).toMatchObject({ mailbox_id: 'mb-1', mailbox_address: 'hq@x.test' });
  });

  it.each([
    'engine_not_configured',
    'engine_unreachable',
    'provider_auth_failed',
    'provider_error',
  ] as const)('GET threads/aggregate echoes status=%s when every mailbox is unavailable', async (status) => {
    const listAggregateInboxPage = jest.fn().mockResolvedValue({
      threads: [],
      searchSupported: true,
      hasMore: false,
      status,
    });
    const out = await make({ listAggregateInboxPage }).aggregate(WS, user());
    expect(out).toMatchObject({ threads: [], count: 0, status });
  });

  it.each([
    'engine_not_configured',
    'engine_unreachable',
    'provider_auth_failed',
    'provider_error',
  ] as const)('GET :mailboxId/threads/:threadId echoes status=%s', async (status) => {
    const listThreadMessagesPage = jest.fn().mockResolvedValue({ messages: [], status });
    const out = await make({ listThreadMessagesPage }).thread(WS, user(), 'mb-1', 't1');
    expect(out).toEqual({ messages: [], count: 0, status });
  });

  it('GET counts returns { mailboxes } from the service', async () => {
    const getWorkspaceMailCounts = jest.fn().mockResolvedValue([
      { mailbox_id: 'mb-1', address: 'hq@x.test', inbox_unread: 3, inbox_total: 9 },
      { mailbox_id: 'mb-2', address: 'dead@x.test', inbox_unread: 0, inbox_total: 0, error: true },
    ]);
    const out = await make({ getWorkspaceMailCounts }).counts(WS, user());
    expect(getWorkspaceMailCounts).toHaveBeenCalledWith(WS, 'kc-aaron');
    expect(out.mailboxes).toHaveLength(2);
    expect(out.mailboxes[1]).toMatchObject({ error: true, inbox_unread: 0 });
  });

  it('PUT .../read delegates to setThreadReadState', async () => {
    const setThreadReadState = jest.fn().mockResolvedValue({ thread_id: 't1', read: true, updated: true });
    const out = await make({ setThreadReadState }).setRead(WS, user(), 'mb-1', 't1', { read: true });
    expect(setThreadReadState).toHaveBeenCalledWith(WS, 'kc-aaron', 'mb-1', 't1', true);
    expect(out).toEqual({ thread_id: 't1', read: true, updated: true });
  });

  describe('POST threads/bulk', () => {
    it('disposition actions reconcile James per thread (applyThreadDisposition) and return succeeded ids', async () => {
      const applyThreadDisposition = jest
        .fn()
        .mockResolvedValue({ thread_id: 'x', disposition: 'ARCHIVE', moved: true });
      const out = await make({ applyThreadDisposition }).bulk(WS, user(), {
        thread_ids: ['t1', 't2'],
        action: 'archive',
      });
      expect(applyThreadDisposition).toHaveBeenCalledTimes(2);
      expect(applyThreadDisposition).toHaveBeenCalledWith(WS, 'kc-aaron', 't1', MessageDisposition.ARCHIVE);
      expect(out).toEqual({ succeeded: ['t1', 't2'], failed: [] });
    });

    it('one failing thread lands in failed[] without failing the batch', async () => {
      const applyThreadDisposition = jest
        .fn()
        .mockResolvedValueOnce({ thread_id: 't1', disposition: 'TRASH', moved: true })
        .mockRejectedValueOnce(new Error('boom'));
      const out = await make({ applyThreadDisposition }).bulk(WS, user(), {
        thread_ids: ['t1', 't2'],
        action: 'trash',
      });
      expect(out).toEqual({ succeeded: ['t1'], failed: ['t2'] });
    });

    it('read/unread routes through setThreadReadAcrossMailboxes with the right flag', async () => {
      const setThreadReadAcrossMailboxes = jest
        .fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      const out = await make({ setThreadReadAcrossMailboxes }).bulk(WS, user(), {
        thread_ids: ['t1', 't2'],
        action: 'unread',
      });
      expect(setThreadReadAcrossMailboxes).toHaveBeenCalledWith(WS, 'kc-aaron', 't1', false);
      expect(out).toEqual({ succeeded: ['t1'], failed: ['t2'] });
    });

    it('EO-COST-2c: at most 5 provider calls run at once (bounded pool, not 200-way Promise.all)', async () => {
      let inFlight = 0;
      let peak = 0;
      const applyThreadDisposition = jest.fn().mockImplementation(async (_ws, _uid, threadId) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight -= 1;
        return { thread_id: threadId, disposition: MessageDisposition.ARCHIVE, moved: true };
      });
      const ids = Array.from({ length: 25 }, (_, i) => `t${i}`);
      const out = await make({ applyThreadDisposition }).bulk(WS, user(), {
        thread_ids: ids,
        action: 'archive',
      });
      expect(applyThreadDisposition).toHaveBeenCalledTimes(25);
      expect(peak).toBeLessThanOrEqual(5);
      expect(out).toEqual({ succeeded: ids, failed: [] });
    });
  });

  describe('GET .../blobs/:blobId', () => {
    it.each([
      ['CR', 'bad\rname.txt'],
      ['LF', 'bad\nname.txt'],
      ['NUL', 'bad\u0000name.txt'],
      ['an unpaired surrogate', 'bad\ud800name.txt'],
      ['a repeated ?name=', ['a.txt', 'b.txt']],
      ['an object ?name[x]=', { x: 'a.txt' }],
    ])('400s on a name with %s before fetching the blob', async (_label, name) => {
      const downloadAttachment = jest.fn();
      await expect(
        make({ downloadAttachment }).downloadBlob(
          WS,
          user(),
          'mb-1',
          'blob-1',
          fakeRes(),
          name as string,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(downloadAttachment).not.toHaveBeenCalled();
    });
    function fakeRes() {
      return { set: jest.fn(), send: jest.fn() } as any;
    }

    it('404s (never 500) when the blob is unknown or the engine cannot serve it', async () => {
      const downloadAttachment = jest.fn().mockResolvedValue(null);
      await expect(
        make({ downloadAttachment }).downloadBlob(WS, user(), 'mb-1', 'blob-x', fakeRes(), 'f.pdf', 'application/pdf'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('streams the bytes with the STORED part type and a filename Content-Disposition', async () => {
      const data = Buffer.from('PDFDATA');
      const downloadAttachment = jest
        .fn()
        .mockResolvedValue({ data, contentType: 'Application/PDF; name="x"' });
      const res = fakeRes();
      await make({ downloadAttachment }).downloadBlob(WS, user(), 'mb-1', 'blob-1', res, 'report q3.pdf', 'image/png');
      // EO-PATH R2.2 + R4.1: the download carries the SEPARATE download cap
      // (default 50 MiB), never the 10 MiB compose cap.
      expect(downloadAttachment).toHaveBeenCalledWith(
        WS,
        'kc-aaron',
        'mb-1',
        'blob-1',
        attachmentDownloadMaxBytes(),
      );
      expect(attachmentDownloadMaxBytes()).toBeGreaterThan(composeAttachmentPolicy().maxFileBytes);
      expect(res.set).toHaveBeenCalledWith(
        expect.objectContaining({
          'Content-Type': 'application/pdf',
          'Content-Disposition': expect.stringContaining('attachment; filename="report q3.pdf"'),
          'Content-Length': String(data.length),
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': expect.stringMatching(/^sandbox/),
        }),
      );
      expect(res.send).toHaveBeenCalledWith(data);
    });

    // EO-PATH R4.1: the 413 is produced by the REAL client code refusing an
    // over-cap blob on its size metadata (not a hand-mocked tooBig): the
    // controller passes the download cap, JamesClient.downloadBlob refuses,
    // the body is never buffered and no bytes are sent.
    it('413s a real over-cap blob through the real James client and sends no bytes', async () => {
      const prevCap = process.env.EMAIL_OPS_ATTACHMENT_DOWNLOAD_MAX_BYTES;
      const prevFetch = global.fetch;
      process.env.EMAIL_OPS_ATTACHMENT_DOWNLOAD_MAX_BYTES = '1024';
      let buffered = false;
      const session = {
        primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct-a' },
        accounts: { 'acct-a': { name: 'aaron@example.test' } },
        downloadUrl: 'https://james.example.test/download/{accountId}/{blobId}/{name}?accept={type}',
        uploadUrl: 'https://james.example.test/upload/{accountId}/{blobId}/{name}?accept={type}',
      };
      global.fetch = jest.fn().mockImplementation(async (url: string) => {
        const u = String(url);
        if (u.endsWith('/session') || u.includes('/session')) {
          return { ok: true, status: 200, json: async () => session } as unknown as Response;
        }
        if (u.includes('/download/')) {
          return {
            ok: true,
            status: 200,
            headers: {
              get: (n: string) =>
                n.toLowerCase() === 'content-length'
                  ? '1025'
                  : n.toLowerCase() === 'content-type'
                    ? 'application/zip'
                    : null,
            },
            arrayBuffer: async () => {
              buffered = true;
              return new ArrayBuffer(1025);
            },
          } as unknown as Response;
        }
        return { ok: true, status: 200, json: async () => ({ methodResponses: [] }) } as unknown as Response;
      }) as any;
      try {
        const james = new JamesClient({
          get: (k: string) => (k === 'JAMES_JMAP_URL' ? 'https://james.example.test/jmap/' : undefined),
        } as any);
        // The controller's cap must reach the real client: delegate verbatim.
        const downloadAttachment = jest.fn(
          (_ws: string, _uid: string | null, _mb: string, blobId: string, maxBytes?: number) =>
            james.downloadBlob('aaron@example.test', blobId, maxBytes),
        );
        const res = fakeRes();
        await expect(
          make({ downloadAttachment }).downloadBlob(
            WS,
            user(),
            'mb-1',
            'blob-1',
            res,
            'big.zip',
            undefined,
          ),
        ).rejects.toBeInstanceOf(PayloadTooLargeException);
        expect(downloadAttachment).toHaveBeenCalledWith(WS, 'kc-aaron', 'mb-1', 'blob-1', 1024);
        expect(res.send).not.toHaveBeenCalled();
        expect(buffered).toBe(false);
      } finally {
        global.fetch = prevFetch;
        if (prevCap === undefined) delete process.env.EMAIL_OPS_ATTACHMENT_DOWNLOAD_MAX_BYTES;
        else process.env.EMAIL_OPS_ATTACHMENT_DOWNLOAD_MAX_BYTES = prevCap;
      }
    });

    it('EO-PATH R2.2: downloads an 11 MiB received attachment (over the 10 MiB compose cap)', async () => {
      const data = Buffer.alloc(11 * 1024 * 1024, 0x41);
      expect(data.length).toBeGreaterThan(composeAttachmentPolicy().maxFileBytes);
      const downloadAttachment = jest
        .fn()
        .mockResolvedValue({ data, contentType: 'application/zip' });
      const res = fakeRes();
      await make({ downloadAttachment }).downloadBlob(WS, user(), 'mb-1', 'blob-1', res, 'big.zip', undefined);
      // Identity, not deep equality: Jest's diffing of an 11 MiB payload is brutal.
      expect(res.send).toHaveBeenCalledTimes(1);
      expect(res.send.mock.calls[0][0]).toBe(data);
    });

    it('defaults Content-Type to application/octet-stream when the part has no stored type', async () => {
      const downloadAttachment = jest.fn().mockResolvedValue({ data: Buffer.from('x'), contentType: null });
      const res = fakeRes();
      await make({ downloadAttachment }).downloadBlob(WS, user(), 'mb-1', 'blob-1', res, undefined, undefined);
      expect(res.set).toHaveBeenCalledWith(
        expect.objectContaining({
          'Content-Type': 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
        }),
      );
    });

    // EO-UP-1: the client must never choose the response Content-Type.
    it.each([
      ['no stored type', null],
      ['a safe stored type', 'image/png'],
    ])('ignores ?type=text/html (%s): never text/html, always nosniff + sandbox', async (_n, stored) => {
      const downloadAttachment = jest
        .fn()
        .mockResolvedValue({ data: Buffer.from('<script>alert(1)</script>'), contentType: stored });
      const res = fakeRes();
      await make({ downloadAttachment }).downloadBlob(WS, user(), 'mb-1', 'blob-1', res, 'x.html', 'text/html');
      const headers = res.set.mock.calls[0][0];
      expect(headers['Content-Type']).toBe(stored ?? 'application/octet-stream');
      expect(headers['X-Content-Type-Options']).toBe('nosniff');
      expect(headers['Content-Security-Policy']).toBe("sandbox; default-src 'none'");
      expect(headers['Content-Disposition']).toMatch(/^attachment;/);
    });

    it.each(['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/javascript', 'weird'])(
      'serves a stored %s part as application/octet-stream',
      async (stored) => {
        const downloadAttachment = jest
          .fn()
          .mockResolvedValue({ data: Buffer.from('x'), contentType: stored });
        const res = fakeRes();
        await make({ downloadAttachment }).downloadBlob(WS, user(), 'mb-1', 'blob-1', res, 'a', stored);
        expect(res.set.mock.calls[0][0]['Content-Type']).toBe('application/octet-stream');
      },
    );
  });

  describe('POST .../attachments', () => {
    it('hides attachment validation details from the caller', async () => {
      const sentinel = 'secret.example.com.html';
      const controller = make({});
      const warn = jest.spyOn((controller as any).logger, 'warn').mockImplementation(() => undefined);
      const error = await controller.uploadAttachment(WS, user(), 'mb-1', {
        buffer: Buffer.from('bad'), originalname: sentinel,
        mimetype: 'text/html', size: 3,
      }).catch((e: Error) => e);
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      const ref = message.match(/^Invalid attachment\. \(ref ([0-9a-f]{8})\)$/)?.[1];
      expect(ref).toBeDefined();
      expect(message).not.toContain(sentinel);
      expect(warn.mock.calls[0][0]).toContain(ref);
      expect(warn.mock.calls[0][0]).toContain(sentinel);
      warn.mockRestore();
    });
    it('400s without a file part', async () => {
      await expect(make({}).uploadAttachment(WS, user(), 'mb-1', undefined)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('501s (never 500) when the engine cannot accept uploads', async () => {
      const uploadAttachment = jest.fn().mockResolvedValue(null);
      await expect(
        make({ uploadAttachment }).uploadAttachment(WS, user(), 'mb-1', {
          buffer: Buffer.from('x'),
          originalname: 'f.txt',
          mimetype: 'text/plain',
          size: 1,
        }),
      ).rejects.toBeInstanceOf(NotImplementedException);
    });

    it('returns { blob_id, name, type, size } on success', async () => {
      const uploadAttachment = jest
        .fn()
        .mockResolvedValue({ blob_id: 'b1', name: 'f.txt', type: 'text/plain', size: 1 });
      const out = await make({ uploadAttachment }).uploadAttachment(WS, user(), 'mb-1', {
        buffer: Buffer.from('x'),
        originalname: 'f.txt',
        mimetype: 'text/plain',
        size: 1,
      });
      expect(uploadAttachment).toHaveBeenCalledWith(WS, 'kc-aaron', 'mb-1', expect.any(Buffer), 'text/plain', 'f.txt');
      expect(out).toEqual({ blob_id: 'b1', name: 'f.txt', type: 'text/plain', size: 1 });
    });

    it('sanitizes CR/LF and quotes before storing an uploaded filename', async () => {
      const uploadAttachment = jest.fn().mockResolvedValue({ blob_id: 'b1' });
      await make({ uploadAttachment }).uploadAttachment(WS, user(), 'mb-1', {
        buffer: Buffer.from('x'),
        originalname: 'report\r\n"q3".txt',
        mimetype: 'text/plain',
        size: 1,
      });
      const storedName = uploadAttachment.mock.calls[0][5];
      expect(storedName).toBe('report___q3_.txt');
      expect(storedName).not.toMatch(/[\r\n"]/);
    });

    it.each([
      ['../../etc/q3.txt', 'q3.txt'],
      ['C:\\Users\\me\\q3.txt', 'q3.txt'],
      ['q3\u0000.txt', 'q3_.txt'],
      ['  q3.txt  ', 'q3.txt'],
      ['Bericht über.txt', 'Bericht über.txt'],
    ])('stores %j as %j', async (originalname, expected) => {
      const uploadAttachment = jest.fn().mockResolvedValue({ blob_id: 'b1' });
      await make({ uploadAttachment }).uploadAttachment(WS, user(), 'mb-1', {
        buffer: Buffer.from('x'),
        originalname,
        mimetype: 'text/plain',
        size: 1,
      });
      expect(uploadAttachment.mock.calls[0][5]).toBe(expected);
    });

    // EO-UP-1: a matching name and multipart type do not make the bytes a PNG.
    it('400s MZ bytes uploaded as report.png / image/png and stores nothing', async () => {
      const uploadAttachment = jest.fn().mockResolvedValue({ blob_id: 'b1' });
      const mz = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00]);
      await expect(
        make({ uploadAttachment }).uploadAttachment(WS, user(), 'mb-1', {
          buffer: mz,
          originalname: 'report.png',
          mimetype: 'image/png',
          size: mz.length,
        }),
      ).rejects.toThrow(/^Invalid attachment\. \(ref [0-9a-f]{8}\)$/);
      expect(uploadAttachment).not.toHaveBeenCalled();
    });

    it.each([
      [
        'report.png',
        'image/png',
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
          'base64',
        ),
      ],
      ['brief.pdf', 'application/pdf', Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n')],
    ])('stores a real %s upload unchanged', async (originalname, mimetype, buffer) => {
      const uploadAttachment = jest.fn().mockResolvedValue({ blob_id: 'b1' });
      await make({ uploadAttachment }).uploadAttachment(WS, user(), 'mb-1', {
        buffer,
        originalname,
        mimetype,
        size: buffer.length,
      });
      expect(uploadAttachment).toHaveBeenCalledWith(
        WS,
        'kc-aaron',
        'mb-1',
        buffer,
        mimetype,
        originalname,
      );
    });
  });

  describe('POST .../compose', () => {
    it('splits a comma-joined to_address into toAddresses and keeps the first as toAddress', async () => {
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm1' });
      await make({ composeEmail }).compose(WS, user(), 'mb-1', {
        to_address: ' a@acme.test , b@acme.test ',
        subject: 's',
        body: 'b',
      } as never);
      const input = composeEmail.mock.calls[0][2];
      expect(input.toAddress).toBe('a@acme.test');
      expect(input.toAddresses).toEqual(['a@acme.test', 'b@acme.test']);
      expect(input.fromMailboxAccountId).toBe('mb-1');
    });

    it('a single recipient keeps toAddresses undefined (back-compat shape)', async () => {
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm1' });
      await make({ composeEmail }).compose(WS, user(), 'mb-1', {
        to_address: 'a@acme.test',
      } as never);
      const input = composeEmail.mock.calls[0][2];
      expect(input.toAddress).toBe('a@acme.test');
      expect(input.toAddresses).toBeUndefined();
    });

    it('400s on a malformed address in the comma list', async () => {
      await expect(
        make({ composeEmail: jest.fn() }).compose(WS, user(), 'mb-1', {
          to_address: 'a@acme.test, not-an-address',
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('carries cc/bcc/attachments/in_reply_to/references through to ComposeInput', async () => {
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm1' });
      await make({ composeEmail }).compose(WS, user(), 'mb-1', {
        to_address: 'a@acme.test',
        cc: ['c@acme.test'],
        bcc: ['d@acme.test'],
        attachments: [{ blob_id: 'b1', name: 'f.pdf', type: 'application/pdf' }],
        in_reply_to: 'internal-msg-id-1',
        references: ['ref-1'],
      } as never);
      const input = composeEmail.mock.calls[0][2];
      expect(input.cc).toEqual(['c@acme.test']);
      expect(input.bcc).toEqual(['d@acme.test']);
      expect(input.attachments).toEqual([{ blob_id: 'b1', name: 'f.pdf', type: 'application/pdf' }]);
      expect(input.inReplyToMessageId).toBe('internal-msg-id-1');
      expect(input.references).toEqual(['ref-1']);
    });

    it('accepts the camel-case inline and documentId attachment contract', async () => {
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm1' });
      await make({ composeEmail }).compose(WS, user(), 'mb-1', {
        to_address: 'a@acme.test',
        attachments: [
          { filename: 'brief.txt', contentType: 'text/plain', contentBase64: 'SGk=' },
          { documentId: 'doc-1' },
        ],
      } as never);
      expect(composeEmail.mock.calls[0][2].attachments).toEqual([
        { filename: 'brief.txt', contentType: 'text/plain', contentBase64: 'SGk=' },
        { documentId: 'doc-1' },
      ]);
    });

    it('400s when an attachment has neither a documentId nor inline content', async () => {
      await expect(
        make({ composeEmail: jest.fn() }).compose(WS, user(), 'mb-1', {
          to_address: 'a@acme.test',
          attachments: [{ name: 'f.pdf', type: 'application/pdf' }],
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('POST .../drafts', () => {
    it('createDraft carries in_reply_to through to saveOrUpdateDraft as inReplyToMessageId (draft threading)', async () => {
      const saveOrUpdateDraft = jest.fn().mockResolvedValue({ draft_id: 'd1', updated: true });
      await make({ saveOrUpdateDraft }).createDraft(WS, user(), 'mb-1', {
        to_address: 'a@acme.test',
        subject: 'Re: hi',
        body: 'draft body',
        in_reply_to: 'internal-msg-id-1',
      } as never);
      // saveOrUpdateDraft(workspaceId, ucUid, mailboxId, draftId, draftReq)
      const draftReq = saveOrUpdateDraft.mock.calls[0][4];
      expect(draftReq.inReplyToMessageId).toBe('internal-msg-id-1');
    });
  });
});
