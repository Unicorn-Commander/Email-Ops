import { AgentInboxState, SmsDeliveryStatus, SmsMode } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TwilioPort } from '../twilio/twilio.port';
import { TwilioSendRequest, TwilioSendResult } from '../twilio/twilio.types';
import { SmsService } from './sms.service';

/**
 * EO-TWICE-F1: approveSmsInboxItem must CLAIM the staged draft (a conditional
 * updateMany out of PENDING, the same pattern the email approve path uses in
 * EmailService.approveAgentInboxItem) BEFORE the external hand-off to Twilio.
 *
 * The old flow read item.state === PENDING, called handToTwilio, and only then
 * wrote APPROVED — so two concurrent approves of one item both passed the read
 * and both handed the draft to Twilio: the same SMS sent twice.
 *
 * Mocks are the same seams the email approve-once spec uses: a simulated
 * withWorkspace over in-memory rows (the DB layer) and a fake TwilioPort (the
 * provider seam). Fictional people and hosts only; no network, no live provider.
 */

const WS = '0190a000-7e57-7000-8000-00000000f101';
const UC_UID = 'kc-sub-reviewer-sms';

interface SmsRow {
  id: string;
  workspaceId: string;
  state: AgentInboxState;
  draftedBy: string | null;
  summary: string | null;
  reviewedByUcUid: string | null;
  reviewedAt: Date | null;
  reviewNote: string | null;
  createdAt: Date;
  smsMessage: {
    id: string;
    workspaceId: string;
    threadId: string | null;
    status: SmsDeliveryStatus;
    mode: SmsMode;
    fromPhoneNumber: string | null;
    toPhoneNumber: string | null;
    body: string | null;
    preview: string | null;
    externalSource: string | null;
    externalRef: string | null;
    providerMessageId: string | null;
    sentAt: Date | null;
    createdAt: Date;
  };
}

function makeRow(): SmsRow {
  return {
    id: 'item-1',
    workspaceId: WS,
    state: AgentInboxState.PENDING,
    draftedBy: 'fictional-agent',
    summary: 'SMS → +15550001111: appointment reminder',
    reviewedByUcUid: null,
    reviewedAt: null,
    reviewNote: null,
    createdAt: new Date('2026-12-01T12:00:00.000Z'),
    smsMessage: {
      id: 'sms-1',
      workspaceId: WS,
      threadId: null,
      status: SmsDeliveryStatus.PENDING_APPROVAL,
      mode: SmsMode.DRAFT,
      fromPhoneNumber: '+15550009999',
      toPhoneNumber: '+15550001111',
      body: 'Your Tuesday appointment is confirmed.',
      preview: 'Your Tuesday appointment is confirmed.',
      externalSource: 'fictional-agent',
      externalRef: 'ref-1',
      providerMessageId: null,
      sentAt: null,
      createdAt: new Date('2026-12-01T12:00:00.000Z'),
    },
  };
}

class FakeTwilio extends TwilioPort {
  public readonly calls: TwilioSendRequest[] = [];
  public sendImpl: (() => Promise<TwilioSendResult>) | null = null;

  isConfigured(): boolean {
    return true;
  }
  async send(req: TwilioSendRequest): Promise<TwilioSendResult> {
    this.calls.push(req);
    if (this.sendImpl) return this.sendImpl();
    return { accepted: true, providerMessageId: `SM-fake-${this.calls.length}`, lane: 'twilio' };
  }
}

function harness(row: SmsRow) {
  const rows = [row];
  const tx = {
    user: { findFirst: jest.fn().mockResolvedValue(null) },
    membership: { findUnique: jest.fn().mockResolvedValue(null) },
    mailboxAccount: { findMany: jest.fn().mockResolvedValue([]) },
    agentInboxItem: {
      findFirst: jest.fn().mockImplementation(({ where }) => {
        const hit = rows.find(
          (r) =>
            (!where.id || r.id === where.id) &&
            (!where.workspaceId || r.workspaceId === where.workspaceId),
        );
        return Promise.resolve(hit ? { ...hit, smsMessage: { ...hit.smsMessage } } : null);
      }),
      // Atomic check-and-set: the predicate is re-checked against the CURRENT
      // row state, exactly like a conditional UPDATE under READ COMMITTED.
      updateMany: jest.fn().mockImplementation(({ where, data }) => {
        const hit = rows.find(
          (r) =>
            r.id === where.id &&
            r.workspaceId === where.workspaceId &&
            (!where.state || r.state === where.state),
        );
        if (!hit) return Promise.resolve({ count: 0 });
        Object.assign(hit, data);
        return Promise.resolve({ count: 1 });
      }),
      update: jest.fn().mockImplementation(({ where, data }) => {
        const hit = rows.find((r) => r.id === where.id);
        if (!hit) return Promise.resolve(null);
        Object.assign(hit, data);
        return Promise.resolve({ ...hit, smsMessage: { ...hit.smsMessage } });
      }),
    },
    smsMessage: {
      update: jest.fn().mockImplementation(({ where, data }) => {
        const hit = rows.find((r) => r.smsMessage.id === where.id);
        if (!hit) return Promise.resolve(null);
        Object.assign(hit.smsMessage, data);
        return Promise.resolve(hit.smsMessage);
      }),
    },
    agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    withWorkspace: jest.fn((_ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
      Promise.resolve().then(() => fn(tx)),
    ),
  } as unknown as PrismaService;
  const twilio = new FakeTwilio();
  const service = new SmsService(prisma, twilio);
  return { rows, tx, service, twilio };
}

describe('SmsService approveSmsInboxItem: hands to Twilio exactly once (EO-TWICE-F1)', () => {
  it('a single approve claims the item, sends once and marks it approved', async () => {
    const { rows, service, twilio } = harness(makeRow());

    const out = await service.approveSmsInboxItem(WS, UC_UID, 'item-1', 'lgtm');

    expect(twilio.calls).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      state: AgentInboxState.APPROVED,
      reviewedByUcUid: UC_UID,
      reviewNote: 'lgtm',
    });
    expect(rows[0].smsMessage.status).toBe(SmsDeliveryStatus.SENT);
    expect(out?.inbox.state).toBe('approved');
  });

  it('two concurrent approves claim once: handToTwilio (Twilio send) runs exactly once', async () => {
    const { rows, tx, service, twilio } = harness(makeRow());

    // Force the race: both approves read the item while it is still PENDING,
    // exactly like two double-clicked reviewers hitting the endpoint together.
    const read = tx.agentInboxItem.findFirst.getMockImplementation()!;
    let reads = 0;
    let releaseReads!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    tx.agentInboxItem.findFirst.mockImplementation(async (args: unknown) => {
      const snapshot = await (read as (a: unknown) => Promise<unknown>)(args);
      if (++reads <= 2) {
        if (reads === 2) releaseReads();
        await bothRead;
      }
      return snapshot;
    });

    const results = await Promise.all([
      service.approveSmsInboxItem(WS, UC_UID, 'item-1'),
      service.approveSmsInboxItem(WS, UC_UID, 'item-1'),
    ]);
    // Exactly one hand-off: the claim decides, not the read.
    expect(twilio.calls).toHaveLength(1);
    // Both callers, winner and loser, get the same answer a second approve
    // gives today: the item's current approved state — never a second send.
    expect(results[0]?.inbox.state).toBe('approved');
    expect(results[1]?.inbox.state).toBe('approved');
    expect(rows[0].state).toBe(AgentInboxState.APPROVED);
  }, 15000);
});
