import { BadRequestException } from '@nestjs/common';
import { EmailMessageStatus, EmailMode, AgentInboxKind, AgentInboxState } from '@prisma/client';
import { EmailService } from './email.service';

/**
 * AUD-EO-9: with NO mailbox, a send is refused with an actionable reason
 * ("connect a mailbox first"); the recipient (or anyone else) is never used as
 * the From. Covers compose mode=send (the ungoverned path that used
 * `fromAddress ?? input.toAddress`) and approving a mailbox-less staged draft.
 * Drafts may still be staged without a mailbox (existing behaviour).
 * Stateful in-memory DB + mocked transport; fictional example.test data only.
 */

const WS_A = '00000000-0000-4000-8000-00000000090a';
const WS_B = '00000000-0000-4000-8000-00000000090b';
const UC_UID = 'uc-uid-fictional-caller';

type Row = Record<string, unknown>;

interface FakeMailbox extends Row {
  id: string;
  workspaceId: string;
  emailAddress: string;
}

function mailbox(workspaceId: string, id: string, emailAddress: string): FakeMailbox {
  return {
    id,
    workspaceId,
    emailAddress,
    displayName: 'Fictional Desk',
    isDefault: true,
    active: true,
    // SHARED so the per-user mailbox fence (mayActThroughMailbox) passes for any
    // caller without a user lookup; the idempotent-hit path re-checks it.
    ownerKind: 'SHARED',
    ownerKey: null,
    postmarkLane: true,
    provider: 'jmap',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}

/** A stateful in-memory stand-in for the DB models composeEmail touches. */
function makeFakeDb(mailboxes: FakeMailbox[]) {
  const emailMessages: Row[] = [];
  const agentInboxItems: Row[] = [];
  let msgSeq = 0;
  let itemSeq = 0;

  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, want]) => {
      if (want && typeof want === 'object' && 'in' in (want as Record<string, unknown>)) {
        return ((want as { in: unknown[] }).in as unknown[]).includes(row[key]);
      }
      return row[key] === want;
    });

  const tx: any = {
    // resolveMailboxScope: no membership => ungoverned legacy scope (all mailboxes).
    user: { findFirst: jest.fn().mockResolvedValue(null) },
    membership: { findUnique: jest.fn().mockResolvedValue(null) },
    workspace: {
      findUnique: jest.fn().mockResolvedValue({ agentsPaused: false, approvalKeywords: null }),
    },
    agent: { findFirst: jest.fn().mockResolvedValue(null) },
    mailboxAccount: {
      findMany: jest.fn(async ({ where }: { where?: Row }) =>
        mailboxes.filter((m) => matches(m, where ?? {})),
      ),
      findFirst: jest.fn(
        async ({ where }: { where?: Row }) =>
          mailboxes.find((m) => matches(m, where ?? {})) ?? null,
      ),
    },
    emailMessage: {
      // The idempotency lookup, run for real against the persisted rows.
      findUnique: jest.fn(async ({ where }: { where: Row }) => {
        const key = where.workspaceId_externalSource_externalRef as Row | undefined;
        if (key) {
          return (
            emailMessages.find(
              (r) =>
                r.workspaceId === key.workspaceId &&
                r.externalSource === key.externalSource &&
                r.externalRef === key.externalRef,
            ) ?? null
          );
        }
        if (where.id) return emailMessages.find((r) => r.id === where.id) ?? null;
        return null;
      }),
      create: jest.fn(async ({ data }: { data: Row }) => {
        const row: Row = {
          id: `msg-${++msgSeq}`,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          providerMessageId: null,
          sentAt: null,
          ...data,
        };
        emailMessages.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const row = emailMessages.find((r) => r.id === where.id);
        if (!row) throw new Error('emailMessage.update: no such row');
        Object.assign(row, data);
        return row;
      }),
    },
    agentInboxItem: {
      create: jest.fn(async ({ data }: { data: Row }) => {
        const row: Row = {
          id: `item-${++itemSeq}`,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          ...data,
        };
        agentInboxItems.push(row);
        return row;
      }),
    },
    mailContact: { upsert: jest.fn().mockResolvedValue({}) },
    agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
  };

  return { tx, emailMessages, agentInboxItems };
}

