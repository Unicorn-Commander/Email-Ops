/**
 * EO-TXN-1 (integration, REAL PostgreSQL): a DATABASE failure inside one of
 * buildAgentComposeContext's reads must not poison the caller's compose tx.
 *
 * The context builder runs its five reads on the CALLER's compose transaction.
 * When one fails IN THE DATABASE (timeout, deadlock, lost connection),
 * PostgreSQL has already aborted the transaction; the old catch swallowed the
 * real cause and returned the fail-safe Class-A context, so the very next
 * write (the draft row) died with 25P02 "current transaction is aborted" and
 * compose_email answered 500 with the true cause only in a warn log. The fix
 * re-throws DATABASE errors from that catch (compose fails with the real
 * cause, nothing is written) and keeps the Class-A fail-safe for NON-database
 * errors only.
 *
 * The failing read is forced for real: the tx client is wrapped so the context
 * builder's mailDomain.findMany executes a real SELECT against a missing
 * relation (42P01) INSIDE the interactive transaction — SQLite and mocks
 * cannot show 25P02. Fictional example.com data only.
 */
import { randomUUID } from 'crypto';
import { AgentAutonomyLevel } from '@prisma/client';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { EmailService } from './email.service';
import { ComposeInput } from './email.types';
import { TEST_DATABASE_URL } from '../../test/test-db';

/** Which context read failure to inject (off = healthy control). */
type Poison = 'off' | 'db' | 'plain';

/** A sovereign-only fake provider: handles() false → the Stalwart path is used. */
const fakeMailProvider = {
  handles: () => false,
  listInbox: async () => [],
  listThreadMessages: async () => [],
  send: async () => ({ accepted: false, providerMessageId: null, threadId: null, reason: 'test' }),
} as unknown as MailProviderPort;

/** Draft-only fake Stalwart: the L1 external send is always coerced to a draft. */
const fakeStalwart = {
  name: 'james',
  isConfigured: () => true,
  send: async () => {
    throw new Error('EO-TXN-1: the transport must never be reached (draft staging only)');
  },
  listThreads: async () => [],
  listMessages: async () => [],
} as unknown as StalwartPort;

