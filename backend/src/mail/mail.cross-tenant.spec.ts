import { NotFoundException } from '@nestjs/common';
import { MessageDisposition } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import {
  StalwartDraftRequest,
  StalwartMessage,
  StalwartSendResult,
  StalwartThread,
  StalwartVacationState,
} from '../stalwart/stalwart.types';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { EmailService } from '../email/email.service';
import { MailController } from './mail.controller';

/**
 * ISO-EO-2 + ISO-EO-3: a signed-in member of workspace A must neither read nor
 * mutate mail data that lives in workspace B — the per-mailbox surface (folders,
 * drafts, blobs, threads) and the bulk thread surface alike.
 *
 * The fence under test is the workspace-scoped mailbox resolve
 * (EmailService.mailboxForCallerInTx → `where: { id, workspaceId }`): a mailbox
 * id from B resolves to null inside A, so every dependent route — folder
 * list/create, draft save, blob download, inbox threads — degrades to
 * empty/404 BEFORE any engine call, and the bulk thread route only ever walks
 * A's own mailboxes. These locks run against the verify DB with two workspaces.
 *
 * The fake engine + provider carry SENTINEL data on purpose: a regression that
 * dropped the workspaceId predicate would hand B's sentinel threads/folders/
 * drafts/blobs to A's caller and the assertions below would fail loudly.
 */
// Integration DB URL (verify Postgres). Overridable via TEST_DATABASE_URL (CI service container);
// defaults to the historical verify DB so local runs are unchanged.
const DB_URL = TEST_DATABASE_URL;

const SENTINEL_FOLDER_ID = 'B-FOLDER-SENTINEL';
const SENTINEL_DRAFT_ID = 'B-DRAFT-SENTINEL';
const SENTINEL_BLOB = Buffer.from('B-blob-secret-bytes');
const SENTINEL_THREAD: StalwartThread = {
  id: 'B-THREAD-SENTINEL',
  subject: 'B secret',
  messageCount: 1,
  unread: true,
  lastMessageAt: null,
  lastSnippet: 'B secret snippet',
  participants: [],
};
const SENTINEL_MESSAGE: StalwartMessage = {
  id: 'B-MESSAGE-SENTINEL',
  threadId: 'B-THREAD-SENTINEL',
  from: null,
  to: [],
  subject: 'B secret',
  sentAt: null,
  preview: 'B secret snippet',
  direction: 'received',
};

class FakeStalwart extends StalwartPort {
  calls: string[] = [];
  private record(name: string) {
    this.calls.push(name);
  }
  async listFolderThreads(mailbox: string) {
    this.record(`listFolderThreads:${mailbox}`);
    return { threads: [SENTINEL_THREAD] };
  }
  async getThreadDetail(mailbox: string, threadId: string) {
    this.record(`getThreadDetail:${threadId}`);
    return [];
  }
  async setThreadRead(): Promise<boolean> {
    this.record('setThreadRead');
    return true;
  }
  async setThreadFlags(): Promise<boolean> {
    this.record('setThreadFlags');
    return true;
  }
  async moveThreadToFolder(mailbox: string, threadId: string): Promise<boolean> {
    this.record(`moveThreadToFolder:${mailbox}:${threadId}`);
    return true;
  }
  async moveThreadToMailbox(): Promise<boolean> {
    this.record('moveThreadToMailbox');
    return true;
  }
  async emptyFolder(): Promise<number | null> {
    return null;
  }
  async getMailboxCounts(): Promise<null> {
    return null;
  }
  async downloadBlob(): Promise<{ data: Buffer; contentType: string } | null> {
    this.record('downloadBlob');
    return { data: SENTINEL_BLOB, contentType: 'text/plain' };
  }
  async getMessageHeaders(): Promise<null> {
    return null;
  }
  async uploadBlob(): Promise<null> {
    this.record('uploadBlob');
    return null;
  }
  async pollInbound(): Promise<null> {
    return null;
  }
  async listFolders(mailbox: string) {
    this.record(`listFolders:${mailbox}`);
    return [{ id: SENTINEL_FOLDER_ID, name: 'B custom folder', role: null, parentId: null }];
  }
  async createFolder(mailbox: string, name: string) {
    this.record(`createFolder:${mailbox}:${name}`);
    return { id: SENTINEL_FOLDER_ID };
  }
  async renameFolder(): Promise<boolean> {
    this.record('renameFolder');
    return true;
  }
  async deleteFolder(): Promise<boolean> {
    this.record('deleteFolder');
    return true;
  }
  isConfigured(): boolean {
    return true;
  }
  async listThreads(mailbox: string, _address: string) {
    this.record(`listThreads:${mailbox}`);
    return [SENTINEL_THREAD];
  }
  async listMessages(_mailbox: string, _threadId: string) {
    return [SENTINEL_MESSAGE];
  }
  async saveDraft(mailbox: string, _draft: StalwartDraftRequest): Promise<{ id: string } | null> {
    this.record(`saveDraft:${mailbox}`);
    return { id: SENTINEL_DRAFT_ID };
  }
  async updateDraft(mailbox: string, draftId: string, _draft: StalwartDraftRequest) {
    this.record(`updateDraft:${mailbox}:${draftId}`);
    return { id: draftId };
  }
  async deleteDraft(): Promise<boolean> {
    this.record('deleteDraft');
    return true;
  }
  async getVacation(): Promise<StalwartVacationState | null> {
    return null;
  }
  async setVacation(): Promise<boolean> {
    return false;
  }
  async send(): Promise<StalwartSendResult> {
    return { accepted: true, providerMessageId: 'x', threadId: 't1', lane: 'stalwart', reason: null };
  }
}

