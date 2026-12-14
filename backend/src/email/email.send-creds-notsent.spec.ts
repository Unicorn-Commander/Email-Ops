import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { AgentInboxKind, AgentInboxState, EmailMessageStatus, EmailMode, Prisma } from '@prisma/client';
import { EmailService } from './email.service';
import { EngineMailProvider } from '../mail-provider/engine-mail-provider';

/**
 * EO-SEND-CREDS-NOTSENT-1: a mailbox credential-check outage on the send paths
 * is a DEFINITE "not sent, retryable", never an "unknown outcome".
 *
 * Since #220, credentialsForUser throws a retryable 503 (code
 * mailbox_credentials_unavailable) on a database or broker outage. On both send
 * doors (compose mode=send and agent-inbox approval) that throw happens BEFORE
 * anything is handed to a provider or engine, so the mail provably never left.
 * The surrounding catch blocks must stamp a definite not-sent result with the
 * fixed code (the draft/approval left retryable), while every OTHER error
 * keeps the unknown-outcome handling.
 *
 * These specs keep the REAL callEngine + REAL EngineMailProvider + REAL
 * credentialsForUser and mock only the seams beneath them:
 *
 *   - the user lookup the credential check performs (a failing lookup is the
 *     database outage credentialsForUser turns into the 503);
 *   - the Keycloak broker outcome (the broker-outage half of the same path);
 *   - the engine transport (engine.sendMail = the provider hand-off, which
 *     must run 0 times when the credential check dies).
 *
 * Fictional people and hosts (example.test) only. No network, no database.
 */

const WS = '00000000-0000-4000-8000-000000000c01';
const UC_UID = 'uc-uid-fictional-sender';
const MB_ID = 'mb-gmail-fictional';
const FROM = 'desk@example.test';
const TO = 'jane@example.test';
const BODY = 'Hi Jane, following up on Tuesday.';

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
  /** The engine hand-off (default: accepted; a REJECTION is "after the engine call"). */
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

/** A stateful in-memory stand-in for the DB models compose mode=send touches. */
function makeComposeDb() {
  const messages: Record<string, unknown>[] = [];
  let msgSeq = 0;
  const tx: any = {
    // resolveMailboxScope: no membership => ungoverned legacy scope.
    user: { findFirst: jest.fn().mockResolvedValue(null) },
    membership: { findUnique: jest.fn().mockResolvedValue(null) },
    workspace: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ agentsPaused: false, approvalKeywords: null, status: 'active' }),
    },
    agent: { findFirst: jest.fn().mockResolvedValue(null) },
    mailboxAccount: {
      findMany: jest.fn(async ({ where }: { where?: Record<string, unknown> }) =>
        where?.workspaceId === WS ? [mailbox] : [],
      ),
      findFirst: jest.fn(
        async ({ where }: { where?: Record<string, unknown> }) =>
          where?.id === MB_ID && where?.workspaceId === WS ? mailbox : null,
      ),
    },
    emailMessage: {
      findUnique: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const key = where.workspaceId_externalSource_externalRef as
          | { workspaceId: string; externalSource: string; externalRef: string }
          | undefined;
        if (key) {
          return (
            messages.find(
              (m) =>
                m.workspaceId === key.workspaceId &&
                m.externalSource === key.externalSource &&
                m.externalRef === key.externalRef,
            ) ?? null
          );
        }
        if (where.id) return messages.find((m) => m.id === where.id) ?? null;
        return null;
      }),
      // The send-cap window read (no counted rows in this fictional workspace).
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `msg-${++msgSeq}`,
          workspaceId: WS,
          threadId: null,
          externalSource: null,
          externalRef: null,
          toAddresses: [],
          ccAddresses: [],
          bccAddresses: [],
          attachments: null,
          sendAttempts: 0,
          sendFailureReason: null,
          providerMessageId: null,
          outboundMessageId: null,
          sentAt: null,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          ...data,
        };
        messages.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const row = messages.find((m) => m.id === where.id);
        if (!row) throw new Error('emailMessage.update: no such row');
        Object.assign(row, data);
        return row;
      }),
    },
    mailContact: { upsert: jest.fn().mockResolvedValue({}) },
    agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
    // assertWorkspaceSendCap: the advisory-lock read/write answers clean.
    $queryRaw: jest.fn().mockResolvedValue([{ v: '0' }]),
    $executeRawUnsafe: jest.fn().mockResolvedValue(1),
    $executeRaw: jest.fn().mockResolvedValue(1),
  };
  const prisma: any = {
    withWorkspace: jest.fn(async (_ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
      fn(tx),
    ),
  };
  return { tx, messages, prisma };
}

