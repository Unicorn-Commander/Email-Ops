/**
 * EO-APPROVAL-NOTE-2 (P2-1) — regression guards. The approver-only note
 * (approval_note) is metadata on the agent-inbox item. It must NEVER leak into
 * the mail engine's send payload (body, headers, or the whole request) on any of
 * the three non-immediate approval paths, and a note-carrying request that
 * omits `mode` (which defaults to send) is refused, never silently staged.
 *
 *   (a) bulk:     bulkApproveAgentInboxItems paces a draft to sendAt=now; the
 *                 scheduler fires it and the engine hand-off carries no note;
 *   (b) scheduled: approveAgentInboxItem(sendAt) defers a draft to a future
 *                 send; when it falls due the fired hand-off carries no note;
 *   (c) standing:  an agent principal's send is admitted by a standing approval
 *                 (reserve) and the resulting hand-off carries no note;
 *   (d) mode-omit: a note with no mode (defaults to send) is refused 400 and
 *                 nothing is written.
 *
 * Integration: real Postgres, fake StalwartPort (records every send request).
 * The fake engine's captures are reset per test. Fictional data only.
 */
import { randomUUID } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { StalwartSendRequest, StalwartSendResult } from '../stalwart/stalwart.types';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { SchedulingService } from '../scheduling/scheduling.service';
import { StandingApprovalsService } from '../approvals/standing-approvals.service';
import { standingTemplate, standingTemplateSha256, DAY_MS } from '../approvals/standing-approval';
import { EmailService } from './email.service';
import { ComposeInput } from './email.types';
import { TEST_DATABASE_URL } from '../../test/test-db';

const SEND_REFUSAL_MESSAGE =
  'approval_note is accepted only with mode=draft: it is a note for the human approver and is never sent to the recipient.';
const SUBJECT = 'Renewal reminder';
const BODY = 'Your plan renews on the first.';
const RECIPIENT = 'partner@example.com';