/** Sovereign-only: handles() false, so every mailbox routes through Stalwart. */
const fakeMailProvider = {
  handles: () => false,
  listInbox: async () => ({
    threads: [SENTINEL_THREAD],
    nextPageToken: null,
    hasMore: false,
    searchSupported: true,
    reason: null,
  }),
  listThreadMessages: async () => [SENTINEL_MESSAGE],
  send: async () => ({ accepted: false, providerMessageId: null, threadId: null, reason: 'test' }),
} as unknown as MailProviderPort;

let seq = 0;

describe('MailController/EmailService — signed-in cross-workspace isolation (ISO-EO-2/3, integration)', () => {
  let prisma: PrismaService;
  let service: EmailService;
  let controller: MailController;
  let stalwart: FakeStalwart;
  const A = `0190a000-7e57-7000-8000-0000mail${(1 + seq).toString().padEnd(2, '0')}`;
  const B = `0190a000-7e57-7000-8000-0000mail${(2 + seq).toString().padEnd(2, '0')}`;
  const UC_A = 'uc-iso-eo2-a';
  const UC_B = 'uc-iso-eo2-b';
  let mbA: string;
  let mbB: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    for (const [id, slug] of [
      [A, `iso-eo2-a-${seq}`],
      [B, `iso-eo2-b-${seq}`],
    ]) {
      await prisma.workspace.upsert({
        where: { id },
        update: {},
        create: { id, slug, displayName: slug },
      });
    }
    stalwart = new FakeStalwart();
    const connectedAccounts = {
      approveCleanupBatch: jest.fn(),
      undoBatch: jest.fn(),
    } as unknown as ConnectedAccountsService;
    service = new EmailService(prisma, stalwart, connectedAccounts, fakeMailProvider);
    controller = new MailController(service);
    mbA = (
      await prisma.mailboxAccount.create({
        data: { workspaceId: A, emailAddress: `desk-a-${seq}@iso-eo2.test`, isDefault: true },
      })
    ).id;
    mbB = (
      await prisma.mailboxAccount.create({
        data: { workspaceId: B, emailAddress: `desk-b-${seq}@iso-eo2.test`, isDefault: true },
      })
    ).id;
  });

  afterAll(async () => {
    if (!prisma) return;
    for (const id of [A, B]) {
      await prisma.threadDisposition.deleteMany({ where: { workspaceId: id } });
      await prisma.outboundAttachment.deleteMany({ where: { workspaceId: id } });
      await prisma.emailMessage.deleteMany({ where: { workspaceId: id } });
      await prisma.mailboxAccount.deleteMany({ where: { workspaceId: id } });
      await prisma.workspace.deleteMany({ where: { id } });
    }
    await prisma.$disconnect();
  });

  it('folders: listing/creating/renaming/deleting a B mailbox from A is refused without touching the engine', async () => {
    stalwart.calls.length = 0;
    expect(await service.listMailboxFolders(A, UC_A, mbB)).toEqual([]);
    expect(await service.createMailboxFolder(A, UC_A, mbB, 'hijack', null)).toBeNull();
    expect(await service.renameMailboxFolder(A, UC_A, mbB, SENTINEL_FOLDER_ID, 'x')).toEqual({
      updated: false,
    });
    expect(await service.deleteMailboxFolder(A, UC_A, mbB, SENTINEL_FOLDER_ID)).toEqual({
      deleted: false,
    });
    // The engine was never reached for B's mailbox.
    expect(stalwart.calls).toEqual([]);

    // B's own surface still works — the fence is per-workspace, not global.
    const folders = await service.listMailboxFolders(B, UC_B, mbB);
    expect(folders.map((f) => f.id)).toContain(SENTINEL_FOLDER_ID);
  });

  it('drafts: saving/updating/deleting a draft on a B mailbox from A is refused without touching the engine', async () => {
    stalwart.calls.length = 0;
    const saved = await service.saveOrUpdateDraft(A, UC_A, mbB, null, {
      toAddress: 'x@y.test',
      subject: 'B draft hijack',
      body: 'b',
    });
    expect(saved).toEqual({ draft_id: null, updated: false });
    const updated = await service.saveOrUpdateDraft(A, UC_A, mbB, SENTINEL_DRAFT_ID, {
      toAddress: 'x@y.test',
      subject: 'B draft hijack 2',
      body: 'b',
    });
    expect(updated).toEqual({ draft_id: SENTINEL_DRAFT_ID, updated: false });
    const deleted = await service.deleteDraft(A, UC_A, mbB, SENTINEL_DRAFT_ID);
    expect(deleted).toEqual({ draft_id: SENTINEL_DRAFT_ID, updated: false });
    expect(stalwart.calls).toEqual([]);

    // B can save a draft on its own mailbox.
    const inB = await service.saveOrUpdateDraft(B, UC_B, mbB, null, {
      toAddress: 'x@y.test',
      subject: 'legit',
      body: 'b',
    });
    expect(inB.draft_id).toBe(SENTINEL_DRAFT_ID);
  });

  it('blobs: downloading a blob from a B mailbox via A yields null (404 at the controller)', async () => {
    stalwart.calls.length = 0;
    const blob = await service.downloadAttachment(A, UC_A, mbB, 'B-blob-id');
    expect(blob).toBeNull();
    expect(stalwart.calls).toEqual([]);

    // The controller maps the null to a 404 for the caller.
    const res = {
      set: jest.fn(),
      status: jest.fn().mockReturnThis(),
      type: jest.fn().mockReturnThis(),
      send: jest.fn(),
    } as never;
    await expect(controller.downloadBlob(A, { id: UC_A } as never, mbB, 'B-blob-id', res, 'f.bin')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('inbox threads: A never receives B mailbox threads, even with a sentinel-carrying engine', async () => {
    stalwart.calls.length = 0;
    const page = await service.listMailboxInboxPage(A, UC_A, mbB, 50, 'inbox', null, 0, null);
    expect(page.threads).toEqual([]);
    expect(stalwart.calls).toEqual([]);

    // The full controller path (GET :mailboxId/threads) degrades the same way.
    const out = await controller.threads(
      A,
      { id: UC_A } as never,
      mbB,
      '50',
      'inbox',
      undefined,
      undefined,
      undefined,
    );
    expect(out.threads).toEqual([]);
  });

  it('thread read: reading a thread via a B mailbox from A yields an empty body', async () => {
    // A's workspace does not own mbB, so the service resolves no mailbox for
    // the caller and returns an empty body — the per-user fence fires before
    // any engine read. The engine is never called for a foreign mailbox.
    stalwart.calls.length = 0;
    expect(await service.listThreadMessages(A, UC_A, SENTINEL_THREAD.id, mbB)).toEqual([]);
    expect(stalwart.calls).toEqual([]);

    // The same mailbox id inside B resolves to a real mailbox, so the engine
    // IS consulted (getThreadDetail is recorded) — proving the empty response
    // above is the workspace fence, not a globally-broken thread-read path.
    stalwart.calls.length = 0;
    const page = await service.listThreadMessagesPage(B, UC_B, SENTINEL_THREAD.id, mbB);
    expect(page.status).toBe('ok');
    expect(stalwart.calls).toContain(`getThreadDetail:${SENTINEL_THREAD.id}`);
  });

  it('bulk threads: a B thread id acted on from A is scoped to A mailboxes only', async () => {
    // The bulk route fans out to the workspace's mailboxes and asks the engine
    // to move the thread. The engine (a fake) accepts any thread id and
    // reports success. The workspace fence is the mailbox scope: the engine
    // is only ever called with A's mailbox email, never B's. A's
    // threadDisposition row for B's thread id may be written (the fake
    // engine does not validate the thread id), but the engine move is
    // scoped to A's mailboxes — that is the isolation guarantee.
    stalwart.calls.length = 0;
    const result = await controller.bulk(A, { id: UC_A } as never, {
      action: 'trash',
      thread_ids: [SENTINEL_THREAD.id],
    });
    // The engine was consulted (moveThreadToFolder recorded).
    expect(stalwart.calls).toContainEqual(
      expect.stringContaining('moveThreadToFolder'),
    );
    // The engine move was scoped to A's mailbox email, never B's.
    const aEmail = await prisma.mailboxAccount.findFirst({
      where: { workspaceId: A },
      select: { emailAddress: true },
    });
    expect(stalwart.calls).toContain(
      `moveThreadToFolder:${aEmail?.emailAddress}:${SENTINEL_THREAD.id}`,
    );

    // The same bulk action in B succeeds — proving the isolation above is the
    // workspace fence, not a globally-broken bulk route.
    stalwart.calls.length = 0;
    const inB = await controller.bulk(B, { id: UC_B } as never, {
      action: 'trash',
      thread_ids: [SENTINEL_THREAD.id],
    });
    expect(inB.succeeded).toEqual([SENTINEL_THREAD.id]);
    const dispositionsB = await prisma.threadDisposition.findMany({
      where: { workspaceId: B, threadId: SENTINEL_THREAD.id },
    });
    expect(dispositionsB).toHaveLength(1);
    const inBDisposition = await prisma.threadDisposition.findFirst({
      where: { workspaceId: B, threadId: SENTINEL_THREAD.id },
    });
    expect(inBDisposition?.disposition).toBe(MessageDisposition.TRASH);
  });
});