function composeInput(externalRef: string) {
  return {
    toAddress: TO,
    subject: 'Following up',
    body: BODY,
    mode: 'send' as const,
    externalSource: 'customer-ops',
    externalRef,
    fromMailboxAccountId: MB_ID,
  };
}

describe('compose mode=send: a credential-check outage is a definite not-sent, not unknown (EO-SEND-CREDS-NOTSENT-1)', () => {
  it('a database outage in the credential check leaves the message FAILED with the fixed code, nothing handed to a provider', async () => {
    const { messages, prisma } = makeComposeDb();
    const lane = makeProviderLane({
      // The credential check's user lookup fails: the #220 503 (code
      // mailbox_credentials_unavailable) is what reaches the send door.
      userFindFirst: async () => {
        throw new Error('ECONNREFUSED: fictional database down');
      },
    });
    const stalwart: any = { isConfigured: () => true, send: jest.fn() };
    const service = new EmailService(prisma, stalwart, {} as never, lane.provider as never);

    const out = await service.composeEmail(WS, UC_UID, composeInput('creds-outage-1'));

    expect(lane.engine.sendMail).not.toHaveBeenCalled();
    expect(stalwart.send).not.toHaveBeenCalled();
    expect(out).toMatchObject({ status: 'failed' });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      status: EmailMessageStatus.FAILED,
      sendFailureReason: 'mailbox_credentials_unavailable',
      providerMessageId: null,
    });
  });

  it('a broker outage in the credential check is the same definite not-sent verdict', async () => {
    const { messages, prisma } = makeComposeDb();
    const lane = makeProviderLane({
      userFindFirst: async () => ({ id: 'user-1', keycloakId: 'kc-1' }),
      brokerOutcome: { status: 'unavailable' },
    });
    const service = new EmailService(prisma, {} as never, {} as never, lane.provider as never);

    const out = await service.composeEmail(WS, UC_UID, composeInput('creds-outage-2'));

    expect(lane.engine.sendMail).not.toHaveBeenCalled();
    expect(out).toMatchObject({ status: 'failed' });
    expect(messages[0]).toMatchObject({
      status: EmailMessageStatus.FAILED,
      sendFailureReason: 'mailbox_credentials_unavailable',
    });
  });

  it('recognises the 503 by its code, not its message text', async () => {
    const { messages, prisma } = makeComposeDb();
    const lane = makeProviderLane({ userFindFirst: async () => ({ id: 'user-1', keycloakId: 'kc-1' }) });
    // Same code, unrelated text: the verdict must still be the definite one.
    lane.provider.send = jest
      .fn()
      .mockRejectedValue(
        new ServiceUnavailableException({
          code: 'mailbox_credentials_unavailable',
          message: 'Fictional text that must not matter',
        }),
      ) as never;
    const service = new EmailService(prisma, {} as never, {} as never, lane.provider as never);

    const out = await service.composeEmail(WS, UC_UID, composeInput('creds-outage-3'));

    expect(lane.engine.sendMail).not.toHaveBeenCalled();
    expect(out).toMatchObject({ status: 'failed' });
    expect(messages[0]).toMatchObject({
      status: EmailMessageStatus.FAILED,
      sendFailureReason: 'mailbox_credentials_unavailable',
    });
  });

  it('a DIFFERENT 503 code is not the credential-check verdict: unknown outcome stays', async () => {
    const { messages, prisma } = makeComposeDb();
    const lane = makeProviderLane({ userFindFirst: async () => ({ id: 'user-1', keycloakId: 'kc-1' }) });
    lane.provider.send = jest
      .fn()
      .mockRejectedValue(
        new ServiceUnavailableException({
          code: 'some_other_outage',
          message: 'Fictional other outage',
        }),
      ) as never;
    const service = new EmailService(prisma, {} as never, {} as never, lane.provider as never);

    const out = await service.composeEmail(WS, UC_UID, composeInput('creds-outage-4'));

    expect(out).toMatchObject({ status: 'unknown_outcome' });
    expect(messages[0]).toMatchObject({ status: EmailMessageStatus.UNKNOWN_OUTCOME });
  });

  it('an error thrown AFTER the engine call keeps unknownOutcome true', async () => {
    const { messages, prisma } = makeComposeDb();
    const lane = makeProviderLane({
      userFindFirst: async () => ({ id: 'user-1', keycloakId: 'kc-1' }),
      // The credential check passed; the hand-off itself blew up: the mail may
      // have left, so this stays an unknown outcome.
      sendMail: async () => {
        throw new Error('Fictional upstream failure after submit');
      },
    });
    const service = new EmailService(prisma, {} as never, {} as never, lane.provider as never);

    const out = await service.composeEmail(WS, UC_UID, composeInput('creds-outage-5'));

    expect(lane.engine.sendMail).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ status: 'unknown_outcome' });
    expect(messages[0]).toMatchObject({
      status: EmailMessageStatus.UNKNOWN_OUTCOME,
      sendFailureReason: 'UNKNOWN_OUTCOME',
    });
  });
});

