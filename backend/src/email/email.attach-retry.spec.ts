import { BadRequestException } from '@nestjs/common';
import { AgentInboxKind, AgentInboxState, EmailMessageStatus, EmailMode, Prisma } from '@prisma/client';
import { EmailService } from './email.service';
import { EngineMailProvider } from '../mail-provider/engine-mail-provider';

/**
 * EO-ATTACH-RETRY-1: staged outbound attachment rows must be consumed (deleted)
 * only AFTER the provider ACCEPTED the message (or the outcome is unknown and
 * the bytes may have left). A definite not-sent BEFORE the hand-off (the
 * credential-check 503, account_not_connected, engine_unavailable) must leave
 * every row, so the retry the approver is offered can still send the mail WITH
 * its files instead of answering "attachment document is no longer readable".
 *
 * These specs keep the REAL callEngine + REAL EngineMailProvider and mock only
 * the seams beneath them:
 *
 *   - the stateful in-memory outbound_attachments table (the rows a provider
 *     upload staged, addressed by the row id as blob_id);
 *   - the user lookup the credential check performs (a failing lookup is the
 *     database outage credentialsForUser turns into the 503);
 *   - the Keycloak broker outcome (not-linked = the REAL "not connected");
 *   - the engine transport (engine.sendMail = the provider hand-off).
 *
 * Fictional people and hosts (example.test) only. No network, no database.
 */

const WS = '00000000-0000-4000-8000-000000000c02';
const UC_UID = 'uc-uid-fictional-approver';
const MB_ID = 'mb-gmail-fictional';
const FROM = 'desk@example.test';
const TO = 'jane@example.test';
const BODY = 'Hi Jane, the report is attached.';
const ATTACH_ID = 'outbound-attachment-1';
const ATTACH_BYTES = Buffer.from('fictional attachment bytes, nothing confidential');

