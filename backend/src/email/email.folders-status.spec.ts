import { PrismaService } from '../prisma/prisma.service';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { StalwartMailFolder } from '../stalwart/stalwart.types';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { EmailService } from './email.service';

/**
 * EO-SWALLOWED-EMPTY-FIX-1 (F2, unit, hermetic): the folder-list route used to
 * answer 200 { folders: [], count: 0 } on ANY James transport/HTTP failure, so
 * the folder rail and move menu rendered "no folders" as truth during an
 * outage. The service now surfaces `status: engine_unreachable` when the
 * engine read FAILS, while a completed read (including a real empty set and
 * the documented dormant/external paths) stays `ok`.
 *
 * Fictional data only (example.test). No network, no database.
 */

const WS = '00000000-0000-4000-8000-0000000000f2';
const UC_UID = 'uc-uid-folder-rail';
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
  };
  return tx;
}

function folderStub(list: StalwartMailFolder[] | null): StalwartPort {
  return {
    isConfigured: () => true,
    listFolders: async (): Promise<StalwartMailFolder[] | null> => list,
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

describe('EO-SWALLOWED-EMPTY-FIX-1 (F2): folder-list failure is engine_unreachable, not a silent empty rail (unit)', () => {
  it('a FAILED engine read answers engine_unreachable (never ok + [])', async () => {
    const service = buildService(makeTx(), folderStub(null));
    const res = await service.listMailboxFolders(WS, UC_UID, MB_ID);
    expect(res.folders).toEqual([]);
    expect(res.status).toBe('engine_unreachable');
  });

  it('a COMPLETED empty read stays ok with [] (success path unchanged)', async () => {
    const service = buildService(makeTx(), folderStub([]));
    const res = await service.listMailboxFolders(WS, UC_UID, MB_ID);
    expect(res.folders).toEqual([]);
    expect(res.status).toBe('ok');
  });

  it('a COMPLETED populated read stays ok with its folders', async () => {
    const service = buildService(
      makeTx(),
      folderStub([{ id: 'mbx-proj', name: 'Projects', role: null, parentId: null }]),
    );
    const res = await service.listMailboxFolders(WS, UC_UID, MB_ID);
    expect(res.folders.map((f) => f.id)).toEqual(['mbx-proj']);
    expect(res.status).toBe('ok');
  });
});
