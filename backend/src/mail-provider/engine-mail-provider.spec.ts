import { MailboxAccount } from '@prisma/client';
import { ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { KeycloakBrokerService } from '../auth/keycloak-broker.service';
import { ConnectedAccountsEnginePort } from '../connected-accounts/connected-accounts.port';
import { EngineMailProvider } from './engine-mail-provider';

/**
 * EngineMailProvider: prove the external-provider chain (resolve the owning User
 * → KC broker token → credentials → cleaner-engine) maps results to the wire
 * shapes, picks the right alias/credentials per provider, and degrades clean
 * (no owner / no user / no token / dormant engine → [] or accepted:false).
 */
function gmailbox(over: Partial<MailboxAccount> = {}): MailboxAccount {
  return {
    id: 'mb-1',
    workspaceId: 'ws-1',
    emailAddress: 'person84@example.com',
    displayName: 'Me',
    provider: 'gmail',
    ownerKind: 'HUMAN',
    ownerKey: 'kc-sub-1',
    kind: 'gmail',
    ...over,
  } as MailboxAccount;
}

function make(opts: {
  configured?: boolean;
  token?: string | null;
  user?: { keycloakId: string } | null;
  threads?: unknown;
  thread?: unknown;
  send?: unknown;
  draft?: unknown;
  profile?: unknown;
  archive?: unknown;
  trash?: unknown;
  spam?: unknown;
  restore?: unknown;
  readSet?: unknown;
  flagSet?: unknown;
  stats?: unknown;
  attachment?: unknown;
  poll?: unknown;
  /** EO-ERRMASK-P3-1a: force the three-way broker verdict (else derived from token). */
  brokerOutcome?: unknown;
  /** EO-ERRMASK-P3-1a: make the broker token read throw (5xx/network/blip). */
  brokerThrows?: Error;
  /** EO-ERRMASK-P3-1a: make the owning-user Prisma read throw (database blip). */
  prismaThrows?: Error;
}) {
  const broker = {
    getProviderAccessToken: jest.fn().mockResolvedValue(opts.token ?? null),
    getProviderAccessTokenOutcome: opts.brokerThrows
      ? jest.fn().mockRejectedValue(opts.brokerThrows)
      : jest
          .fn()
          .mockResolvedValue(
            opts.brokerOutcome ??
              (opts.token
                ? { status: 'token', token: opts.token }
                : { status: 'not-linked', cause: 'not_linked' }),
          ),
  } as unknown as KeycloakBrokerService;
  const engine = {
    isConfigured: jest.fn().mockReturnValue(opts.configured ?? true),
    getAccountProfile: jest.fn().mockResolvedValue(opts.profile ?? null),
    listMailThreads: jest.fn().mockResolvedValue(opts.threads ?? null),
    getMailThread: jest.fn().mockResolvedValue(opts.thread ?? null),
    sendMail: jest.fn().mockResolvedValue(opts.send ?? null),
    createMailDraft: jest.fn().mockResolvedValue(opts.draft ?? null),
    archiveMailThread: jest.fn().mockResolvedValue(opts.archive ?? null),
    trashMailThread: jest.fn().mockResolvedValue(opts.trash ?? null),
    spamMailThread: jest.fn().mockResolvedValue(opts.spam ?? null),
    restoreMailThreadToInbox: jest.fn().mockResolvedValue(opts.restore ?? null),
    setMailThreadRead: jest.fn().mockResolvedValue(opts.readSet ?? null),
    flagMailThread: jest.fn().mockResolvedValue(opts.flagSet ?? null),
    getInboxStats: jest.fn().mockResolvedValue(opts.stats ?? null),
    getMailAttachment: jest.fn().mockResolvedValue(opts.attachment ?? null),
    pollInbound: jest.fn().mockResolvedValue(opts.poll ?? null),
  } as unknown as ConnectedAccountsEnginePort;
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue(opts.user ?? null),
      findFirst: opts.prismaThrows
        ? jest.fn().mockRejectedValue(opts.prismaThrows)
        : jest.fn().mockResolvedValue(opts.user ?? null),
    },
  } as unknown as PrismaService;
  return { provider: new EngineMailProvider(engine, broker, prisma), broker, engine, prisma };
}