const mailbox = {
  id: MB_ID,
  workspaceId: WS,
  emailAddress: FROM,
  displayName: 'Fictional Desk',
  ownerKind: 'SHARED',
  ownerKey: 'kc-sub-fictional-owner',
  provider: 'gmail',
  postmarkLane: false,
  isDefault: true,
  active: true,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

/**
 * The REAL provider lane: EngineMailProvider over a mocked engine transport +
 * mocked broker, with the credential check's user lookup as the outage seam.
 */
function makeProviderLane(opts: {
  /** The credential check's user lookup (reject = the database outage). */
  userFindFirst: () => Promise<unknown>;
  /** The broker verdict (default: a token, so authFor succeeds). */
  brokerOutcome?: unknown;
  /** The engine hand-off (default: accepted; a throw is "after the engine call"). */
  sendMail?: () => Promise<unknown>;
}) {
  const engine = {
    isConfigured: () => true,
    sendMail: jest.fn().mockImplementation(opts.sendMail ?? (async () => ({
      accepted: true,
      provider_message_id: 'fictional-gmail-message',
      thread_id: 'fictional-thread',
      reason: null,
    }))),
  };
  const broker = {
    getProviderAccessTokenOutcome: jest.fn().mockResolvedValue(
      opts.brokerOutcome ?? { status: 'token', token: 'fictional-token' },
    ),
  };
  const providerPrisma = {
    user: { findFirst: jest.fn().mockImplementation(opts.userFindFirst) },
  };
  const provider = new EngineMailProvider(
    engine as never,
    broker as never,
    providerPrisma as never,
  );
  return { provider, engine, broker, providerPrisma };
}

interface StagedAttachmentRow {
  id: string;
  workspaceId: string;
  mailboxId: string;
  filename: string;
  mimeType: string;
  size: number;
  bytes: Buffer;
}

/** A stateful in-memory stand-in for the DB models the approve door touches. */
function makeApproveDb() {
  const message = {
    id: 'message-item-1',
    workspaceId: WS,
    mailboxAccountId: MB_ID,
    kitId: null,
    sendAt: null as Date | null,
    threadId: null,
    status: EmailMessageStatus.PENDING_APPROVAL,
    mode: EmailMode.DRAFT,
    direction: 'SENT',
    fromAddress: FROM,
    toAddress: TO,
    toAddresses: [TO],
    ccAddresses: [],
    bccAddresses: [],
    subject: 'Report',
    body: BODY,
    preview: null,
    bodyHtml: null,
    attachments: [
      { blob_id: ATTACH_ID, name: 'report.pdf', type: 'application/pdf' },
    ] as Prisma.JsonValue,
    inReplyToThreadId: null,
    providerMessageId: null,
    outboundMessageId: '<stable@example.test>',
    sendAttempts: 0,
    sendFailureReason: null as string | null,
    sentAt: null,
    createdAt: new Date('2026-11-01T12:00:00.000Z'),
  };
  const item = {
    id: 'item-1',
    workspaceId: WS,
    messageId: message.id,
    kind: AgentInboxKind.EMAIL,
    approvalTier: 'MAILBOX_OWNER',
    approvalReason: null,
    state: AgentInboxState.PENDING,
    draftedBy: 'fictional-agent',
    summary: 'Report',
    payload: null as Prisma.JsonValue,
    bodySha256: null,
    sentBodySha256: null,
    editedBeforeSend: null,
    factualCorrection: null,
    reviewedByUcUid: null,
    reviewedAt: null,
    reviewNote: null,
    createdAt: new Date('2026-11-01T12:00:00.000Z'),
    message,
  };
  // The staged bytes the provider upload wrote (the row id is the blob_id).
  const attachments: StagedAttachmentRow[] = [
    {
      id: ATTACH_ID,
      workspaceId: WS,
      mailboxId: MB_ID,
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      size: ATTACH_BYTES.length,
      bytes: ATTACH_BYTES,
    },
  ];
  const apply = (row: Record<string, unknown>, data: Record<string, unknown>) => {
    const previousAttempts = row.sendAttempts;
    Object.assign(row, data);
    if (typeof data.sendAttempts === 'object' && data.sendAttempts !== null) {
      row.sendAttempts = previousAttempts + 1;
    }
  };
  const tx: any = {
    user: { findFirst: jest.fn().mockResolvedValue(null) },
    membership: { findUnique: jest.fn().mockResolvedValue(null) },
    workspace: {
      findUnique: jest.fn().mockResolvedValue({ status: 'active' }),
    },
    mailboxAccount: {
      findMany: jest.fn(async ({ where }: { where?: Record<string, unknown> }) =>
        where?.workspaceId === WS ? [mailbox] : [],
      ),
      findFirst: jest.fn(
        async ({ where }: { where?: Record<string, unknown> }) =>
          where?.id === MB_ID && where?.workspaceId === WS ? mailbox : null,
      ),
    },
    outboundAttachment: {
      findMany: jest.fn(async ({ where }: { where: Record<string, any> }) =>
        attachments.filter(
          (row) =>
            Array.isArray(where.id?.in) &&
            where.id.in.includes(row.id) &&
            (where.mailboxId === undefined || row.mailboxId === where.mailboxId),
        ),
      ),
      deleteMany: jest.fn(async ({ where }: { where: Record<string, any> }) => {
        const ids = new Set(Array.isArray(where.id?.in) ? where.id.in : []);
        const survivors = attachments.filter(
          (row) =>
            !ids.has(row.id) ||
            (where.mailboxId !== undefined && row.mailboxId !== where.mailboxId),
        );
        const count = attachments.length - survivors.length;
        attachments.length = 0;
        attachments.push(...survivors);
        return { count };
      }),
    },
    agentInboxItem: {
      findFirst: jest.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          where.id === item.id && where.workspaceId === WS ? item : null,
      ),
      updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (where.id !== item.id || where.workspaceId !== WS) return { count: 0 };
        if (where.state && item.state !== where.state) return { count: 0 };
        Object.assign(item, data);
        return { count: 1 };
      }),
      update: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (where.id !== item.id) return null;
        Object.assign(item, data);
        return item;
      }),
    },
    emailMessage: {
      findUnique: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        where.id === message.id ? message : null,
      ),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (where.id !== message.id) return null;
        apply(message, data);
        return message;
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (where.id !== message.id) return { count: 0 };
        if (where.status && message.status !== where.status) return { count: 0 };
        apply(message, data);
        return { count: 1 };
      }),
    },
    agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
    $queryRaw: jest.fn().mockResolvedValue([{ v: '0' }]),
    $executeRawUnsafe: jest.fn().mockResolvedValue(1),
    $executeRaw: jest.fn().mockResolvedValue(1),
  };
  const prisma: any = {
    withWorkspace: jest.fn(async (_ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
      fn(tx),
    ),
  };
  return { item, message, attachments, tx, prisma };
}