describe('EO-TXN-1 — compose context DB error vs the compose tx (real Postgres)', () => {
  let prisma: PrismaService;
  let service: EmailService;
  let poison: Poison = 'off';

  const WS = `0190a000-7e57-7000-8000-00${Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, '0')}t1`;
  const UC_UID = 'uc-eo-txn1';
  const AGENT_KEY = 'eo-txn1-bot';

  /**
   * Wrap the transaction client so the context builder's mailDomain.findMany
   * fails on purpose: 'db' runs a REAL failing statement inside the same
   * interactive transaction (Postgres aborts it → later statements get 25P02);
   * 'plain' throws a non-database error before any statement runs.
   */
  const wrapTx = (tx: WorkspaceTxClient): WorkspaceTxClient =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop === 'mailDomain') {
          return {
            findMany: async (args: unknown) => {
              if (poison === 'db') {
                await target.$queryRaw`SELECT id FROM "eo_txn1_no_such_relation"`;
                throw new Error('the poisoned read unexpectedly succeeded');
              }
              if (poison === 'plain') {
                throw new TypeError('compose context builder bug (not a database error)');
              }
              return target.mailDomain.findMany(args as never);
            },
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

  const compose = (externalRef: string) =>
    service.composeEmail(WS, UC_UID, {
      contactId: null,
      toAddress: 'partner@ext.example.com',
      subject: 'EO-TXN-1',
      body: 'context read failure',
      mode: 'send',
      externalSource: AGENT_KEY,
      externalRef,
      draftedBy: AGENT_KEY,
    } as ComposeInput);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();

    // The service sees this wrapper: every withWorkspace() callback receives
    // the poisoned tx client. Everything else delegates untouched.
    const servicePrisma = new Proxy(prisma, {
      get(target, prop, receiver) {
        if (prop === 'withWorkspace') {
          return (
            workspaceId: string,
            ucUid: string | null | undefined,
            fn: (tx: WorkspaceTxClient) => unknown,
            options?: Parameters<PrismaService['withWorkspace']>[3],
          ) =>
            target.withWorkspace(
              workspaceId,
              ucUid,
              (tx) => fn(wrapTx(tx)) as never,
              options,
            );
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaService;

    const connectedAccounts = {
      approveCleanupBatch: jest.fn(),
      undoBatch: jest.fn(),
    } as unknown as ConnectedAccountsService;
    service = new EmailService(servicePrisma, fakeStalwart, connectedAccounts, fakeMailProvider);

    await prisma.workspace.upsert({
      where: { id: WS },
      update: {},
      create: { id: WS, slug: `ws-${WS.slice(-8)}`, displayName: 'EO-TXN-1 ws' },
    });
    await prisma.mailboxAccount.create({
      data: { workspaceId: WS, emailAddress: `desk-${WS.slice(-6)}@example.com`, isDefault: true },
    });
    // A REGISTERED active agent + mode=send is what routes composeEmail
    // through buildAgentComposeContext (email.service.ts).
    await prisma.agent.create({
      data: {
        workspaceId: WS,
        key: AGENT_KEY,
        displayName: 'EO-TXN-1 Bot',
        autonomyLevel: AgentAutonomyLevel.L1_APPROVE_TO_SEND,
      },
    });
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.agentInboxItem.deleteMany({ where: { workspaceId: WS } });
      await prisma.agentActionEvent.deleteMany({ where: { workspaceId: WS } });
      await prisma.emailMessage.deleteMany({ where: { workspaceId: WS } });
      await prisma.agent.deleteMany({ where: { workspaceId: WS } });
      await prisma.mailboxAccount.deleteMany({ where: { workspaceId: WS } });
      await prisma.workspace.deleteMany({ where: { id: WS } });
      await prisma.$disconnect();
    }
  });

  afterEach(() => {
    poison = 'off';
  });

  it('control: a healthy context build stages the draft as usual', async () => {
    const ref = `txn1-ok-${randomUUID()}`;
    const res = await compose(ref);
    // L1 agent + external recipient → the matrix stages a draft.
    expect(res.mode).toBe('draft');
    const row = await prisma.emailMessage.findFirst({
      where: { workspaceId: WS, externalRef: ref },
    });
    expect(row).toBeTruthy();
  });

  it('control: a NON-database error in the context still gives the fail-safe draft', async () => {
    poison = 'plain';
    const ref = `txn1-plain-${randomUUID()}`;
    const res = await compose(ref);
    // Fail-safe Class-A context → the send is staged, never blocked.
    expect(res.mode).toBe('draft');
    const row = await prisma.emailMessage.findFirst({
      where: { workspaceId: WS, externalRef: ref },
    });
    expect(row).toBeTruthy();
  });

  it('a DATABASE error in a context read fails compose with the REAL cause, not 25P02', async () => {
    poison = 'db';
    const ref = `txn1-db-${randomUUID()}`;
    const err = await compose(ref).then(
      (res) => {
        throw new Error(`compose must fail on a DB error, got ${JSON.stringify(res)}`);
      },
      (e: unknown) => e as Error,
    );
    const message = String(err.message);
    // The real cause (the aborted read) surfaces to the caller…
    expect(message).toMatch(/42P01|eo_txn1_no_such_relation/);
    // …instead of the poisoned-tx symptom that masked it on main.
    expect(message).not.toMatch(/25P02|current transaction is aborted/i);
    // Nothing was written: the compose tx rolled back as one unit.
    const row = await prisma.emailMessage.findFirst({
      where: { workspaceId: WS, externalRef: ref },
    });
    expect(row).toBeNull();
  });
});