describe('EngineMailProvider', () => {
  it('handles external providers only', () => {
    const { provider } = make({});
    expect(provider.handles({ provider: 'gmail' })).toBe(true);
    expect(provider.handles({ provider: 'microsoft' })).toBe(true);
    expect(provider.handles({ provider: 'stalwart' })).toBe(false);
  });

  it('listInbox: resolves user → google alias → engine, maps threads to ThreadView', async () => {
    const { provider, broker, engine } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      threads: {
        threads: [
          {
            id: 't1',
            subject: 'Hi',
            participants: [{ address: 'a@x.test', name: 'A' }],
            last_message_at: '2026-06-24T00:00:00Z',
            last_snippet: 'hello',
            message_count: 2,
            unread: true,
          },
        ],
      },
    });
    const out = await provider.listInbox(gmailbox(), { folder: 'inbox', limit: 50 });
    expect(broker.getProviderAccessTokenOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ keycloakId: 'kc-sub-1' }),
      'google',
    );
    expect(engine.listMailThreads).toHaveBeenCalledWith(
      'gmail',
      { token: 'gtok' },
      'inbox',
      50,
      null,
      null,
    );
    expect(out.threads).toEqual([
      {
        id: 't1',
        subject: 'Hi',
        message_count: 2,
        unread: true,
        // read-back defaults to unstarred when the engine omits `flagged`
        flagged: false,
        last_message_at: '2026-06-24T00:00:00Z',
        last_snippet: 'hello',
        participants: [{ address: 'a@x.test', name: 'A' }],
      },
    ]);
    expect(out.hasMore).toBe(false);
    expect(out.nextPageToken).toBeNull();
    expect(out.status).toBe('ok');
  });

  it('microsoft uses the microsoft alias + access_token credentials', async () => {
    const { provider, broker, engine } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'mtok',
      threads: { threads: [] },
    });
    await provider.listInbox(gmailbox({ provider: 'microsoft', kind: 'microsoft' }), {
      folder: 'spam',
      limit: 25,
    });
    expect(broker.getProviderAccessTokenOutcome).toHaveBeenCalledWith(
      expect.anything(),
      'microsoft',
    );
    expect(engine.listMailThreads).toHaveBeenCalledWith(
      'microsoft',
      { access_token: 'mtok' },
      'spam',
      25,
      null,
      null,
    );
  });

  it('listInbox maps search operators to Gmail q and threads pageToken honestly', async () => {
    const { provider, engine } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      threads: {
        threads: [
          {
            id: 't2',
            subject: 'Promo',
            participants: [],
            last_message_at: null,
            last_snippet: null,
            message_count: 1,
            unread: false,
          },
        ],
        next_page_token: 'PAGE_2',
        has_more: true,
      },
    });
    const out = await provider.listInbox(gmailbox(), {
      folder: 'inbox',
      limit: 10,
      query: 'from:promo@shop.com has:attachment after:2024-01-01',
      pageToken: 'PAGE_1',
    });
    expect(engine.listMailThreads).toHaveBeenCalledWith(
      'gmail',
      { token: 'gtok' },
      'inbox',
      10,
      'from:promo@shop.com has:attachment after:2024-01-01',
      'PAGE_1',
    );
    expect(out.nextPageToken).toBe('PAGE_2');
    expect(out.hasMore).toBe(true);
    expect(out.threads).toHaveLength(1);
  });

  it('microsoft receives the RAW query (NOT Gmail-mapped) so its own parser can honour or reject it', async () => {
    const { provider, engine } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'mtok',
      threads: { threads: [] },
    });
    await provider.listInbox(gmailbox({ provider: 'microsoft', kind: 'microsoft' }), {
      folder: 'inbox',
      limit: 10,
      query: 'is:flagged',
    });
    // The raw operator query must reach the Microsoft provider untouched — a
    // Gmail-mangled string would stop it raising the honest "not supported".
    expect(engine.listMailThreads).toHaveBeenCalledWith(
      'microsoft',
      { access_token: 'mtok' },
      'inbox',
      10,
      'is:flagged',
      null,
    );
  });

  it('listInbox refuses numeric offset without pageToken (honest no-more-pages)', async () => {
    const { provider, engine } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      threads: { threads: [{ id: 'should-not-return' }] },
    });
    const out = await provider.listInbox(gmailbox(), { folder: 'inbox', limit: 50, offset: 50 });
    expect(engine.listMailThreads).not.toHaveBeenCalled();
    expect(out.threads).toEqual([]);
    expect(out.hasMore).toBe(false);
    expect(out.nextPageToken).toBeNull();
    expect(out.reason).toMatch(/page_token/i);
    expect(out.status).toBe('ok');
  });

  it('listInbox: a truly empty mailbox is status ok (not unavailable)', async () => {
    const { provider } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      threads: { threads: [] },
    });
    const out = await provider.listInbox(gmailbox(), { folder: 'inbox', limit: 50 });
    expect(out).toEqual({
      threads: [],
      nextPageToken: null,
      hasMore: false,
      searchSupported: true,
      reason: null,
      status: 'ok',
    });
  });

  it.each([
    ['engine_not_configured', { configured: false }, 'engine_not_configured'],
    [
      'provider_auth_failed (no owner)',
      { ownerKey: null as string | null },
      'provider_auth_failed',
    ],
    ['provider_auth_failed (no user)', { user: null }, 'provider_auth_failed'],
    [
      'provider_auth_failed (no token)',
      { user: { keycloakId: 'kc-sub-1' }, token: null },
      'provider_auth_failed',
    ],
    [
      'engine_unreachable (null engine result)',
      { user: { keycloakId: 'kc-sub-1' }, token: 'gtok', threads: null },
      'engine_unreachable',
    ],
    [
      'provider_error (engine status)',
      {
        user: { keycloakId: 'kc-sub-1' },
        token: 'gtok',
        threads: { threads: [], status: 'provider_error' },
      },
      'provider_error',
    ],
  ] as const)(
    'listInbox surfaces %s instead of a silent empty mailbox',
    async (_label, opts, status) => {
      const ownerKey =
        'ownerKey' in opts ? (opts as { ownerKey: string | null }).ownerKey : 'kc-sub-1';
      const { provider, engine } = make(opts as Parameters<typeof make>[0]);
      const out = await provider.listInbox(gmailbox({ ownerKey }), { folder: 'inbox', limit: 50 });
      expect(out.threads).toEqual([]);
      expect(out.status).toBe(status);
      expect(JSON.stringify(out)).not.toMatch(/gtok|token=/i);
      if (status === 'engine_not_configured' || status === 'provider_auth_failed') {
        expect(engine.listMailThreads).not.toHaveBeenCalled();
      }
    },
  );

  it('send: maps an accepted engine result; not-connected → accepted:false (engine never called)', async () => {
    const happy = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      send: { accepted: true, provider_message_id: 'pm-1', thread_id: 't9', reason: null },
    });
    const ok = await happy.provider.send(gmailbox(), {
      from: 'person84@example.com',
      to: 'a@y.test',
      toAddresses: ['a@y.test', 'b@y.test'],
      subject: 's',
      body: 'b',
      cc: ['c@y.test'],
      bcc: ['d@y.test'],
      attachments: [
        { filename: 'brief.pdf', mimeType: 'application/pdf', contentBase64: 'JVBERi0xLjQ=' },
      ],
    });
    expect(ok).toEqual({ accepted: true, providerMessageId: 'pm-1', threadId: 't9', reason: null });
    expect(happy.engine.sendMail).toHaveBeenCalledWith(
      'gmail',
      { token: 'gtok' },
      expect.objectContaining({
        to: 'a@y.test',
        toAddresses: ['a@y.test', 'b@y.test'],
        cc: ['c@y.test'],
        bcc: ['d@y.test'],
        attachments: [
          { filename: 'brief.pdf', mimeType: 'application/pdf', contentBase64: 'JVBERi0xLjQ=' },
        ],
      }),
    );

    const draftProvider = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      draft: { created: true, draft_id: 'draft-1', thread_id: null, web_link: null, reason: null },
    });
    await expect(
      draftProvider.provider.createDraft(gmailbox(), {
        from: 'person84@example.com',
        to: 'a@y.test',
        subject: 'draft',
        body: 'b',
        attachments: [
          { filename: 'brief.pdf', mimeType: 'application/pdf', contentBase64: 'JVBERi0xLjQ=' },
        ],
      }),
    ).resolves.toMatchObject({ created: true, draftId: 'draft-1' });
    expect(draftProvider.engine.createMailDraft).toHaveBeenCalledWith(
      'gmail',
      { token: 'gtok' },
      expect.objectContaining({
        attachments: [
          { filename: 'brief.pdf', mimeType: 'application/pdf', contentBase64: 'JVBERi0xLjQ=' },
        ],
      }),
    );

    const notConnected = make({ user: { keycloakId: 'kc-sub-1' }, token: null });
    const res = await notConnected.provider.send(gmailbox(), {
      from: 'person84@example.com',
      to: 'x@y.test',
      subject: 's',
      body: 'b',
    });
    expect(res).toEqual({
      accepted: false,
      providerMessageId: null,
      threadId: null,
      reason: 'account_not_connected',
    });
    expect(notConnected.engine.sendMail).not.toHaveBeenCalled();
  });

  it('send: UNKNOWN_OUTCOME passes through for the unknown-outcome gate; null stays engine_unavailable (EO-ENGINE-UNKNOWN-1)', async () => {
    const req = { from: 'person84@example.com', to: 'x@y.test', subject: 's', body: 'b' };

    // The client's lost-reply verdict: accepted:false typed UNKNOWN_OUTCOME.
    // The provider must NOT downgrade it to the retryable engine_unavailable.
    const unknown = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      send: {
        accepted: false,
        provider_message_id: null,
        thread_id: null,
        reason: 'UNKNOWN_OUTCOME',
      },
    });
    expect(await unknown.provider.send(gmailbox(), req)).toEqual({
      accepted: false,
      providerMessageId: null,
      threadId: null,
      reason: 'UNKNOWN_OUTCOME',
    });

    // null = provably never sent (dormant engine / connect-refused / 4xx):
    // stays the retryable engine_unavailable, never the unknown verdict.
    const unavailable = make({ user: { keycloakId: 'kc-sub-1' }, token: 'gtok', send: null });
    expect(await unavailable.provider.send(gmailbox(), req)).toEqual({
      accepted: false,
      providerMessageId: null,
      threadId: null,
      reason: 'engine_unavailable',
    });
  });

  it('archiveThread: routes through the engine triage verb; ok && moved>0 → true', async () => {
    const { provider, engine } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      archive: { ok: true, moved: 3 },
    });
    expect(await provider.archiveThread(gmailbox(), 't1')).toBe(true);
    expect(engine.archiveMailThread).toHaveBeenCalledWith('gmail', { token: 'gtok' }, 't1');
  });

  it('trashThread: ok && moved>0 → true; not-connected → false without touching the engine', async () => {
    const happy = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      trash: { ok: true, moved: 2 },
    });
    expect(await happy.provider.trashThread(gmailbox(), 't1')).toBe(true);
    expect(happy.engine.trashMailThread).toHaveBeenCalledWith('gmail', { token: 'gtok' }, 't1');

    const notConnected = make({ user: { keycloakId: 'kc-sub-1' }, token: null });
    expect(await notConnected.provider.trashThread(gmailbox(), 't1')).toBe(false);
    expect(notConnected.engine.trashMailThread).not.toHaveBeenCalled();
  });

  it('spamThread: routes through the engine triage verb; ok && moved>0 → true', async () => {
    const { provider, engine } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      spam: { ok: true, moved: 2 },
    });
    expect(await provider.spamThread(gmailbox(), 't1')).toBe(true);
    expect(engine.spamMailThread).toHaveBeenCalledWith('gmail', { token: 'gtok' }, 't1');
  });

  it('restoreThreadToInbox: ok && moved>0 → true; not-connected → false without touching the engine', async () => {
    const happy = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      restore: { ok: true, moved: 2 },
    });
    expect(await happy.provider.restoreThreadToInbox(gmailbox(), 't1')).toBe(true);
    expect(happy.engine.restoreMailThreadToInbox).toHaveBeenCalledWith(
      'gmail',
      { token: 'gtok' },
      't1',
    );

    const notConnected = make({ user: { keycloakId: 'kc-sub-1' }, token: null });
    expect(await notConnected.provider.restoreThreadToInbox(gmailbox(), 't1')).toBe(false);
    expect(notConnected.engine.restoreMailThreadToInbox).not.toHaveBeenCalled();
  });

  it('move verbs: ok:true but moved:0 (unknown/foreign thread id) → false, never a fake move', async () => {
    // The engine answers ok:true, moved:0 for a thread id the provider mailbox
    // doesn't know — the across-mailboxes probe relies on that reading as
    // "did not move" so the loop keeps looking / the caller reports failure.
    const base = { user: { keycloakId: 'kc-sub-1' }, token: 'gtok' };
    expect(
      await make({ ...base, archive: { ok: true, moved: 0 } }).provider.archiveThread(
        gmailbox(),
        't1',
      ),
    ).toBe(false);
    expect(
      await make({ ...base, trash: { ok: true, moved: 0 } }).provider.trashThread(gmailbox(), 't1'),
    ).toBe(false);
    expect(
      await make({ ...base, spam: { ok: true, moved: 0 } }).provider.spamThread(gmailbox(), 't1'),
    ).toBe(false);
    expect(
      await make({ ...base, restore: { ok: true, moved: 0 } }).provider.restoreThreadToInbox(
        gmailbox(),
        't1',
      ),
    ).toBe(false);
  });

  it('setThreadRead: forwards the read flag (microsoft credentials shape) and maps ok', async () => {
    const { provider, engine } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'mtok',
      readSet: { ok: true, moved: 4 },
    });
    expect(
      await provider.setThreadRead(
        gmailbox({ provider: 'microsoft', kind: 'microsoft' }),
        't1',
        false,
      ),
    ).toBe(true);
    expect(engine.setMailThreadRead).toHaveBeenCalledWith(
      'microsoft',
      { access_token: 'mtok' },
      't1',
      false,
    );
  });

  it('triage verbs degrade clean: dormant engine (null) or engine ok:false → false', async () => {
    const base = { user: { keycloakId: 'kc-sub-1' }, token: 'gtok' };
    expect(await make({ ...base, archive: null }).provider.archiveThread(gmailbox(), 't1')).toBe(
      false,
    );
    expect(
      await make({ ...base, trash: { ok: false, moved: 0 } }).provider.trashThread(
        gmailbox(),
        't1',
      ),
    ).toBe(false);
    expect(await make({ ...base, spam: null }).provider.spamThread(gmailbox(), 't1')).toBe(false);
    expect(
      await make({ ...base, restore: { ok: false, moved: 0 } }).provider.restoreThreadToInbox(
        gmailbox(),
        't1',
      ),
    ).toBe(false);
    expect(
      await make({ ...base, readSet: { ok: false, moved: 0 } }).provider.setThreadRead(
        gmailbox(),
        't1',
        true,
      ),
    ).toBe(false);
  });

  it('resolveOwnAddress returns the provider-authoritative address, lowercased', async () => {
    const { provider, engine } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      profile: { email: 'Real.person84@example.com' },
    });
    expect(await provider.resolveOwnAddress('gmail', 'kc-sub-1')).toBe('real.person84@example.com');
    expect(engine.getAccountProfile).toHaveBeenCalledWith('gmail', { token: 'gtok' });
  });

  it('resolveOwnAddress degrades clean: no token / no profile / blank email → null', async () => {
    expect(
      await make({ user: { keycloakId: 'k' }, token: null }).provider.resolveOwnAddress(
        'gmail',
        'k',
      ),
    ).toBeNull();
    expect(
      await make({
        user: { keycloakId: 'k' },
        token: 'gtok',
        profile: null,
      }).provider.resolveOwnAddress('gmail', 'k'),
    ).toBeNull();
    expect(
      await make({
        user: { keycloakId: 'k' },
        token: 'gtok',
        profile: { email: '  ' },
      }).provider.resolveOwnAddress('gmail', 'k'),
    ).toBeNull();
  });

  it('setThreadFlagged: forwards to the engine flag route and maps ok', async () => {
    const { provider, engine } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      flagSet: { ok: true },
    });
    expect(await provider.setThreadFlagged(gmailbox(), 't1', true)).toBe(true);
    expect(engine.flagMailThread).toHaveBeenCalledWith('gmail', { token: 'gtok' }, 't1', true);
  });

  it('setThreadFlagged degrades clean to false when not connected', async () => {
    const { provider } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: null,
      flagSet: { ok: true },
    });
    expect(await provider.setThreadFlagged(gmailbox(), 't1', true)).toBe(false);
  });

  it('listInbox reads flagged back so a starred thread shows starred', async () => {
    const { provider } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      threads: {
        threads: [
          {
            id: 't1',
            subject: 'S',
            participants: [],
            last_message_at: null,
            last_snippet: null,
            message_count: 1,
            unread: false,
            flagged: true,
          },
        ],
      },
    });
    const out = await provider.listInbox(gmailbox(), { folder: 'inbox', limit: 50 });
    expect(out.threads[0].flagged).toBe(true);
  });

  it('getInboxCounts: maps engine stats to inbox unread/total', async () => {
    const { provider } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      stats: { total_messages: 42, unread_count: 7 },
    });
    expect(await provider.getInboxCounts(gmailbox())).toEqual({ inboxUnread: 7, inboxTotal: 42 });
  });

  it('getInboxCounts degrades clean to null (no token / no stats)', async () => {
    expect(
      await make({ user: { keycloakId: 'k' }, token: null }).provider.getInboxCounts(gmailbox()),
    ).toBeNull();
    expect(
      await make({ user: { keycloakId: 'k' }, token: 'gtok', stats: null }).provider.getInboxCounts(
        gmailbox(),
      ),
    ).toBeNull();
  });

  it('listThreadMessages maps attachments to composite blob_ids', async () => {
    const { provider } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      thread: {
        messages: [
          {
            id: 'm1',
            thread_id: 't1',
            from: null,
            to: [],
            subject: 'S',
            sent_at: null,
            preview: 'p',
            direction: 'received',
            attachments: [
              {
                id: 'att9',
                filename: 'doc.pdf',
                mime_type: 'application/pdf',
                size: 1234,
                cid: null,
              },
            ],
          },
        ],
      },
    });
    const out = await provider.listThreadMessages(gmailbox(), 't1');
    expect(out.status).toBe('ok');
    expect(out.messages[0].attachments).toEqual([
      { blob_id: 'm1::att9', name: 'doc.pdf', type: 'application/pdf', size: 1234, cid: null },
    ]);
  });

  it.each([
    ['engine_not_configured', { configured: false }, 'engine_not_configured'],
    [
      'provider_auth_failed',
      { user: { keycloakId: 'kc-sub-1' }, token: null },
      'provider_auth_failed',
    ],
    [
      'engine_unreachable',
      { user: { keycloakId: 'kc-sub-1' }, token: 'gtok', thread: null },
      'engine_unreachable',
    ],
    [
      'provider_error',
      {
        user: { keycloakId: 'kc-sub-1' },
        token: 'gtok',
        thread: { messages: [], status: 'provider_error' },
      },
      'provider_error',
    ],
  ] as const)(
    'listThreadMessages surfaces %s instead of a silent empty thread',
    async (_label, opts, status) => {
      const { provider } = make(opts);
      const out = await provider.listThreadMessages(gmailbox(), 't1');
      expect(out).toEqual({ messages: [], status });
    },
  );

  it('downloadAttachment: decodes engine base64 bytes', async () => {
    const { provider } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      attachment: {
        found: true,
        content_base64: Buffer.from('hello').toString('base64'),
        mime_type: 'text/plain',
        filename: 'a.txt',
      },
    });
    const res = await provider.downloadAttachment(gmailbox(), 'm1', 'att9');
    expect(res?.data.toString('utf8')).toBe('hello');
    expect(res?.contentType).toBe('text/plain');
  });

  it('downloadAttachment degrades clean to null (not found / no token)', async () => {
    expect(
      await make({
        user: { keycloakId: 'k' },
        token: 'gtok',
        attachment: { found: false },
      }).provider.downloadAttachment(gmailbox(), 'm', 'a'),
    ).toBeNull();
    expect(
      await make({ user: { keycloakId: 'k' }, token: null }).provider.downloadAttachment(
        gmailbox(),
        'm',
        'a',
      ),
    ).toBeNull();
  });

  it('pollInbound: maps the engine delta-poll to the InboundPollResult shape', async () => {
    const { provider } = make({
      user: { keycloakId: 'kc-sub-1' },
      token: 'gtok',
      poll: {
        cursor: '2026-08-25T00:00:00Z',
        new_messages: [
          {
            thread_id: 't1',
            from_address: 'a@b.com',
            to_addresses: ['me@x.com'],
            subject: 'hi',
            received_at: '2026-08-24T00:00:00Z',
            agent_autoreply: false,
          },
        ],
      },
    });
    const res = await provider.pollInbound(gmailbox(), '2026-08-23T00:00:00Z');
    expect(res?.cursor).toBe('2026-08-25T00:00:00Z');
    expect(res?.newMessages).toEqual([
      {
        threadId: 't1',
        fromAddress: 'a@b.com',
        toAddresses: ['me@x.com'],
        subject: 'hi',
        receivedAt: '2026-08-24T00:00:00Z',
        agentAutoreply: false,
      },
    ]);
  });

  it('pollInbound answers the typed needs-reconnect verdict when the owner token is gone (EO-REFRESH-RECONNECT-1)', async () => {
    // No broker session (no stored token / the refresh grant was denied): the
    // DEFINITIVE verdict, not a bare null.
    expect(
      await make({ user: { keycloakId: 'k' }, token: null }).provider.pollInbound(gmailbox(), null),
    ).toEqual({ needsReconnect: true, reason: 'not_linked' });
    // The owner lookup found no User row at all.
    expect(await make({ user: null }).provider.pollInbound(gmailbox(), null)).toEqual({
      needsReconnect: true,
      reason: 'no_user',
    });
    // The mailbox carries no owner key to resolve.
    expect(
      await make({ user: { keycloakId: 'k' }, token: null }).provider.pollInbound(
        gmailbox({ ownerKey: null }),
        null,
      ),
    ).toEqual({ needsReconnect: true, reason: 'no_owner' });
    // F3: the broker's not-linked cause is carried through, so the stored
    // reason says what the owner has to do (sign in again vs reconnect).
    expect(
      await make({
        user: { keycloakId: 'k' },
        brokerOutcome: { status: 'not-linked', cause: 'grant_denied' },
      }).provider.pollInbound(gmailbox(), null),
    ).toEqual({ needsReconnect: true, reason: 'grant_denied' });
    expect(
      await make({
        user: { keycloakId: 'k' },
        brokerOutcome: { status: 'not-linked', cause: 'no_session' },
      }).provider.pollInbound(gmailbox(), null),
    ).toEqual({ needsReconnect: true, reason: 'no_session' });
    // A dormant engine (token resolved, engine answered nothing) is still null.
    expect(
      await make({ user: { keycloakId: 'k' }, token: 'gtok', poll: null }).provider.pollInbound(
        gmailbox(),
        null,
      ),
    ).toBeNull();
  });

  // ── EO-ERRMASK-P3-1a: credentialsForUser outage is NOT "not connected" ──
  // A database blip or a broker 5xx/network failure used to collapse into the
  // same null as the genuine not-linked cases, so the mail reader showed a
  // connected mailbox as "not connected". These pin the rethrow (the caller's
  // existing error path turns it into a retryable 503) and that the genuine
  // no-user / not-linked cases stay degrade-clean exactly as before.
  describe('EO-ERRMASK-P3-1a credentialsForUser outage vs not-connected', () => {
    // A representative Prisma engine-unavailable blip (P1001 can't reach the
    // server). Fictional host only - no real address, no credential.
    function dbBlip(): Error {
      return Object.assign(new Error("Can't reach database server at `db.example.com:5432`"), {
        code: 'P1001',
      });
    }

    it('listInbox: a database blip in the owner lookup rethrows as 503, not "not connected"', async () => {
      const { provider, engine } = make({ prismaThrows: dbBlip() });
      await expect(
        provider.listInbox(gmailbox(), { folder: 'inbox', limit: 50 }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(engine.listMailThreads).not.toHaveBeenCalled();
    });

    it('send: a database blip rethrows as 503 instead of account_not_connected (nothing sent)', async () => {
      const { provider, engine } = make({ prismaThrows: dbBlip() });
      await expect(
        provider.send(gmailbox(), {
          from: 'me@example.com',
          to: 'x@example.com',
          subject: 's',
          body: 'b',
        }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(engine.sendMail).not.toHaveBeenCalled();
    });

    it('listInbox: a broker outage verdict rethrows as 503, not provider_auth_failed', async () => {
      const { provider, engine } = make({
        user: { keycloakId: 'kc-sub-1' },
        brokerOutcome: { status: 'unavailable' },
      });
      await expect(
        provider.listInbox(gmailbox(), { folder: 'inbox', limit: 50 }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(engine.listMailThreads).not.toHaveBeenCalled();
    });

    it('listInbox: a broker network/5xx throw rethrows as 503, not provider_auth_failed', async () => {
      const { provider } = make({
        user: { keycloakId: 'kc-sub-1' },
        brokerThrows: Object.assign(new Error('broker socket hang up'), { code: 'ECONNRESET' }),
      });
      await expect(
        provider.listInbox(gmailbox(), { folder: 'inbox', limit: 50 }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('resolveOwnAddress: outage rethrows; genuine no-user / not-linked stay null', async () => {
      await expect(
        make({ prismaThrows: dbBlip() }).provider.resolveOwnAddress('gmail', 'kc-sub-1'),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(
        make({
          user: { keycloakId: 'kc-sub-1' },
          brokerOutcome: { status: 'unavailable' },
        }).provider.resolveOwnAddress('gmail', 'kc-sub-1'),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      // The REAL negatives stay the honest null (the caller falls back).
      expect(await make({ user: null }).provider.resolveOwnAddress('gmail', 'kc-sub-1')).toBeNull();
      expect(
        await make({
          user: { keycloakId: 'kc-sub-1' },
          brokerOutcome: { status: 'not-linked', cause: 'not_linked' },
        }).provider.resolveOwnAddress('gmail', 'kc-sub-1'),
      ).toBeNull();
    });

    it('the genuine not-linked verdict still degrades to provider_auth_failed (unchanged)', async () => {
      const { provider, engine } = make({
        user: { keycloakId: 'kc-sub-1' },
        brokerOutcome: { status: 'not-linked', cause: 'not_linked' },
      });
      const out = await provider.listInbox(gmailbox(), { folder: 'inbox', limit: 50 });
      expect(out.threads).toEqual([]);
      expect(out.status).toBe('provider_auth_failed');
      expect(engine.listMailThreads).not.toHaveBeenCalled();
    });

    it('no ownerKey is still the honest null path (no rethrow, no DB read)', async () => {
      const { provider, prisma } = make({ prismaThrows: dbBlip() });
      const out = await provider.listInbox(gmailbox({ ownerKey: null as unknown as string }), {
        folder: 'inbox',
        limit: 50,
      });
      expect(out.status).toBe('provider_auth_failed');
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
    });

    it('the 503 verdict never echoes credentials or provider error text', async () => {
      const { provider } = make({
        user: { keycloakId: 'kc-sub-1' },
        brokerThrows: new Error('upstream said token=gtok-secret'),
      });
      const err = await provider
        .listInbox(gmailbox(), { folder: 'inbox', limit: 50 })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(JSON.stringify((err as ServiceUnavailableException).getResponse())).not.toMatch(
        /gtok-secret|token=/i,
      );
    });
  });
});
