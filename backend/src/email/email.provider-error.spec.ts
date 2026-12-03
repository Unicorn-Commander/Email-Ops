import { PrismaService } from '../prisma/prisma.service';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { StalwartFolderQuery, StalwartFolderThreadsResult } from '../stalwart/stalwart.types';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { EmailService } from './email.service';

/**
 * EO-SILENT-F1 (unit, hermetic): a mail-engine OUTAGE must never read as an
 * up-to-date empty inbox.
 *
 * JamesClient.jmap() returns null on ANY transport/HTTP/parse failure, and
 * listFolderThreads now flags that with `error: true` (an empty threads list
 * from a FAILED call is an outage, not an empty folder). EmailService must turn
 * that into status `provider_error` exactly like EngineMailProvider.listInbox
 * does (status only when there are no threads to show; mirror rows keep
 * serving when they merged). A COMPLETED read of an empty folder stays `ok`
 * with [].
 *
 * EO-SILENT-F1b (send-back): a merged non-empty page during an outage is still
 * `ok` (the enum is untouched) but the page carries the additive boolean
 * `live_unavailable: true` whenever the live read FAILED, whatever the thread
 * count — a stale mirror page must never read as an up-to-date inbox.
 *
 * Fictional data only (example.test). No network, no database.
 */

const WS = '00000000-0000-4000-8000-00000000000f';
const UC_UID = 'uc-uid-inbox-reader';
const MB_ID = 'mb-sovereign-1';
const ADDR = 'desk@example.test';

const mailbox = {
  id: MB_ID,
  workspaceId: WS,
  emailAddress: ADDR,
  displayName: 'Fictional Desk',
  ownerKind: 'SHARED',
  ownerKey: null,
  provider: 'jmap',
  isDefault: true,
  active: true,
};

/** A SoR mirror row (received message) so the local merge has something. */
function mirrorMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg-mirror-1',
    workspaceId: WS,
    threadId: 'thr-mirror-1',
    mailboxAccountId: MB_ID,
    fromAddress: 'sender@example.test',
    toAddress: ADDR,
    subject: 'Mirror row',
    body: 'mirror body',
    preview: 'mirror preview',
    direction: 'RECEIVED',
    status: 'RECEIVED',
    sentAt: new Date('2026-01-02T00:00:00.000Z'),
    createdAt: new Date('2026-01-02T00:00:00.000Z'),
    ...overrides,
  };
}

function makeTx(messages: Record<string, unknown>[]) {
  const tx: any = {
    user: { findFirst: jest.fn().mockResolvedValue(null) },
    membership: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    mailboxGrant: { findMany: jest.fn().mockResolvedValue([]) },
    mailboxAccount: {
      findMany: jest.fn().mockResolvedValue([mailbox]),
      findFirst: jest.fn().mockResolvedValue(mailbox),
    },
    emailMessage: { findMany: jest.fn().mockResolvedValue(messages) },
    threadDisposition: { findMany: jest.fn().mockResolvedValue([]) },
  };
  return tx;
}

/** A fake engine whose folder read answers with a canned result. */
function cannedStalwart(result: StalwartFolderThreadsResult): StalwartPort {
  return {
    isConfigured: () => true,
    listFolderThreads: async (
      _mailbox: string,
      _query: StalwartFolderQuery,
    ): Promise<StalwartFolderThreadsResult> => result,
  } as unknown as StalwartPort;
}

function buildService(tx: any, stalwart: StalwartPort): EmailService {
  const prisma = {
    withWorkspace: jest.fn(
      (_ws: string, _uid: string | null, fn: (t: unknown) => unknown) => Promise.resolve(fn(tx)),
    ),
  } as unknown as PrismaService;
  const provider = { handles: () => false } as unknown as MailProviderPort;
  const connected = {} as unknown as ConnectedAccountsService;
  return new EmailService(prisma, stalwart, connected, provider);
}

describe('EO-SILENT-F1: a JMAP engine outage is provider_error, not an empty inbox (unit)', () => {
  it('a failed live read with no mirror rows answers provider_error (never ok + [])', async () => {
    const service = buildService(makeTx([]), cannedStalwart({ threads: [], error: true }));
    const page = await service.listMailboxInboxPage(WS, UC_UID, MB_ID);
    expect(page.threads).toEqual([]);
    expect(page.status).toBe('provider_error');
    expect(page.liveUnavailable).toBe(true);
  });

  it('a COMPLETED read of an empty folder stays ok with [] and no live_unavailable', async () => {
    const service = buildService(makeTx([]), cannedStalwart({ threads: [] }));
    const page = await service.listMailboxInboxPage(WS, UC_UID, MB_ID);
    expect(page.threads).toEqual([]);
    expect(page.status).toBe('ok');
    expect(page.liveUnavailable).toBe(false);
  });

  it('EO-SILENT-F1b: mirror rows served through an outage stay ok BUT flag live_unavailable', async () => {
    const service = buildService(
      makeTx([mirrorMessage()]),
      cannedStalwart({ threads: [], error: true }),
    );
    const page = await service.listMailboxInboxPage(WS, UC_UID, MB_ID);
    expect(page.threads.map((t) => t.id)).toEqual(['thr-mirror-1']);
    expect(page.status).toBe('ok');
    expect(page.liveUnavailable).toBe(true);
  });

  it('live threads from a partially-failed read still render (status ok)', async () => {
    const service = buildService(
      makeTx([]),
      cannedStalwart({
        error: true,
        threads: [
          {
            id: 'thr-live-1',
            subject: 'Live thread',
            messageCount: 1,
            unread: false,
            lastMessageAt: '2026-01-03T00:00:00.000Z',
            lastSnippet: 'hi',
            participants: [{ address: 'sender@example.test', name: null }],
          },
        ],
      }),
    );
    const page = await service.listMailboxInboxPage(WS, UC_UID, MB_ID);
    expect(page.threads.map((t) => t.id)).toEqual(['thr-live-1']);
    expect(page.status).toBe('ok');
    expect(page.liveUnavailable).toBe(true);
  });
});
