import { EmailMessageStatus } from '@prisma/client';
import { EmailService } from './email.service';
import { EngineMailProvider } from '../mail-provider/engine-mail-provider';
import { CleanerEngineClient } from '../connected-accounts/connected-accounts.client';

/**
 * EO-ENGINE-UNKNOWN-1 end-to-end at the compose door: a lost Cleaner Engine
 * reply on the external (Gmail/Microsoft) send lane must land the message in
 * UNKNOWN_OUTCOME (the confirmUnknownOutcome gate applies), NOT as a
 * retryable not-sent a plain retry would double-send.
 *
 * Keeps the REAL CleanerEngineClient + REAL EngineMailProvider + REAL
 * callEngine and mocks only fetch (no network, no database).
 * Fictional people and hosts (example.test) only.
 */

const WS = '00000000-0000-4000-8000-000000000c02';
const UC_UID = 'uc-uid-fictional-sender';
const MB_ID = 'mb-gmail-fictional';
const FROM = 'desk@example.test';
const TO = 'jane@example.test';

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

function makeStack(fetchImpl: (url: unknown, init?: unknown) => Promise<unknown>) {
  const config = {
    get: (k: string) =>
      k === 'CLEANER_ENGINE_URL'
        ? 'http://engine.example.com'
        : k === 'CLEANER_ENGINE_TOKEN'
          ? 'engine-secret'
          : undefined,
  };
  const engine = new CleanerEngineClient(config as never);
  const broker = {
    getProviderAccessTokenOutcome: jest
      .fn()
      .mockResolvedValue({ status: 'token', token: 'fictional-token' }),
  };
  const providerPrisma = {
    user: { findFirst: jest.fn().mockResolvedValue({ id: 'user-1', keycloakId: 'kc-1' }) },
  };
  const provider = new EngineMailProvider(engine, broker as never, providerPrisma as never);

  const messages: Record<string, unknown>[] = [];
  let msgSeq = 0;
  const tx: any = {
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
      findFirst: jest.fn(async ({ where }: { where?: Record<string, unknown> }) =>
        where?.id === MB_ID && where?.workspaceId === WS ? mailbox : null,
      ),
    },
    emailMessage: {
      findUnique: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        where?.id ? (messages.find((m) => m.id === where.id) ?? null) : null,
      ),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: `msg-${++msgSeq}`,
          workspaceId: WS,
          threadId: null,
          toAddresses: [],
          ccAddresses: [],
          bccAddresses: [],
          attachments: null,
          sendAttempts: 0,
          sendFailureReason: null,
          providerMessageId: null,
          sentAt: null,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          ...data,
        };
        messages.push(row);
        return row;
      }),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const row = messages.find((m) => m.id === where.id);
          Object.assign(row, data);
          return row;
        },
      ),
    },
    mailContact: { upsert: jest.fn().mockResolvedValue({}) },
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
  jest.spyOn(global, 'fetch').mockImplementation(fetchImpl as never);
  const stalwart: any = { isConfigured: () => true, send: jest.fn() };
  const service = new EmailService(prisma, stalwart, {} as never, provider as never);
  return { service, messages };
}

function composeInput(externalRef: string) {
  return {
    toAddress: TO,
    subject: 'Following up',
    body: 'Hi Jane, following up on Tuesday.',
    mode: 'send' as const,
    externalSource: 'customer-ops',
    externalRef,
    fromMailboxAccountId: MB_ID,
  };
}

describe('external send lane: a lost engine reply is UNKNOWN_OUTCOME, not not-sent (EO-ENGINE-UNKNOWN-1)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('engine reply lost to a timeout abort -> callEngine unknownOutcome, row UNKNOWN_OUTCOME', async () => {
    jest.useFakeTimers();
    try {
      const { service, messages } = makeStack(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            (init as RequestInit).signal?.addEventListener('abort', () =>
              reject(
                Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }),
              ),
            );
          }),
      );
      const pending = service.composeEmail(WS, UC_UID, composeInput('unknown-1'));
      await jest.advanceTimersByTimeAsync(10_001);
      const out = await pending;
      expect(out).toMatchObject({ status: 'unknown_outcome' });
      expect(messages[0]).toMatchObject({
        status: EmailMessageStatus.UNKNOWN_OUTCOME,
        sendFailureReason: 'UNKNOWN_OUTCOME',
        providerMessageId: null,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('engine answers 502 -> row UNKNOWN_OUTCOME, not a retryable FAILED', async () => {
    const { service, messages } = makeStack(async () => ({
      ok: false,
      status: 502,
      json: async () => ({ error: 'bad gateway' }),
      text: async () => 'bad gateway',
    }));
    const out = await service.composeEmail(WS, UC_UID, composeInput('unknown-2'));
    expect(out).toMatchObject({ status: 'unknown_outcome' });
    expect(messages[0]).toMatchObject({ status: EmailMessageStatus.UNKNOWN_OUTCOME });
  });

  it('2xx with a non-JSON body -> row UNKNOWN_OUTCOME', async () => {
    const { service, messages } = makeStack(async () => ({
      ok: true,
      status: 200,
      json: async () => JSON.parse('<html>gateway blurt</html>'),
    }));
    const out = await service.composeEmail(WS, UC_UID, composeInput('unknown-3'));
    expect(out).toMatchObject({ status: 'unknown_outcome' });
    expect(messages[0]).toMatchObject({ status: EmailMessageStatus.UNKNOWN_OUTCOME });
  });

  it('ECONNREFUSED (request provably never left) -> FAILED with engine_unavailable, retryable', async () => {
    const { service, messages } = makeStack(async () => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      });
    });
    const out = await service.composeEmail(WS, UC_UID, composeInput('notsent-1'));
    expect(out).toMatchObject({ status: 'failed' });
    expect(messages[0]).toMatchObject({
      status: EmailMessageStatus.FAILED,
      sendFailureReason: 'engine_unavailable',
    });
  });
});
