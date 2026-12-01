import { randomUUID } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import {
  AgentSendKitState,
  AgentInboxKind,
  AgentInboxState,
  MembershipStatus,
  WorkspaceRole,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { EmailService } from './email.service';
import { buildAgentSendKitDefinition, agentSendKitTemplateSha256 } from './agent-send-kit';
import { StalwartPort } from '../stalwart/stalwart.port';
import { StalwartDraftRequest, StalwartSendResult, StalwartVacationState } from '../stalwart/stalwart.types';

/**
 * ISO-EO-5: send-kit human actions are fenced to the caller's OWN workspace +
 * their own visible mailboxes. A signed-in member of workspace A must not be
 * able to extend / re-propose / return a send kit that lives in workspace B:
 * the lookup is workspace-scoped AND the from_address must be one of the
 * caller's visible mailboxes, so a foreign kit resolves to 404 (or is
 * invisible in the listing) and B's row is never mutated.
 *
 * Integration: real Postgres, two workspaces, real PrismaService (the app role).
 */
const DB_URL = TEST_DATABASE_URL;

class FakeStalwart extends StalwartPort {
  readonly name = 'james';
  isConfigured(): boolean {
    return true;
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

describe('EmailService — send-kit cross-tenant fence (integration)', () => {
  const tag = randomUUID().slice(0, 4);
  const A = `0190a000-7e57-7000-8000-00000000sk${tag}a`;
  const B = `0190a000-7e57-7000-8000-00000000sk${tag}b`;
  const uidA = `sk-user-a-${tag}`;
  const uidB = `sk-user-b-${tag}`;
  const kitId = `xt-kit-${randomUUID()}`;
  // A holds a mailbox with the SAME address as B's: if the fence were mailbox
  // visibility alone (no workspace predicate), A's scope would include this
  // address and the foreign-kit lookups below would 200. The 404s prove the
  // workspaceId predicate, not mere mailbox invisibility.
  const sharedAddr = 'shared@sk-b.test';

  let prisma: PrismaService;
  let service: EmailService;

  const kitDefinition = buildAgentSendKitDefinition({
    bodyTemplate: 'Hello {first_name},\nA cross-tenant probe.',
    subjects: ['Cross-tenant probe'],
    recipients: ['probe@sk.test'],
    fromAddress: sharedAddr,
    capPerDay: 1,
  });
  const templateSha256 = agentSendKitTemplateSha256(kitDefinition);
  const laterExpiry = () => new Date(Date.now() + 12 * 24 * 60 * 60 * 1000);

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.createMany({
      data: [
        { id: A, slug: `xt-sk-a-${tag}`, displayName: 'XT SK A' },
        { id: B, slug: `xt-sk-b-${tag}`, displayName: 'XT SK B' },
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
        { userKey: uidB, workspaceId: B, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
      ],
    });
    // B's kit mailbox + A's SAME-ADDRESS mailbox (see sharedAddr note).
    await prisma.mailboxAccount.createMany({
      data: [
        { workspaceId: B, emailAddress: sharedAddr },
        { workspaceId: A, emailAddress: sharedAddr },
      ],
    });
    service = new EmailService(prisma, new FakeStalwart(), {} as never, {} as never);
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.agentInboxItem.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.agentSendKit.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.mailboxAccount.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.membership.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.workspace.deleteMany({ where: { id: { in: [A, B] } } });
    await prisma.$disconnect();
  });

  // Order-independence: a failed assertion must not leave B's kit behind and
  // cascade into the next test's seed (kitId is shared). Per-test cleanup runs
  // after EVERY test, pass or fail.
  afterEach(async () => {
    if (!prisma) return;
    await prisma.agentInboxItem.deleteMany({ where: { workspaceId: B } });
    await prisma.agentSendKit.deleteMany({ where: { workspaceId: B } });
  });

  const seedBKit = async (state: AgentSendKitState) => {
    await prisma.agentSendKit.create({
      data: {
        kitId,
        workspaceId: B,
        state,
        title: 'B campaign',
        proposedBy: 'b-drafter',
        proposedAt: new Date(),
        approvedBy: state === AgentSendKitState.APPROVED ? uidB : null,
        approvedAt: state === AgentSendKitState.APPROVED ? new Date() : null,
        templateSha256,
        bodyTemplate: kitDefinition.bodyTemplate,
        placeholderRules: kitDefinition.placeholderRules as never,
        optionalLines: kitDefinition.optionalLines as never,
        subjects: kitDefinition.subjects,
        recipients: kitDefinition.recipients,
        recipientHashes: kitDefinition.recipientHashes,
        fromAddress: sharedAddr,
        capPerDay: 1,
        expiresAt: laterExpiry(),
      },
    });
    if (state === AgentSendKitState.APPROVED) {
      await prisma.agentInboxItem.create({
        data: {
          workspaceId: B,
          kind: AgentInboxKind.NOTICE,
          state: AgentInboxState.PENDING,
          draftedBy: 'b-drafter',
          summary: 'drafting agent',
          payload: { type: 'send_kit_returned', kit_id: kitId } as never,
        },
      });
    }
  };

  it('workspace A cannot extend workspace B send kit; B row stays APPROVED', async () => {
    await seedBKit(AgentSendKitState.APPROVED);
    const bBefore = await prisma.agentSendKit.findUnique({ where: { kitId } });
    await expect(
      service.extendSendKit(A, uidA, { kitId, expiresAt: laterExpiry(), templateSha256 }),
    ).rejects.toBeInstanceOf(NotFoundException);
    // The B row is byte-identical (id + state + expiry), not just state-matched.
    const bAfter = await prisma.agentSendKit.findUnique({ where: { kitId } });
    expect(bAfter!.kitId).toBe(kitId);
    expect(bAfter!.workspaceId).toBe(B);
    expect(bAfter!.state).toBe(AgentSendKitState.APPROVED);
    expect(bAfter!.expiresAt.getTime()).toBe(bBefore!.expiresAt!.getTime());
  });

  it('workspace A cannot re-propose workspace B send kit; no new row, row unchanged', async () => {
    await seedBKit(AgentSendKitState.PROPOSED);
    const newKitId = `${kitId}-reproposed`;
    const bBefore = await prisma.agentSendKit.findUnique({ where: { kitId } });
    await expect(
      service.reproposeSendKit(A, uidA, { kitId, expiresAt: laterExpiry(), newKitId }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await prisma.agentSendKit.findUnique({ where: { kitId: newKitId } })).toBeNull();
    // The B row is byte-identical: a fence-less re-propose would have
    // SUPERSEDED it and linked supersededByKitId (red on break).
    const bAfter = await prisma.agentSendKit.findUnique({ where: { kitId } });
    expect(bAfter!.kitId).toBe(kitId);
    expect(bAfter!.workspaceId).toBe(B);
    expect(bAfter!.state).toBe(AgentSendKitState.PROPOSED);
    expect(bAfter!.supersededByKitId).toBeNull();
  });

  it('workspace A cannot return workspace B send kit to its agent', async () => {
    await seedBKit(AgentSendKitState.APPROVED);
    const bBefore = await prisma.agentSendKit.findUnique({ where: { kitId } });
    const noticesBefore = await prisma.agentInboxItem.count({ where: { workspaceId: B } });
    await expect(
      service.returnSendKitToAgent(A, uidA, { kitId, note: 'try again' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    // No new notice landed in B's inbox…
    expect(await prisma.agentInboxItem.count({ where: { workspaceId: B } })).toBe(noticesBefore);
    // …and the B kit row is field-identical: a fence-less return would have
    // flipped state to RETURNED and stamped returnNote/returnedBy (red on
    // break).
    const bAfter = await prisma.agentSendKit.findUnique({ where: { kitId } });
    expect(bAfter!.kitId).toBe(kitId);
    expect(bAfter!.workspaceId).toBe(B);
    expect(bAfter!.state).toBe(AgentSendKitState.APPROVED);
    expect(bAfter!.returnNote).toBeNull();
    expect(bAfter!.returnedBy).toBeNull();
    expect(bAfter!.returnedAt).toBeNull();
    expect(bAfter!.expiresAt.getTime()).toBe(bBefore!.expiresAt!.getTime());
  });

  it('workspace A listing/lookup never shows workspace B send kits (visibility fence)', async () => {
    await seedBKit(AgentSendKitState.APPROVED);
    const kits = await service.listSendKits(A, uidA);
    expect(kits.map((k) => k.id)).not.toContain(kitId);
    expect(await service.getSendKit(A, uidA, kitId)).toBeNull();
  });
});
