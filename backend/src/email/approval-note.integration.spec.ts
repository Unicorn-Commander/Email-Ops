/**
 * EO-APPROVAL-NOTE-1 (integration, REAL PostgreSQL): compose_email's optional
 * `approval_note` — an approver-only note staged WITH a draft for the human
 * reviewer.
 *
 *   - mode=draft + approval_note → stored on the agent-inbox item, returned by
 *     list_agent_inbox (approval_note) and get_agent_inbox_draft (draft.approval_note);
 *   - mode=send + approval_note → 400 with a FIXED message (never silently
 *     dropped); an omitted MCP mode defaults to send, so the same refusal applies;
 *   - a note over 1000 chars is refused even for a draft;
 *   - approving a draft that carries a note sends the message WITHOUT it: the
 *     note never reaches the body, the headers, or anything handed to the mail
 *     engine (the send request is built from the message row alone);
 *   - a replayed compose (same idempotency tuple) returns the EXISTING draft
 *     and keeps the FIRST note.
 *
 * The mail engine is a fake StalwartPort that records every send request, so
 * the "not in the send payload" assertion is made against the real request the
 * approve path built. Fictional example.com data only.
 */
import { randomUUID } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { StalwartSendRequest, StalwartSendResult } from '../stalwart/stalwart.types';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { EmailService } from './email.service';
import { ComposeInput } from './email.types';
import { TEST_DATABASE_URL } from '../../test/test-db';

const SEND_REFUSAL_MESSAGE =
  'approval_note is accepted only with mode=draft: it is a note for the human approver and is never sent to the recipient.';
const LENGTH_REFUSAL_MESSAGE = 'approval_note must be plain text of at most 1000 characters.';

