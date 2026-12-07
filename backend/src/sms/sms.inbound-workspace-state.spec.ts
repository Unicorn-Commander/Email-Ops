import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { MembershipService } from '../common/workspace/membership.service';
import { TwilioPort } from '../twilio/twilio.port';
import { TwilioSendRequest, TwilioSendResult } from '../twilio/twilio.types';
import { SmsService } from './sms.service';
import { TwilioWebhookController } from './twilio-webhook.controller';

/**
 * EO-STATE-3: POST /webhooks/twilio must NOT persist an inbound SMS for a
 * locked (suspended / archived / deleting) workspace, and must not feed agent
 * triage with it. The webhook still ACKs 200 so Twilio stops retrying.
 *
 * Reuses the EXACT EO-STATE helper from PR #194:
 * MembershipService.assertWorkspaceActive (common/workspace/membership.service.ts)
 * — the same tenancy-flag-independent status check the send choke point and the
 * MCP write seam use. The REAL MembershipService runs here against a stateful
 * fake DB, so "no row written, no triage enqueued" is proven, not asserted.
 *
 * Hermetic: no database, no network. Fictional data only (example.com).
 */

const WS = '00000000-0000-4000-8000-0000000000b3';
const LINE = '+15550009999';
const PEER = '+15551112222';
const SECRET_BODY = 'the private message body must never be logged';
const TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

class FakeTwilio extends TwilioPort {
  isConfigured(): boolean {
    return true;
  }
  async send(_req: TwilioSendRequest): Promise<TwilioSendResult> {
    return { accepted: true, providerMessageId: 'SM-test', lane: 'twilio' };
  }
}

function makeHarness(workspaceStatus: string) {
  const smsMessageCreate = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'sms-row-1',
    ...data,
  }));
  const agentInboxItemCreate = jest.fn(async () => ({ id: 'inbox-row-1' }));
  const tx = {
    smsMessage: {
      findFirst: jest.fn(async () => null),
      create: smsMessageCreate,
    },
    agentInboxItem: {
      create: agentInboxItemCreate,
    },
  };
  const prisma = {
    systemClient: {
      smsAccount: {
        findFirst: jest.fn(async () => ({ id: 'acct-1', workspaceId: WS })),
      },
    },
    workspace: {
      findUnique: jest.fn(async () => ({ id: WS, status: workspaceStatus })),
    },
    withWorkspace: jest.fn(
      (_workspaceId: string, _ucUid: string | null, fn: (t: typeof tx) => unknown) => fn(tx),
    ),
  } as unknown as PrismaService;
  const config = { get: () => undefined } as unknown as ConfigService;
  const membership = new MembershipService(prisma, config);
  // Cast keeps this spec compiling (and failing on BEHAVIOUR) on a main whose
  // SmsService constructor does not take the membership seam yet.
  const service: SmsService = new (SmsService as unknown as new (
    p: PrismaService,
    t: TwilioPort,
    m: MembershipService,
  ) => SmsService)(prisma, new FakeTwilio(), membership);
  return { service, smsMessageCreate, agentInboxItemCreate, tx };
}

function inboundSms(service: SmsService) {
  return service.recordInboundSms({
    provider: 'twilio',
    providerMessageId: `SM-${Date.now()}-${Math.random()}`,
    fromPhoneNumber: PEER,
    toPhoneNumber: LINE,
    body: SECRET_BODY,
  });
}

describe('EO-STATE-3 inbound SMS into a locked workspace', () => {
  it.each(['suspended', 'archived', 'deleting'] as const)(
    'a %s workspace: no SmsMessage row, no agent-inbox/triage enqueue, outcome workspace_inactive',
    async (status) => {
      const h = makeHarness(status);
      const warn = jest.spyOn((h.service as unknown as { logger: Logger }).logger, 'warn');

      const res = await inboundSms(h.service);

      expect(res).toMatchObject({ outcome: 'workspace_inactive', workspaceId: WS });
      expect(res.smsMessageId).toBeNull();
      expect(h.smsMessageCreate).not.toHaveBeenCalled();
      expect(h.agentInboxItemCreate).not.toHaveBeenCalled();
      expect(h.tx.smsMessage.create).not.toHaveBeenCalled();

      // One line, ids + state only: never the body, never a phone number.
      const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain(WS);
      expect(logged).toContain(status);
      expect(logged).not.toContain(SECRET_BODY);
      expect(logged).not.toContain(PEER);
      expect(logged).not.toContain(LINE);
    },
  );

  it('control: an ACTIVE workspace still records the inbound row', async () => {
    const h = makeHarness('active');
    const res = await inboundSms(h.service);
    expect(res).toMatchObject({ outcome: 'recorded', workspaceId: WS, smsMessageId: 'sms-row-1' });
    expect(h.smsMessageCreate).toHaveBeenCalledTimes(1);
  });

  it('the webhook still ACKs 200 empty TwiML for a locked workspace (no Twilio retry)', async () => {
    const h = makeHarness('suspended');
    const sms = { recordInboundSms: (input: never) => h.service.recordInboundSms(input) };
    const res = await new TwilioWebhookController(sms as unknown as SmsService).inbound({
      MessageSid: 'SM-locked',
      From: PEER,
      To: LINE,
      Body: SECRET_BODY,
    });
    expect(res).toBe(TWIML);
    expect(h.smsMessageCreate).not.toHaveBeenCalled();
  });
});
