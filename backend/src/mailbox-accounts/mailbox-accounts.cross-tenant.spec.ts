import { randomUUID } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import { MailboxOwnerKind, MembershipStatus, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { MailSignaturesService } from './mail-signatures.service';
import { MailVacationService } from './mail-vacation.service';
import { MailContactsService } from './mail-contacts.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import {
  StalwartDraftRequest,
  StalwartSendResult,
  StalwartVacationState,
} from '../stalwart/stalwart.types';

/**
 * ISO-EO-7: the per-mailbox auxiliary surfaces (signatures, vacation, contacts)
 * are fenced by `assertMailboxVisible` to the caller's OWN workspace + visible
 * mailboxes. A signed-in member of workspace A must not be able to list, create,
 * update, or delete signatures, read or write vacation settings, or search
 * contacts of a mailbox that lives in workspace B: the mailbox lookup is
 * workspace-scoped (404 for a foreign id) and B's rows are never mutated.
 *
 * Integration: real Postgres, two workspaces, real services.
 */
const DB_URL = TEST_DATABASE_URL;

class FakeStalwart extends StalwartPort {
  readonly name = 'james';
  isConfigured(): boolean {
    return false;
  }
  async listThreads() {
    return [];
  }
  async listMessages() {
    return [];
  }
  async listFolderThreads() {
    return { threads: [] };
  }
  async getThreadDetail() {
    return [];
  }
  async setThreadRead() {
    return false;
  }
  async setThreadFlags() {
    return false;
  }
  async moveThreadToFolder() {
    return false;
  }
  async moveThreadToMailbox() {
    return false;
  }
  async emptyFolder() {
    return null;
  }
  async getMailboxCounts() {
    return null;
  }
  async downloadBlob() {
    return null;
  }
  async getMessageHeaders() {
    return null;
  }
  async uploadBlob() {
    return null;
  }
  async saveDraft(_m: string, _d: StalwartDraftRequest) {
    return null;
  }
  async updateDraft(_m: string, _id: string, _d: StalwartDraftRequest) {
    return null;
  }
  async deleteDraft() {
    return false;
  }
  async getVacation() {
    return null as StalwartVacationState | null;
  }
  async setVacation() {
    return false;
  }
  async send() {
    return {
      accepted: true,
      providerMessageId: 'x',
      threadId: 't1',
      lane: 'stalwart',
      reason: null,
    } as StalwartSendResult;
  }
  async listFolders() {
    return [];
  }
  async createFolder() {
    return null;
  }
  async renameFolder() {
    return false;
  }
  async deleteFolder() {
    return false;
  }
  async pollInbound() {
    return null;
  }
}