describe('EO-APPROVAL-NOTE-1 — compose_email approval_note (real Postgres, fake engine)', () => {
  let prisma: PrismaService;
  let service: EmailService;
  const sendCalls: StalwartSendRequest[] = [];

  /** Records every send the approve/send paths hand to the engine. */
  const fakeStalwart = {
    name: 'james',
    isConfigured: () => true,
    send: async (_mailbox: string, req: StalwartSendRequest, _transactional: boolean) => {
      sendCalls.push(req);
      const result: StalwartSendResult = {
        accepted: true,
        providerMessageId: `prov-${sendCalls.length}`,
        threadId: `thread-${sendCalls.length}`,
        lane: 'james',
      };
      return result;
    },
  } as unknown as StalwartPort;

  const fakeMailProvider = {
    handles: () => false,
    listInbox: async () => [],
    listThreadMessages: async () => [],
    send: async () => ({ accepted: false, providerMessageId: null, threadId: null, reason: 'test' }),
  } as unknown as MailProviderPort;

  // A dedicated workspace per run so reruns don't collide.
  const WS = `0190a000-7e57-7000-8000-0000${Math.floor(Math.random() * 0xffffff)
    .toString(16)
    .padStart(6, '0')}`;
  const UC_UID = 'uc-approval-note-1';
  const SOURCE = 'customer-ops';
  const CREDS = 'pat:tok-99';

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.upsert({
      where: { id: WS },
      update: {},
      create: { id: WS, slug: `ws-${WS.slice(-6)}`, displayName: 'Approval note test ws' },
    });
    await prisma.mailboxAccount.create({
      data: {
        workspaceId: WS,
        emailAddress: `desk-${WS.slice(-6)}@example.com`,
        displayName: 'Approval note desk',
        isDefault: true,
        postmarkLane: true,
      },
    });
    service = new EmailService(
      prisma,
      fakeStalwart,
      {
        approveCleanupBatch: jest.fn().mockResolvedValue(null),
        undoBatch: jest.fn().mockResolvedValue(null),
      } as unknown as ConnectedAccountsService,
      fakeMailProvider,
    );
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.agentInboxItem.deleteMany({ where: { workspaceId: WS } });
      await prisma.agentActionEvent.deleteMany({ where: { workspaceId: WS } });
      await prisma.emailMessage.deleteMany({ where: { workspaceId: WS } });
      await prisma.mailboxAccount.deleteMany({ where: { workspaceId: WS } });
      await prisma.workspace.deleteMany({ where: { id: WS } });
      await prisma.$disconnect();
    }
  });

  // The fake engine's captured sends are shared across the suite; reset them
  // before every test so each test asserts on the hand-offs ITS OWN actions
  // caused (the approve test is the only one that ever sends).
  beforeEach(() => {
    sendCalls.length = 0;
  });

  const compose = (externalRef: string, input: Partial<ComposeInput>): Promise<any> =>
    service.composeEmail(WS, UC_UID, {
      contactId: null,
      toAddress: 'partner@example.com',
      subject: 'Renewal reminder',
      body: 'Your plan renews on the first.',
      mode: 'draft',
      externalSource: SOURCE,
      externalRef,
      ...input,
    } as ComposeInput);

  it('stages a draft WITH the note; the list and draft views both return it', async () => {
    const ref = `note-roundtrip-${randomUUID()}`;
    const note = 'Balance figures come from the November statement — verify page 2 before sending.';
    const res = await compose(ref, { approvalNote: note, stagedByCredential: CREDS });
    expect(res).toMatchObject({ status: 'pending_approval', mode: 'draft' });
    expect(sendCalls).toHaveLength(0);

    // Stored on the agent-inbox item (the approval surface), not the message.
    const item = await prisma.agentInboxItem.findUniqueOrThrow({ where: { messageId: res.id } });
    expect(item.approvalNote).toBe(note);
    const message = await prisma.emailMessage.findUniqueOrThrow({ where: { id: res.id } });
    expect(message.body).not.toContain('November statement');

    // list_agent_inbox returns it on the item view.
    const listed = await service.listAgentInbox(WS, UC_UID);
    const row = listed.find((entry) => entry.id === item.id);
    expect(row).toBeTruthy();
    expect(row!.approval_note).toBe(note);
    expect(row!.review_note).toBeNull();

    // get_agent_inbox_draft (fenced to the staging credential) returns it too.
    const draft = await service.getAgentInboxDraft(WS, UC_UID, CREDS, SOURCE, ref);
    expect(draft).toMatchObject({ state: 'pending', message_status: 'pending_approval' });
    expect(draft!.approval_note).toBe(note);
  });

  it('a mode=send request carrying approval_note is refused with the fixed message; nothing is written', async () => {
    const ref = `note-send-refused-${randomUUID()}`;
    await expect(
      compose(ref, { mode: 'send', approvalNote: 'must never be sent' }),
    ).rejects.toThrow(SEND_REFUSAL_MESSAGE);
    await expect(
      compose(ref, { mode: 'send', approvalNote: 'must never be sent' }),
    ).rejects.toThrow(BadRequestException);
    expect(
      await prisma.emailMessage.findFirst({ where: { workspaceId: WS, externalRef: ref } }),
    ).toBeNull();
    expect(sendCalls).toHaveLength(0);
  });

  it('a note over 1000 characters is refused even for a draft', async () => {
    const ref = `note-too-long-${randomUUID()}`;
    await expect(compose(ref, { approvalNote: 'x'.repeat(1001) })).rejects.toThrow(
      LENGTH_REFUSAL_MESSAGE,
    );
    expect(
      await prisma.emailMessage.findFirst({ where: { workspaceId: WS, externalRef: ref } }),
    ).toBeNull();
  });

  it('approval sends the message WITHOUT the note: body, headers, and the whole request are clean', async () => {
    const ref = `note-approve-${randomUUID()}`;
    const marker = `APPROVER-ONLY-MARKER-${randomUUID().toUpperCase()}`;
    const res = await compose(ref, { approvalNote: marker });
    const item = await prisma.agentInboxItem.findUniqueOrThrow({ where: { messageId: res.id } });
    expect(item.approvalNote).toBe(marker);
    expect(sendCalls).toHaveLength(0);

    const approved = await service.approveAgentInboxItem(WS, 'uc-approver', item.id, {
      note: 'looks right, send it',
      trustRecipients: true,
    });
    expect(approved?.inbox.state).toBe('approved');
    expect(approved?.message?.status).toBe('sent');
    // The approve response's item view still carries the note (review surface).
    expect(approved?.inbox.approval_note).toBe(marker);

    // Exactly one engine hand-off, and the note is nowhere in it.
    expect(sendCalls).toHaveLength(1);
    const sent = sendCalls[0];
    expect(sent.subject).toBe('Renewal reminder');
    expect(sent.body).toBe('Your plan renews on the first.');
    for (const header of sent.headers ?? []) {
      expect(header.value).not.toContain(marker);
      expect(header.name).not.toContain(marker);
    }
    // Whole-request scan: body, html, headers, attachments — none may carry it.
    expect(JSON.stringify(sent)).not.toContain(marker);

    const msg = await prisma.emailMessage.findUnique({ where: { id: res.id } });
    expect(msg?.status).toBe('SENT');
    expect(msg?.body).not.toContain(marker);
    // A plain-text draft stores no HTML body (bodyHtml stays null); null is
    // not a valid toContain receiver, so collapse it to '' — an existing HTML
    // body would still have to be marker-free.
    expect(msg?.bodyHtml ?? '').not.toContain(marker);
  });

  it('a replayed compose returns the EXISTING draft and keeps the FIRST note', async () => {
    const ref = `note-replay-${randomUUID()}`;
    const first = `First call: the client asked us to hold for the Q4 numbers.`;
    const second = 'Second call: a DIFFERENT note must not replace the first one.';
    const resA = await compose(ref, { approvalNote: first });
    const resB = await compose(ref, { approvalNote: second });
    expect(resB.id).toBe(resA.id);
    expect(sendCalls).toHaveLength(0);

    const item = await prisma.agentInboxItem.findUniqueOrThrow({ where: { messageId: resA.id } });
    expect(item.approvalNote).toBe(first);

    const draft = await service.getAgentInboxDraft(
      WS,
      UC_UID,
      null,
      SOURCE,
      ref,
    );
    expect(draft).toBeNull(); // no credential was staged → fenced to null
    const listed = await service.listAgentInbox(WS, UC_UID);
    expect(listed.find((entry) => entry.id === item.id)?.approval_note).toBe(first);
  });

  // EO-APPROVAL-NOTE-2 (P3-4): a whitespace-only note is blank, so it stores as
  // null exactly like an omitted one (the ReviewPanel shows no note block).
  it('a whitespace-only note on a draft round-trips as null (blank = no note)', async () => {
    const ref = `note-blank-${randomUUID()}`;
    const res = await compose(ref, { approvalNote: '   ', stagedByCredential: CREDS });
    expect(res).toMatchObject({ status: 'pending_approval', mode: 'draft' });

    const item = await prisma.agentInboxItem.findUniqueOrThrow({ where: { messageId: res.id } });
    expect(item.approvalNote).toBeNull();
    const message = await prisma.emailMessage.findUniqueOrThrow({ where: { id: res.id } });
    expect(message.body).toBe('Your plan renews on the first.');

    const listed = await service.listAgentInbox(WS, UC_UID);
    const row = listed.find((entry) => entry.id === item.id);
    expect(row).toBeTruthy();
    expect(row!.approval_note).toBeNull();

    const draft = await service.getAgentInboxDraft(WS, UC_UID, CREDS, SOURCE, ref);
    expect(draft).toMatchObject({ state: 'pending', message_status: 'pending_approval' });
    expect(draft!.approval_note).toBeNull();
  });

  it('a padded note is stored trimmed (leading/trailing whitespace dropped)', async () => {
    const ref = `note-padded-${randomUUID()}`;
    const res = await compose(ref, { approvalNote: '  hold for sign-off  ' });
    const item = await prisma.agentInboxItem.findUniqueOrThrow({ where: { messageId: res.id } });
    expect(item.approvalNote).toBe('hold for sign-off');
    const listed = await service.listAgentInbox(WS, UC_UID);
    expect(listed.find((entry) => entry.id === item.id)?.approval_note).toBe('hold for sign-off');
  });

  it('a mode=send carrying a whitespace-only note is not refused (blank = no note) and sends', async () => {
    const ref = `note-send-blank-${randomUUID()}`;
    const res = await compose(ref, { mode: 'send', approvalNote: '   ' });
    expect(res).toMatchObject({ status: 'sent' });
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0].body).toBe('Your plan renews on the first.');
  });
});