describe('agent-inbox approve: a credential-check outage is a definite not-sent, retryable (EO-SEND-CREDS-NOTSENT-1)', () => {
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
      subject: 'Following up',
      body: BODY,
      preview: null,
      bodyHtml: null,
      attachments: null,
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
      summary: 'Following up',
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
    return { item, message, tx, prisma };
  }

  it('a database outage in the credential check refuses with the fixed code, leaves the item PENDING, and the retry sends', async () => {
    const { item, message, prisma } = makeApproveDb();
    const lane = makeProviderLane({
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

    // The outage clears: the SAME approver retries and the draft goes out.
    lane.providerPrisma.user.findFirst.mockResolvedValue({ id: 'user-1', keycloakId: 'kc-1' });
    const out = await service.approveAgentInboxItem(WS, UC_UID, 'item-1', { trustRecipients: false });
    expect(lane.engine.sendMail).toHaveBeenCalledTimes(1);
    expect(item.state).toBe(AgentInboxState.APPROVED);
    expect(message).toMatchObject({ status: EmailMessageStatus.SENT });
    expect(out).toMatchObject({
      inbox: expect.objectContaining({ state: 'approved' }),
      message: expect.objectContaining({ status: 'sent' }),
    });
  });

  it('a broker outage in the credential check is the same definite not-sent verdict', async () => {
    const { item, message, prisma } = makeApproveDb();
    const lane = makeProviderLane({
      userFindFirst: async () => ({ id: 'user-1', keycloakId: 'kc-1' }),
      brokerOutcome: { status: 'unavailable' },
    });
    const service = new EmailService(prisma, {} as never, {} as never, lane.provider as never);

    const err = await service
      .approveAgentInboxItem(WS, UC_UID, 'item-1', { trustRecipients: false })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toBe('mailbox_credentials_unavailable');
    expect(lane.engine.sendMail).not.toHaveBeenCalled();
    expect(item.state).toBe(AgentInboxState.PENDING);
    expect(message).toMatchObject({
      status: EmailMessageStatus.FAILED,
      sendFailureReason: 'mailbox_credentials_unavailable',
    });
  });

  it('an error thrown AFTER the engine call keeps unknownOutcome true and the explicit-confirmation gate', async () => {
    const { item, message, prisma } = makeApproveDb();
    const lane = makeProviderLane({
      userFindFirst: async () => ({ id: 'user-1', keycloakId: 'kc-1' }),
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

    // The unknown outcome still requires an explicit confirm to retry.
    await expect(
      service.approveAgentInboxItem(WS, UC_UID, 'item-1', { trustRecipients: false }),
    ).rejects.toThrow('Check Sent');
    expect(lane.engine.sendMail).toHaveBeenCalledTimes(1);
  });
});
