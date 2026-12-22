import { PrismaService } from '../prisma/prisma.service';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { StalwartThread } from '../stalwart/stalwart.types';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { EmailService } from './email.service';
import { EmailOpsTools } from '../mcp/mcp.tools';
import { MembershipService } from '../common/workspace/membership.service';

/**
 * EO-SWALLOWED-EMPTY-FIX-1 (F5, unit, hermetic): the MCP tool
 * list_threads_with_contact merged the live JMAP threads with the workspace's
 * own SoR rows and swallowed ANY engine failure into [] — so during a James
 * outage the agent got a 200 whose list was silently missing every
 * engine-held thread. The service now reports engineUnavailable and the MCP
 * tool answer carries engine_unavailable:true; the success shape is unchanged.
 *
 * Fictional data only (example.test). No network, no database.
 */

const WS = '00000000-0000-4000-8000-0000000000f5';
const UC_UID = 'uc-uid-mcp-360';
const MB_ID = 'mb-sovereign-1';
const ADDR = 'desk@example.test';
const CONTACT = 'contact-1';
const FRIEND = 'friend@example.test';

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

/** One workspace SoR (outbound) row so the merged list is never trivially empty. */
function sorMessage() {
  return {
    id: 'msg-sor-1',
    workspaceId: WS,
    threadId: 'thr-sor-1',
    contactId: CONTACT,
    mailboxAccountId: MB_ID,
    subject: 'Outbound note',
    body: 'stored body',
    preview: 'stored preview',
    fromAddress: ADDR,
    toAddress: FRIEND,
    sentAt: new Date('2026-02-02T00:00:00.000Z'),
    createdAt: new Date('2026-02-02T00:00:00.000Z'),
  };
}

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
    emailMessage: {
      findFirst: jest.fn().mockResolvedValue({ toAddress: FRIEND }),
      findMany: jest.fn().mockResolvedValue([sorMessage()]),
    },
  };
  return tx;
}

/** Fake engine: listThreads answers with a canned result (null = call FAILED). */
function engineStub(result: StalwartThread[] | null): StalwartPort & { listThreads: jest.Mock } {
  const listThreads = jest.fn(async (): Promise<StalwartThread[] | null> => result);
  return { isConfigured: () => true, listThreads } as unknown as StalwartPort & {
    listThreads: jest.Mock;
  };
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

function liveThread(): StalwartThread {
  return {
    id: 'thr-live-1',
    subject: 'Engine thread',
    messageCount: 1,
    unread: false,
    lastMessageAt: '2026-02-03T00:00:00Z',
    lastSnippet: 'hello',
    participants: [{ address: FRIEND, name: null }],
  };
}

describe('EO-SWALLOWED-EMPTY-FIX-1 (F5): MCP list_threads_with_contact flags a failed engine read (unit)', () => {
  it('a FAILED live read reports engineUnavailable with the SoR-only list', async () => {
    const stalwart = engineStub(null);
    const service = buildService(makeTx(), stalwart);
    const res = await service.listThreadsWithContact(WS, UC_UID, CONTACT);
    expect(stalwart.listThreads).toHaveBeenCalledWith(ADDR, FRIEND);
    expect(res.engineUnavailable).toBe(true);
    // The stored rows still answer (degrade-clean), but the read is flagged.
    expect(res.threads.map((t) => t.id)).toEqual(['thr-sor-1']);
  });

  it('a COMPLETED read merges live + SoR and sets NO unavailable flag', async () => {
    const stalwart = engineStub([liveThread()]);
    const service = buildService(makeTx(), stalwart);
    const res = await service.listThreadsWithContact(WS, UC_UID, CONTACT);
    expect(res.engineUnavailable).toBe(false);
    expect(res.threads.map((t) => t.id).sort()).toEqual(['thr-live-1', 'thr-sor-1']);
  });

  it('the MCP tool answer carries engine_unavailable:true only when the read FAILED', async () => {
    const membership = {
      resolveAndAuthorize: jest.fn(async () => WS),
    } as unknown as MembershipService;
    const user = { id: 'u-1', __ucUid: UC_UID } as never;

    const failing = new EmailOpsTools(
      membership,
      {
        listThreadsWithContact: async () => ({
          threads: [{ id: 'thr-sor-1' }],
          engineUnavailable: true,
        }),
      } as never,
      ...([] as never[]),
    );
    await expect(
      failing.listThreadsWithContact(user, { contact_id: CONTACT }),
    ).resolves.toEqual({ threads: [{ id: 'thr-sor-1' }], engine_unavailable: true });

    const ok = new EmailOpsTools(
      membership,
      {
        listThreadsWithContact: async () => ({
          threads: [{ id: 'thr-live-1' }],
          engineUnavailable: false,
        }),
      } as never,
      ...([] as never[]),
    );
    // Success shape unchanged: no engine_unavailable key at all.
    await expect(ok.listThreadsWithContact(user, { contact_id: CONTACT })).resolves.toEqual({
      threads: [{ id: 'thr-live-1' }],
    });
  });
});