describe('approve: staged outbound attachments survive a definite not-sent, consumed on accept (EO-ATTACH-RETRY-1)', () => {
  it('a credential-check outage on an attachment-bearing approval keeps the rows, and the retry sends WITH the attachment', async () => {
    const { item, message, attachments, prisma } = makeApproveDb();
    const lane = makeProviderLane({
      // The credential check's user lookup fails: the 503 (code
      // mailbox_credentials_unavailable) is what reaches the send door.
      userFindFirst: async () => {
        throw new Error('ECONNREFUSED: fictional database down');
      },
    });
    const service = new EmailService(prisma, {} as never, {} as never, lane.provider as never);

    const err = await service
      .approveAgentInboxItem(WS, UC_UID, 'item-1', { trustRecipients: false })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toBe('mailbox_credentials_unavailable');
    expect(lane.engine.sendMail).not.toHaveBeenCalled();
    // Definite not-sent, retryable: the claim is released back to PENDING and
    // the message carries the fixed code, never the unknown-outcome wording.
    expect(item.state).toBe(AgentInboxState.PENDING);
    expect(message).toMatchObject({
      status: EmailMessageStatus.FAILED,
      sendFailureReason: 'mailbox_credentials_unavailable',
      providerMessageId: null,
    });
    // The core of this ticket: the staged rows SURVIVE the definite not-sent,
    // so the retry the approver is offered still has the bytes to send.
    expect(attachments).toHaveLength(1);

    // The outage clears: the SAME approver retries and the mail goes out WITH
    // the staged file (the pre-fix retry answered "attachment document is no
    // longer readable; nothing was sent" because the rows were already gone).
    lane.providerPrisma.user.findFirst.mockResolvedValue({ id: 'user-1', keycloakId: 'kc-1' });
    const out = await service.approveAgentInboxItem(WS, UC_UID, 'item-1', { trustRecipients: false });
    expect(lane.engine.sendMail).toHaveBeenCalledTimes(1);
    expect(lane.engine.sendMail.mock.calls[0][2].attachments).toEqual([
      {
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        contentBase64: ATTACH_BYTES.toString('base64'),
      },
    ]);
    expect(item.state).toBe(AgentInboxState.APPROVED);
    expect(message).toMatchObject({ status: EmailMessageStatus.SENT });
    // Consumed only because the provider ACCEPTED the message.
    expect(attachments).toHaveLength(0);
    expect(out).toMatchObject({
      inbox: expect.objectContaining({ state: 'approved' }),
      message: expect.objectContaining({ status: 'sent' }),
    });
  });

  it('account_not_connected keeps the staged rows for the retry', async () => {
    const { item, message, attachments, prisma } = makeApproveDb();
    const lane = makeProviderLane({
      userFindFirst: async () => ({ id: 'user-1', keycloakId: 'kc-1' }),
      // A REAL negative (the account is not linked), not an outage: the
      // credential check answers null and the provider refuses before any
      // hand-off.
      brokerOutcome: { status: 'not-linked' },
    });
    const service = new EmailService(prisma, {} as never, {} as never, lane.provider as never);

    const err = await service
      .approveAgentInboxItem(WS, UC_UID, 'item-1', { trustRecipients: false })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toBe('account_not_connected');
    expect(lane.engine.sendMail).not.toHaveBeenCalled();
    expect(item.state).toBe(AgentInboxState.PENDING);
    expect(message).toMatchObject({
      status: EmailMessageStatus.FAILED,
      sendFailureReason: 'account_not_connected',
    });
    expect(attachments).toHaveLength(1);
  });

  it('an accepted send consumes the staged rows', async () => {
    const { item, message, attachments, prisma } = makeApproveDb();
    const lane = makeProviderLane({ userFindFirst: async () => ({ id: 'user-1', keycloakId: 'kc-1' }) });
    const service = new EmailService(prisma, {} as never, {} as never, lane.provider as never);

    const out = await service.approveAgentInboxItem(WS, UC_UID, 'item-1', { trustRecipients: false });
    expect(lane.engine.sendMail).toHaveBeenCalledTimes(1);
    expect(item.state).toBe(AgentInboxState.APPROVED);
    expect(message).toMatchObject({
      status: EmailMessageStatus.SENT,
      sendFailureReason: null,
      providerMessageId: 'fictional-gmail-message',
    });
    // Consume-on-send intent preserved: an accepted send deletes the rows.
    expect(attachments).toHaveLength(0);
    expect(out).toMatchObject({
      inbox: expect.objectContaining({ state: 'approved' }),
      message: expect.objectContaining({ status: 'sent' }),
    });
  });

  it('an unknown outcome after the engine call consumes the rows, so a blind retry cannot double-send the bytes', async () => {
    const { item, message, attachments, prisma } = makeApproveDb();
    const lane = makeProviderLane({
      userFindFirst: async () => ({ id: 'user-1', keycloakId: 'kc-1' }),
      // The credential check passed; the hand-off itself blew up: the mail may
      // have left, so this stays an unknown outcome.
      sendMail: async () => {
        throw new Error('Fictional upstream failure after submit');
      },
    });
    const service = new EmailService(prisma, {} as never, {} as never, lane.provider as never);

    const err = await service
      .approveAgentInboxItem(WS, UC_UID, 'item-1', { trustRecipients: false })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toContain('may have been sent');
    expect(lane.engine.sendMail).toHaveBeenCalledTimes(1);
    expect(item.state).toBe(AgentInboxState.PENDING);
    expect(message).toMatchObject({ status: EmailMessageStatus.UNKNOWN_OUTCOME });
    // The bytes may have left: they are consumed so the retry the approver is
    // offered cannot re-send the same file (no double send of bytes).
    expect(attachments).toHaveLength(0);
  });
});
