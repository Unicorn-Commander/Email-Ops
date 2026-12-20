import { PrismaService } from '../prisma/prisma.service';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { StalwartFolderQuery, StalwartFolderThreadsResult } from '../stalwart/stalwart.types';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { EmailService } from './email.service';

/**
 * EO-SWALLOWED-EMPTY-FIX-1 (F3, unit, hermetic): the custom-folder threads
 * route used to DISCARD the EO-SILENT-F1 `error` flag the James client already
 * sets, answering 200 { threads: [], count: 0 } for a failed JMAP read — an
 * outage indistinguishable from an empty folder. The service now propagates it
 * as `status: provider_error`, exactly like the fixed role-folder sibling.
 *
 * Fictional data only (example.test). No network, no database.
 */

const WS = '00000000-0000-4000-8000-0000000000f3';
const UC_UID = 'uc-uid-custom-folder';
const MB_ID = 'mb-sovereign-1';
const ADDR = 'desk@example.test';
const FOLDER_ID = 'mbx-projects';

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

function makeTx() {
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
    threadDisposition: { findMany: jest.fn().mockResolvedValue([]) },
  };
  return tx;
}

/** A fake engine whose custom-folder read answers with a canned result. */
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

describe('EO-SWALLOWED-EMPTY-FIX-1 (F3): custom-folder threads propagate the live read status (unit)', () => {
  it('a failed live JMAP read answers provider_error, never a bare ok + []', async () => {
    const service = buildService(makeTx(), cannedStalwart({ threads: [], error: true }));
    const page = await service.listCustomFolderThreads(WS, UC_UID, MB_ID, FOLDER_ID, 50, null, 0);
    expect(page.threads).toEqual([]);
    expect(page.status).toBe('provider_error');
  });

  it('a COMPLETED empty folder read stays ok with [] (success path unchanged)', async () => {
    const service = buildService(makeTx(), cannedStalwart({ threads: [] }));
    const page = await service.listCustomFolderThreads(WS, UC_UID, MB_ID, FOLDER_ID, 50, null, 0);
    expect(page.threads).toEqual([]);
    expect(page.status).toBe('ok');
  });

  it('a COMPLETED populated read stays ok with its threads', async () => {
    const service = buildService(
      makeTx(),
      cannedStalwart({
        threads: [
          {
            id: 'th-1',
            subject: 'Quarterly plan',
            messageCount: 2,
            unread: false,
            flagged: false,
            lastMessageAt: '2026-07-17T00:00:00Z',
            lastSnippet: 'plan',
            participants: [{ address: 'a@example.test', name: null }],
            hasAttachments: false,
          },
        ],
      }),
    );
    const page = await service.listCustomFolderThreads(WS, UC_UID, MB_ID, FOLDER_ID, 50, null, 0);
    expect(page.threads.map((t) => t.id)).toEqual(['th-1']);
    expect(page.status).toBe('ok');
  });
});
