import { PrismaService } from '../prisma/prisma.service';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import {
  StalwartDraftRequest,
  StalwartSendResult,
  StalwartVacationState,
} from '../stalwart/stalwart.types';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { EmailService, NO_MAILBOX_TO_SEND_FROM } from './email.service';

/**
 * EO-MBX-1: list_threads_with_contact applies the per-user HUMAN-mailbox fence.
 * The workspace default can be another member's private HUMAN mailbox; an
 * ungoverned member must not get that mailbox's live threads or its SoR rows.
 * EO-MBX-1c: the same fence on thread open (F1, F4), the governed personas (F3),
 * and the compose fallback (F2).
 */
const DB_URL = TEST_DATABASE_URL;

class FakeStalwart extends StalwartPort {
  readonly name = 'james';
  readonly listThreadsCalls: string[] = [];
  // Wave-5 port surface — degrade-clean no-ops (these RLS/webhook specs never exercise them).
  async listFolderThreads() {
    return { threads: [] };
  }
  async getThreadDetail() {
    return [];
  }
  async setThreadRead(): Promise<boolean> {
    return false;
  }
  async setThreadFlags(): Promise<boolean> {
    return false;
  }
  async moveThreadToFolder(): Promise<boolean> {
    return false;
  }
  async emptyFolder(): Promise<number | null> {
    return null;
  }
  async getMailboxCounts(): Promise<null> {
    return null;
  }
  async downloadBlob(): Promise<null> {
    return null;
  }
  async getMessageHeaders(): Promise<null> {
    return null;
  }
  async uploadBlob(): Promise<null> {
    return null;
  }

  async pollInbound(): Promise<null> {
    return null;
  }
  async moveThreadToMailbox(): Promise<boolean> {
    return false;
  }
  async listFolders(): Promise<never[]> {
    return [];
  }
  async createFolder(): Promise<null> {
    return null;
  }
  async renameFolder(): Promise<boolean> {
    return false;
  }
  async deleteFolder(): Promise<boolean> {
    return false;
  }
  isConfigured(): boolean {
    return true;
  }
  async listThreads(mailbox: string) {
    this.listThreadsCalls.push(mailbox);
    return [
      {
        id: `live-${mailbox}`,
        subject: `Subject of ${mailbox}`,
        messageCount: 1,
        unread: false,
        flagged: false,
        lastMessageAt: null,
        lastSnippet: 'snippet',
        participants: [],
      },
    ];
  }
  async listMessages() {
    return [];
  }
  async saveDraft(_mailbox: string, _draft: StalwartDraftRequest): Promise<{ id: string } | null> {
    return null;
  }
  async updateDraft(
    _mailbox: string,
    _draftId: string,
    _draft: StalwartDraftRequest,
  ): Promise<{ id: string } | null> {
    return null;
  }
  async deleteDraft(): Promise<boolean> {
    return false;
  }
  async getVacation(): Promise<StalwartVacationState | null> {
    return null;
  }
  async setVacation(): Promise<boolean> {
    return false;
  }
  readonly sendCalls: string[] = [];
  async send(mailbox: string): Promise<StalwartSendResult> {
    this.sendCalls.push(mailbox);
    return {
      accepted: true,
      providerMessageId: 'x',
      threadId: 't1',
      lane: 'stalwart',
      reason: null,
    };
  }
}