describe('mailbox auxiliary surfaces — cross-tenant fence (integration)', () => {
  const tag = randomUUID().slice(0, 4);
  const A = `0190a000-7e57-7000-8000-00000000ma${tag}a`;
  const B = `0190a000-7e57-7000-8000-00000000ma${tag}b`;
  const uidA = `ma-user-a-${tag}`;
  const uidB = `ma-user-b-${tag}`;
  const addrB = 'shared@ma-b.test';
  const addrA = 'shared@ma-a.test';

  let prisma: PrismaService;
  let signatures: MailSignaturesService;
  let vacation: MailVacationService;
  let contacts: MailContactsService;
  let mailboxB: string;
  let mailboxA: string;
  let signatureB: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.createMany({
      data: [
        { id: A, slug: `xt-ma-a-${tag}`, displayName: 'XT MA A' },
        { id: B, slug: `xt-ma-b-${tag}`, displayName: 'XT MA B' },
      ],
    });
    await prisma.membership.createMany({
      data: [
        {
          userKey: uidA,
          workspaceId: A,
          role: WorkspaceRole.OWNER,
          status: MembershipStatus.ACTIVE,
        },
        {
          userKey: uidB,
          workspaceId: B,
          role: WorkspaceRole.OWNER,
          status: MembershipStatus.ACTIVE,
        },
      ],
    });
    const mbA = await prisma.mailboxAccount.create({
      data: { workspaceId: A, emailAddress: addrA },
    });
    const mbB = await prisma.mailboxAccount.create({
      data: { workspaceId: B, emailAddress: addrB },
    });
    mailboxA = mbA.id;
    mailboxB = mbB.id;
    signatures = new MailSignaturesService(prisma);
    vacation = new MailVacationService(prisma, new FakeStalwart());
    contacts = new MailContactsService(prisma);

    const sig = await signatures.create(B, uidB, mailboxB, {
      name: 'B signature',
      html: '<p>B signature</p>',
      isDefault: true,
    });
    signatureB = sig.id;
    // A KNOWN vacation row on B: the cross-tenant write probe compares the
    // row's fields before/after (a count check alone cannot prove the stored
    // settings were not clobbered by an out-of-scope upsert).
    await prisma.mailVacationSetting.create({
      data: {
        workspaceId: B,
        mailboxAccountId: mailboxB,
        enabled: true,
        subject: 'B OOO',
        bodyHtml: '<p>B is away</p>',
        bodyText: 'B is away',
        startsAt: null,
        endsAt: null,
        syncError: null,
      },
    });
    await prisma.mailContact.create({
      data: {
        workspaceId: B,
        mailboxAccountId: mailboxB,
        email: 'client@ma-b.test',
        displayName: 'Client B',
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.mailSignature.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.mailVacationSetting.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.mailContact.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.mailboxAccount.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.membership.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.workspace.deleteMany({ where: { id: { in: [A, B] } } });
    await prisma.$disconnect();
  });

  describe('signatures', () => {
    it('workspace A cannot list signatures of a workspace B mailbox', async () => {
      await expect(signatures.list(A, uidA, mailboxB)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('workspace A cannot create a signature on a workspace B mailbox', async () => {
      await expect(
        signatures.create(A, uidA, mailboxB, { name: 'rogue', html: '<p>x</p>' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(
        await prisma.mailSignature.count({ where: { workspaceId: B, mailboxAccountId: mailboxB } }),
      ).toBe(1);
    });

    it('workspace A cannot update a workspace B signature; row unchanged', async () => {
      await expect(
        signatures.update(A, uidA, mailboxB, signatureB, { name: 'hijacked' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(await prisma.mailSignature.findUnique({ where: { id: signatureB } })).toMatchObject({
        name: 'B signature',
        workspaceId: B,
      });
    });

    it('workspace A cannot delete a workspace B signature; row remains', async () => {
      await expect(signatures.delete(A, uidA, mailboxB, signatureB)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(await prisma.mailSignature.findUnique({ where: { id: signatureB } })).toBeTruthy();
    });
  });

  describe('vacation', () => {
    it('workspace A cannot read workspace B vacation settings', async () => {
      await expect(vacation.get(A, uidA, mailboxB)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('workspace A cannot write vacation settings on a workspace B mailbox', async () => {
      const before = await prisma.mailVacationSetting.findFirst({
        where: { workspaceId: B, mailboxAccountId: mailboxB },
      });
      expect(before).not.toBeNull();
      await expect(
        vacation.upsert(A, uidA, mailboxB, {
          enabled: false,
          subject: 'A OOO attempt',
          bodyHtml: '<p>A attempt</p>',
          bodyText: 'A attempt',
          startsAt: null,
          endsAt: null,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      // The seeded B row is still there and every field is unchanged: an
      // out-of-scope upsert was refused before it could touch B's settings.
      const after = await prisma.mailVacationSetting.findFirst({
        where: { workspaceId: B, mailboxAccountId: mailboxB },
      });
      expect(after).not.toBeNull();
      expect(after!.id).toBe(before!.id);
      expect({
        workspaceId: after!.workspaceId,
        mailboxAccountId: after!.mailboxAccountId,
        enabled: after!.enabled,
        subject: after!.subject,
        bodyHtml: after!.bodyHtml,
        bodyText: after!.bodyText,
        startsAt: after!.startsAt,
        endsAt: after!.endsAt,
        syncError: after!.syncError,
      }).toEqual({
        workspaceId: B,
        mailboxAccountId: mailboxB,
        enabled: true,
        subject: 'B OOO',
        bodyHtml: '<p>B is away</p>',
        bodyText: 'B is away',
        startsAt: null,
        endsAt: null,
        syncError: null,
      });
      // No new row landed for B's mailbox either.
      expect(
        await prisma.mailVacationSetting.count({
          where: { workspaceId: B, mailboxAccountId: mailboxB },
        }),
      ).toBe(1);
    });
  });

  describe('contacts', () => {
    it('workspace A cannot search contacts of a workspace B mailbox', async () => {
      await expect(contacts.search(A, uidA, mailboxB, 'client')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  it('sanity: workspace B owner can still list their own signatures (fixture intact)', async () => {
    const rows = await signatures.list(B, uidB, mailboxB);
    expect(rows.map((r) => r.id)).toContain(signatureB);
    void mailboxA;
  });
});