describe('EO-APPROVAL-NOTE-2 P2-1 — approval_note never reaches the engine payload (real Postgres, fake engine)', () => {
  let prisma: PrismaService;
  let service: EmailService;
  let scheduling: SchedulingService;
  let mailboxId: string;
  const sendCalls: StalwartSendRequest[] = [];

  const fakeStalwart = {
    name: 'james',
    isConfigured: () => true,
    send: async (_mailbox: string, req: StalwartSendRequest, _transactional: boolean): Promise<StalwartSendResult> => {
      sendCalls.push(req);
      return {
        accepted: true,
        providerMessageId: `prov-${sendCalls.length}`,
        threadId: `thread-${sendCalls.length}`,
        lane: 'james',
      };
    },
  } as unknown as StalwartPort;

  const fakeMailProvider = {
    handles: () => false,
    listInbox: async () => [],
    listThreadMessages: async () => [],
    send: async () => ({ accepted: false, providerMessageId: null, threadId: null, reason: 'test' }),
  } as unknown as MailProviderPort;

  const WS = `0190a000-7e57-7000-8000-0000${Math.floor(Math.random() * 0xffffff)
    .toString(16)
    .padStart(6, '0')}`;
  const STAGER = 'uc-note2-stager';
  const APPROVER = 'uc-note2-approver';
  const SOURCE = 'customer-ops';
  const MAILBOX_ADDR = `desk-${WS.slice(-6)}@note2.example.com`;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.upsert({
      where: { id: WS },
      update: {},
      create: { id: WS, slug: `ws-${WS.slice(-6)}`, displayName: 'Approval note engine ws' },
    });
    const mailbox = await prisma.mailboxAccount.create({
      data: {
        workspaceId: WS,
        emailAddress: MAILBOX_ADDR,
        displayName: 'Note2 desk',
        isDefault: true,
        postmarkLane: true,
      },
    });
    mailboxId = mailbox.id;

    const standingApprovals = new StandingApprovalsService(prisma, {} as never, {} as never);
    service = new EmailService(
      prisma,
      fakeStalwart,
      {
        approveCleanupBatch: jest.fn().mockResolvedValue(null),
        undoBatch: jest.fn().mockResolvedValue(null),
      } as unknown as ConnectedAccountsService,
      fakeMailProvider,
      undefined,
      undefined,
      undefined,
      undefined,
      standingApprovals,
    );
    scheduling = new SchedulingService(prisma, fakeStalwart, fakeMailProvider, service);

    // A standing approval covering this mailbox + the draft's body/subject, so
    // an agent principal's send of a matching draft is admitted by reserve().
    const definition = standingTemplate({ bodyTemplate: BODY, subjects: [SUBJECT] });
    await prisma.standingApproval.create({
      data: {
        id: randomUUID(),
        workspaceId: WS,
        campaignKey: `note2-campaign-${WS.slice(-6)}`,
        mailboxId,
        fromAddress: MAILBOX_ADDR,
        templateSha256: standingTemplateSha256(definition),
        bodyTemplate: definition.bodyTemplate,
        placeholderRules: definition.placeholderRules as never,
        optionalLines: definition.optionalLines as never,
        subjects: definition.subjects,
        recipientRules: { blockedDomains: [], allowedDomains: [] } as never,
        capPerDay: 5,
        expiresAt: new Date(Date.now() + 10 * DAY_MS),
        createdBy: APPROVER,
        approvedAt: new Date(),
        approvedBy: APPROVER,
      },
    });
  });

  afterAll(async () => {
    if (prisma) {
      // FK order: uses → inbox items → messages (which hold standingApprovalId)
      // → standing approval → mailboxes → workspace.
      await prisma.standingApprovalUse.deleteMany({ where: { workspaceId: WS } });
      await prisma.agentInboxItem.deleteMany({ where: { workspaceId: WS } });
      await prisma.agentActionEvent.deleteMany({ where: { workspaceId: WS } });
      await prisma.emailMessage.deleteMany({ where: { workspaceId: WS } });
      await prisma.standingApproval.deleteMany({ where: { workspaceId: WS } });
      await prisma.mailboxAccount.deleteMany({ where: { workspaceId: WS } });
      await prisma.workspace.deleteMany({ where: { id: WS } });
      await prisma.$disconnect();
    }
  });

  beforeEach(() => {
    sendCalls.length = 0;
  });

  /** Stage a note-carrying draft tied to the workspace mailbox; return its ids. */
  const composeDraft = async (marker: string): Promise<{ messageId: string; itemId: string }> => {
    const ref = `note2-${randomUUID()}`;
    const res = await service.composeEmail(WS, STAGER, {
      contactId: null,
      toAddress: RECIPIENT,
      subject: SUBJECT,
      body: BODY,
      mode: 'draft',
      externalSource: SOURCE,
      externalRef: ref,
      fromMailboxAccountId: mailboxId,
      approvalNote: marker,
    } as ComposeInput);
    const item = await prisma.agentInboxItem.findUniqueOrThrow({ where: { messageId: res.id } });
    return { messageId: res.id, itemId: item.id };
  };

  /** The note must be nowhere in the captured engine hand-off. */
  const expectCleanSend = (marker: string, sent: StalwartSendRequest) => {
    expect(sent.subject).toBe(SUBJECT);
    expect(sent.body).toBe(BODY);
    for (const header of sent.headers ?? []) {
      expect(header.name).not.toContain(marker);
      expect(header.value).not.toContain(marker);
    }
    expect(JSON.stringify(sent)).not.toContain(marker);
  };

  it('(a) bulk approval paces a draft that the scheduler fires WITHOUT the note', async () => {
    const marker = `BULK-${randomUUID().toUpperCase()}`;
    const { messageId, itemId } = await composeDraft(marker);
    expect(sendCalls).toHaveLength(0);

    const bulk = await service.bulkApproveAgentInboxItems(WS, APPROVER, [itemId], 'send the batch', false, false);
    expect(bulk.items?.find((entry) => entry.item_id === itemId)?.status).toBe('scheduled');
    // Paced (APPROVED, sendAt set), not yet handed to the engine.
    const scheduled = await prisma.agentInboxItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(scheduled.state).toBe('APPROVED');
    expect(sendCalls).toHaveLength(0);

    // A future tick clears the per-sender pacing window; the item's sendAt is
    // already past, so it is due in real time and fires.
    await scheduling.fireDueAgentInboxSends(new Date(Date.now() + 300_000));
    expect(sendCalls).toHaveLength(1);
    expectCleanSend(marker, sendCalls[0]);

    const msg = await prisma.emailMessage.findUnique({ where: { id: messageId } });
    expect(msg?.body).not.toContain(marker);
  });

  it('(b) a draft approved for a future send fires WITHOUT the note when it falls due', async () => {
    const marker = `SCHED-${randomUUID().toUpperCase()}`;
    const { itemId } = await composeDraft(marker);
    const sendAt = new Date(Date.now() + 1200);
    const approved = await service.approveAgentInboxItem(WS, APPROVER, itemId, {
      note: 'send it later',
      sendAt,
    });
    expect(approved?.inbox.state).toBe('approved');
    // Deferred to the future send: nothing handed to the engine yet.
    expect(sendCalls).toHaveLength(0);

    // Let the send fall due in real time, then fire a future tick (clears pacing).
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await scheduling.fireDueAgentInboxSends(new Date(Date.now() + 300_000));
    expect(sendCalls).toHaveLength(1);
    expectCleanSend(marker, sendCalls[0]);
  });

  it('(c) a standing-approved agent send is admitted and carries NO note', async () => {
    const marker = `STAND-${randomUUID().toUpperCase()}`;
    const { itemId } = await composeDraft(marker);

    const approved = await service.approveAgentInboxItem(WS, APPROVER, itemId, {
      note: 'campaign send',
      agentPrincipal: true,
    });
    expect(approved?.inbox.state).toBe('approved');
    expect(approved?.message?.status).toBe('sent');
    expect(sendCalls).toHaveLength(1);
    expectCleanSend(marker, sendCalls[0]);
    // The reserve was consumed by the send (one standing-approval use recorded).
    const uses = await prisma.standingApprovalUse.count({ where: { workspaceId: WS } });
    expect(uses).toBeGreaterThanOrEqual(1);
  });

  it('(d) a note with no mode (defaults to send) is refused 400 and writes nothing', async () => {
    const ref = `note2-omit-${randomUUID()}`;
    const marker = 'OMIT-NEVER-STAGED';
    await expect(
      service.composeEmail(WS, STAGER, {
        contactId: null,
        toAddress: RECIPIENT,
        subject: SUBJECT,
        body: BODY,
        // mode intentionally omitted → defaults to send.
        externalSource: SOURCE,
        externalRef: ref,
        fromMailboxAccountId: mailboxId,
        approvalNote: marker,
      } as ComposeInput),
    ).rejects.toThrow(SEND_REFUSAL_MESSAGE);
    await expect(
      service.composeEmail(WS, STAGER, {
        contactId: null,
        toAddress: RECIPIENT,
        subject: SUBJECT,
        body: BODY,
        externalSource: SOURCE,
        externalRef: ref,
        fromMailboxAccountId: mailboxId,
        approvalNote: marker,
      } as ComposeInput),
    ).rejects.toThrow(BadRequestException);
    expect(
      await prisma.emailMessage.findFirst({ where: { workspaceId: WS, externalRef: ref } }),
    ).toBeNull();
    expect(sendCalls).toHaveLength(0);
  });
});