/** The outbound transport mock: records every engine send. */
function makeTransport() {
  const sendCalls: Array<{ req: Row; transactional: boolean }> = [];
  const stalwart: any = {
    isConfigured: () => true,
    send: jest.fn(async (_from: string, req: Row, transactional: boolean) => {
      sendCalls.push({ req, transactional });
      return {
        accepted: true,
        providerMessageId: `prov-${sendCalls.length}`,
        threadId: req.inReplyToThreadId ?? `thread-${sendCalls.length}`,
        lane: transactional ? 'postmark' : 'stalwart',
      };
    }),
  };
  return { stalwart, sendCalls };
}

function setup(mailboxes: FakeMailbox[]) {
  const { tx, emailMessages, agentInboxItems } = makeFakeDb(mailboxes);
  const { stalwart, sendCalls } = makeTransport();
  const prisma: any = {
    withWorkspace: jest.fn(async (_ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
      fn(tx),
    ),
    user: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const mailProvider: any = { handles: () => false };
  const service = new EmailService(prisma, stalwart, {} as never, mailProvider as never);
  return { service, tx, emailMessages, agentInboxItems, sendCalls };
}

const send = {
  contactId: null,
  toAddress: 'jane@example.test',
  subject: 'Following up',
  body: 'Hi Jane, checking in.',
  mode: 'send' as const,
  externalSource: 'customer-ops',
  externalRef: 'no-mailbox-1',
};

describe('send with no mailbox (AUD-EO-9)', () => {
  it('compose mode=send in a workspace with no mailbox is refused, nothing recorded or sent', async () => {
    // Org B has a mailbox; org A (the caller) has none. Never borrow B's.
    const { service, emailMessages, sendCalls } = setup([
      mailbox(WS_B, 'mb-b', 'desk-b@example.test'),
    ]);

    const err = await service.composeEmail(WS_A, UC_UID, send).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toMatch(/connect a mailbox/i);
    expect(sendCalls).toHaveLength(0);
    expect(emailMessages).toHaveLength(0);
  });

  it('a draft can still be staged without a mailbox, with no From (never the recipient)', async () => {
    const { service, emailMessages, sendCalls } = setup([]);

    await service.composeEmail(WS_A, UC_UID, { ...send, mode: 'draft' as const });
    expect(emailMessages).toHaveLength(1);
    expect(emailMessages[0].fromAddress).toBeNull();
    // The Message-ID never borrows the recipient's domain; it is minted from
    // the real From at approve time.
    expect(emailMessages[0].outboundMessageId).toBeNull();
    expect(sendCalls).toHaveLength(0);
  });

  it('approving a mailbox-less staged draft is refused and leaves it PENDING', async () => {
    const { service, tx, emailMessages, sendCalls } = setup([]);
    const message = {
      id: 'msg-x',
      workspaceId: WS_A,
      mailboxAccountId: null,
      fromAddress: null,
      toAddress: 'jane@example.test',
      toAddresses: ['jane@example.test'],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Following up',
      body: 'Hi Jane',
      bodyHtml: null,
      kitId: null,
      sendAt: null,
      status: EmailMessageStatus.PENDING_APPROVAL,
      mode: EmailMode.DRAFT,
      sendAttempts: 0,
      outboundMessageId: null,
      attachments: null,
    };
    emailMessages.push(message);
    const item = {
      id: 'item-x',
      workspaceId: WS_A,
      messageId: 'msg-x',
      kind: AgentInboxKind.EMAIL,
      state: AgentInboxState.PENDING,
      payload: null,
      bodySha256: null,
      message,
    };
    tx.agentInboxItem.findFirst = jest.fn().mockResolvedValue(item);
    tx.agentInboxItem.updateMany = jest.fn().mockResolvedValue({ count: 1 });
    tx.agentInboxItem.update = jest.fn();
    tx.emailMessage.updateMany = jest.fn().mockResolvedValue({ count: 1 });

    const err = await service
      .approveAgentInboxItem(WS_A, UC_UID, 'item-x', {})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toMatch(/connect a mailbox/i);
    expect(sendCalls).toHaveLength(0);
    expect(tx.agentInboxItem.updateMany).not.toHaveBeenCalled();
    expect(item.state).toBe(AgentInboxState.PENDING);
  });

  it('bulk approve: a mailbox-less item is refused BEFORE it is stamped APPROVED', async () => {
    const message = (id: string, fromAddress: string | null) => ({
      id: `msg-${id}`,
      mailboxAccountId: null,
      kitId: null,
      sendAt: null,
      fromAddress,
      toAddress: `${id}@recipient.example.test`,
      toAddresses: [`${id}@recipient.example.test`],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Following up',
      body: 'Hi',
      bodyHtml: null,
      attachments: null,
    });
    const item = (id: string, fromAddress: string | null) => ({
      id,
      workspaceId: WS_A,
      messageId: `msg-${id}`,
      kind: AgentInboxKind.EMAIL,
      approvalTier: 'MAILBOX_OWNER',
      payload: null,
      bodySha256: null,
      state: AgentInboxState.PENDING,
      summary: 'Fictional item',
      message: message(id, fromAddress),
    });
    // Org B's mailbox exists but must never be borrowed for org A.
    const otherOrgMailbox = mailbox(WS_B, 'mb-b', 'desk-b@example.test');
    const rows = [item('no-box', null), item('has-from', 'desk-a@example.test')];
    const tx: any = {
      mailboxAccount: {
        findMany: jest.fn(async ({ where }: { where?: Row }) =>
          [otherOrgMailbox].filter(
            (m) => !where?.workspaceId || m.workspaceId === where.workspaceId,
          ),
        ),
        findFirst: jest.fn(async ({ where }: { where?: Row }) =>
          where?.workspaceId === WS_B ? otherOrgMailbox : null,
        ),
      },
      agentSendKit: { findMany: jest.fn().mockResolvedValue([]) },
      emailMessage: {
        count: jest.fn(),
        update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
          const row = rows.find((r) => r.message.id === where.id);
          if (row) Object.assign(row.message, data);
          return row?.message;
        }),
      },
      agentInboxItem: {
        findMany: jest.fn(async () => rows),
        updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
          const row = rows.find((r) => r.id === where.id && r.state === where.state);
          if (!row) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        }),
        update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
          const row = rows.find((r) => r.id === where.id);
          if (row) Object.assign(row, data);
          return row;
        }),
      },
      agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma: any = {
      withWorkspace: jest.fn(
        async (_ws: string, _uid: string | null, fn: (t: unknown) => unknown) => fn(tx),
      ),
    };
    const service = new EmailService(prisma, {} as never, {} as never, {} as never);

    const result = await service.bulkApproveAgentInboxItems(
      WS_A,
      'human-reviewer',
      ['no-box', 'has-from'],
      null,
      false,
      false,
    );

    const byId = new Map(result.items.map((r: any) => [r.item_id, r]));
    expect(byId.get('no-box')).toMatchObject({ status: 'refused' });
    expect(String((byId.get('no-box') as any).reason)).toMatch(/connect a mailbox/i);
    expect(rows[0].state).toBe(AgentInboxState.PENDING);
    expect(
      tx.agentInboxItem.updateMany.mock.calls.some(([arg]: any[]) => arg.where.id === 'no-box'),
    ).toBe(false);
    // The item with a real From still schedules.
    expect(rows[1].state).toBe(AgentInboxState.APPROVED);
  });
});