describe('EmailService.listThreadsWithContact: HUMAN-mailbox fence (integration)', () => {
  let prisma: PrismaService;
  let service: EmailService;
  let stalwart: FakeStalwart;
  const WS = '0190a000-7e57-7000-8000-00000000af31';
  const A = 'member-a-uid';
  const B = 'member-b-uid';
  const CONTACT = 'contact-mbx1';
  const O = 'member-owner-uid';
  const M = 'member-all-uid';
  const WS2 = '0190a000-7e57-7000-8000-00000000af32';
  const A_ADDR = 'a-private@example.com';
  const SHARED_ADDR = 'shared@example.com';

  const seedRow = (mailboxAccountId: string, threadId: string, subject: string) =>
    prisma.systemClient.emailMessage.create({
      data: {
        workspaceId: WS,
        mailboxAccountId,
        contactId: CONTACT,
        threadId,
        fromAddress: 'x@example.com',
        toAddress: 'customer@example.com',
        subject,
        body: 'b',
      },
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await cleanup();
    await prisma.systemClient.workspace.create({
      data: { id: WS, slug: 'ws-it-mbx1', displayName: 'ws-it-mbx1' },
    });
    await prisma.systemClient.workspace.create({
      data: { id: WS2, slug: 'ws-it-mbx1c', displayName: 'ws-it-mbx1c' },
    });
    await prisma.systemClient.membership.createMany({
      data: [
        { userKey: O, workspaceId: WS, role: 'OWNER', status: 'ACTIVE', mailboxScope: 'ALL' },
        { userKey: M, workspaceId: WS, role: 'MEMBER', status: 'ACTIVE', mailboxScope: 'ALL' },
      ],
    });
    // WS2: the only mailbox is A's private HUMAN one.
    const a2 = await prisma.systemClient.mailboxAccount.create({
      data: {
        workspaceId: WS2,
        emailAddress: 'a2-private@example.com',
        provider: 'stalwart',
        ownerKind: 'HUMAN',
        ownerKey: A,
        kind: 'human',
        isDefault: true,
      },
    });
    await prisma.systemClient.emailMessage.create({
      data: {
        workspaceId: WS2,
        mailboxAccountId: a2.id,
        threadId: 'thr-a2',
        fromAddress: 'x@example.com',
        toAddress: 'customer@example.com',
        subject: 'A2 private',
        body: 'b',
      },
    });
    const a = await prisma.systemClient.mailboxAccount.create({
      data: {
        workspaceId: WS,
        emailAddress: A_ADDR,
        provider: 'stalwart',
        ownerKind: 'HUMAN',
        ownerKey: A,
        kind: 'human',
        isDefault: true,
      },
    });
    const shared = await prisma.systemClient.mailboxAccount.create({
      data: {
        workspaceId: WS,
        emailAddress: SHARED_ADDR,
        provider: 'stalwart',
        ownerKind: 'SHARED',
        ownerKey: null,
        kind: 'shared',
      },
    });
    await seedRow(a.id, 'thr-a', 'A private subject');
    // EO-VIS-1: what migration 20261124180000 grants an OWNER and an ALL member.
    await prisma.systemClient.mailboxGrant.createMany({
      data: [O, M].map((memberKey) => ({
        workspaceId: WS,
        memberKey,
        mailboxAccountId: shared.id,
      })),
    });
    await seedRow(shared.id, 'thr-shared', 'Shared subject');
    stalwart = new FakeStalwart();
    service = new EmailService(
      prisma,
      stalwart,
      {
        approveCleanupBatch: jest.fn(),
        undoBatch: jest.fn(),
      } as unknown as ConnectedAccountsService,
      { handles: () => false } as unknown as MailProviderPort,
    );
  });

  async function cleanup() {
    for (const id of [WS, WS2]) {
      await prisma.systemClient.mailboxGrant.deleteMany({ where: { workspaceId: id } });
      await prisma.systemClient.agentGrant.deleteMany({ where: { workspaceId: id } });
      await prisma.systemClient.agent.deleteMany({ where: { workspaceId: id } });
      await prisma.systemClient.agentInboxItem.deleteMany({ where: { workspaceId: id } });
      await prisma.systemClient.emailMessage.deleteMany({ where: { workspaceId: id } });
      await prisma.systemClient.mailboxAccount.deleteMany({ where: { workspaceId: id } });
      await prisma.systemClient.membership.deleteMany({ where: { workspaceId: id } });
      await prisma.systemClient.workspace.deleteMany({ where: { id } });
    }
  }

  afterAll(async () => {
    if (prisma) {
      await cleanup();
      await prisma.$disconnect();
    }
  });

  beforeEach(() => {
    stalwart.listThreadsCalls.length = 0;
    stalwart.sendCalls.length = 0;
  });

  it("member B never reads A's HUMAN mailbox: no live call with A's address, no A rows", async () => {
    const { threads } = await service.listThreadsWithContact(WS, B, CONTACT);
    expect(stalwart.listThreadsCalls).not.toContain(A_ADDR);
    expect(threads.map((t) => t.id)).not.toContain('thr-a');
    expect(threads.map((t) => t.id)).not.toContain(`live-${A_ADDR}`);
    expect(threads.map((t) => t.subject)).not.toContain('A private subject');
  });

  it('member B still gets the shared mailbox they may act through', async () => {
    const { threads } = await service.listThreadsWithContact(WS, B, CONTACT);
    expect(stalwart.listThreadsCalls).toEqual([SHARED_ADDR]);
    expect(threads.map((t) => t.id).sort()).toEqual([`live-${SHARED_ADDR}`, 'thr-shared'].sort());
  });

  it('member A sees their own HUMAN mailbox threads', async () => {
    const { threads } = await service.listThreadsWithContact(WS, A, CONTACT);
    expect(stalwart.listThreadsCalls).toEqual([A_ADDR]);
    const ids = threads.map((t) => t.id);
    expect(ids).toContain('thr-a');
    expect(ids).toContain(`live-${A_ADDR}`);
  });

  it.each([
    ['OWNER', O],
    ['ALL-scope member', M],
  ])('governed %s: never reads A HUMAN mailbox, still gets the shared one', async (_n, uid) => {
    const { threads } = await service.listThreadsWithContact(WS, uid, CONTACT);
    expect(stalwart.listThreadsCalls).toEqual([SHARED_ADDR]);
    expect(threads.map((t) => t.id).sort()).toEqual([`live-${SHARED_ADDR}`, 'thr-shared'].sort());
    const open = await service.listThreadMessages(WS, uid, 'thr-shared');
    expect(open).toHaveLength(1);
    expect(await service.listThreadMessages(WS, uid, 'thr-a')).toHaveLength(0);
  });

  it('F1: a caller can open the shared thread it can list, with no mailbox_id', async () => {
    const open = await service.listThreadMessages(WS, B, 'thr-shared');
    expect(open.map((m) => m.subject)).toEqual(['Shared subject']);
    expect(await service.listThreadMessages(WS, B, 'thr-a')).toHaveLength(0);
  });

  it('F1: member A still opens their own thread with no mailbox_id', async () => {
    expect(await service.listThreadMessages(WS, A, 'thr-a')).toHaveLength(1);
  });

  it('F4: with no active mailbox the SoR read does not return rows by thread id', async () => {
    await prisma.systemClient.mailboxAccount.updateMany({
      where: { workspaceId: WS2 },
      data: { active: false },
    });
    try {
      expect(await service.listThreadMessages(WS2, B, 'thr-a2')).toHaveLength(0);
    } finally {
      await prisma.systemClient.mailboxAccount.updateMany({
        where: { workspaceId: WS2 },
        data: { active: true },
      });
    }
    expect(await service.listThreadMessages(WS2, A, 'thr-a2')).toHaveLength(1);
  });

  describe('F2: compose with no explicit From never uses another member HUMAN mailbox', () => {
    const base = {
      contactId: null,
      toAddress: 'customer@example.com',
      subject: 's',
      body: 'b',
      externalSource: 'email-ops-client',
      externalRef: 'ref',
    };

    it('B draft falls back to the shared mailbox, not A', async () => {
      const r = await service.composeEmail(WS, B, { ...base, externalRef: 'r1', mode: 'draft' });
      const row = await prisma.systemClient.emailMessage.findUniqueOrThrow({ where: { id: r.id } });
      expect(row.fromAddress).toBe(SHARED_ADDR);
      expect(row.fromAddress).not.toBe(A_ADDR);
    });

    it('B trusted-source direct send (human web) goes out as shared, never as A', async () => {
      await service.composeEmail(WS, B, { ...base, externalRef: 'r2', mode: 'send' }, true);
      expect(stalwart.sendCalls).not.toContain(A_ADDR);
      expect(stalwart.sendCalls).toEqual([SHARED_ADDR]);
    });

    it('B has no usable mailbox: a send is refused and a draft is not staged under A', async () => {
      await expect(
        service.composeEmail(WS2, B, { ...base, externalRef: 'r3', mode: 'send' }, true),
      ).rejects.toThrow(NO_MAILBOX_TO_SEND_FROM);
      expect(stalwart.sendCalls).toHaveLength(0);
      const r = await service.composeEmail(WS2, B, { ...base, externalRef: 'r4', mode: 'draft' });
      const row = await prisma.systemClient.emailMessage.findUniqueOrThrow({ where: { id: r.id } });
      expect(row.mailboxAccountId).toBeNull();
      expect(row.fromAddress).toBeNull();
    });

    it('A still defaults to their own HUMAN mailbox', async () => {
      await service.composeEmail(WS, A, { ...base, externalRef: 'r5', mode: 'send' }, true);
      expect(stalwart.sendCalls).toEqual([A_ADDR]);
    });
    it.each([
      ['OWNER', O],
      ['ALL-scope member', M],
    ])('governed %s: compose falls back to shared, never A (draft and send)', async (_n, uid) => {
      const d = await service.composeEmail(WS, uid, {
        ...base,
        externalRef: `gd-${uid}`,
        mode: 'draft',
      });
      const row = await prisma.systemClient.emailMessage.findUniqueOrThrow({ where: { id: d.id } });
      expect(row.fromAddress).toBe(SHARED_ADDR);
      await service.composeEmail(
        WS,
        uid,
        { ...base, externalRef: `gs-${uid}`, mode: 'send' },
        true,
      );
      expect(stalwart.sendCalls).toEqual([SHARED_ADDR]);
    });

    it('OWNED-scope member with only their own mailbox composes as it', async () => {
      await prisma.systemClient.membership.create({
        data: {
          userKey: A,
          workspaceId: WS,
          role: 'MEMBER',
          status: 'ACTIVE',
          mailboxScope: 'OWNED',
        },
      });
      try {
        await service.composeEmail(WS, A, { ...base, externalRef: 'ow1', mode: 'send' }, true);
        expect(stalwart.sendCalls).toEqual([A_ADDR]);
      } finally {
        await prisma.systemClient.membership.deleteMany({ where: { workspaceId: WS, userKey: A } });
      }
    });

    it('R2-1: reply_all as B with no from resolves the shared mailbox, no leak of A', async () => {
      const r = await service.composeEmail(WS, B, {
        ...base,
        externalRef: 'ra1',
        mode: 'draft',
        replyAll: true,
        inReplyToThreadId: 'thr-shared',
      });
      const row = await prisma.systemClient.emailMessage.findUniqueOrThrow({ where: { id: r.id } });
      expect(row.fromAddress).toBe(SHARED_ADDR);
    });

    it('R2-1: reply_all as B on a workspace with only A mailbox fails without leaking A address', async () => {
      const err = await service
        .composeEmail(WS2, B, {
          ...base,
          externalRef: 'ra2',
          mode: 'draft',
          replyAll: true,
          inReplyToThreadId: 'thr-a2',
        })
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain('a2-private@example.com');
    });
  });

  describe('R2-2: approving a mailbox-less draft never sends through the default', () => {
    const mailboxless = async (ref: string) => {
      const msg = await prisma.systemClient.emailMessage.create({
        data: {
          workspaceId: WS,
          mailboxAccountId: null,
          fromAddress: null,
          threadId: `thr-${ref}`,
          toAddress: 'customer@example.com',
          subject: 's',
          body: 'b',
          status: 'PENDING_APPROVAL',
        },
      });
      const item = await prisma.systemClient.agentInboxItem.create({
        data: { workspaceId: WS, messageId: msg.id, kind: 'EMAIL', draftedBy: B },
      });
      return { msg, item };
    };

    it('A approving B no-mailbox draft is refused and nothing is sent', async () => {
      const { item } = await mailboxless('r2a');
      await expect(service.approveAgentInboxItem(WS, A, item.id)).rejects.toThrow(
        NO_MAILBOX_TO_SEND_FROM,
      );
      expect(stalwart.sendCalls).toHaveLength(0);
    });

    it('bulk approve by OWNER of a no-mailbox draft is refused and nothing is sent', async () => {
      const { item } = await mailboxless('r2b');
      // EO-VIS-1: the OWNER sees a mailbox-less draft only from an agent granted to them.
      const agent = await prisma.systemClient.agent.create({
        data: { workspaceId: WS, key: B, displayName: 'Drafting agent' },
      });
      await prisma.systemClient.agentGrant.create({
        data: { workspaceId: WS, memberKey: O, agentId: agent.id },
      });
      const res = await service.bulkApproveAgentInboxItems(WS, O, [item.id]);
      expect(res.items[0]).toMatchObject({ status: 'refused', reason: NO_MAILBOX_TO_SEND_FROM });
      expect(stalwart.sendCalls).toHaveLength(0);
    });
  });
});
