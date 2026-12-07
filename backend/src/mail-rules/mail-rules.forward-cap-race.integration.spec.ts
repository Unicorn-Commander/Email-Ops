/**
 * EO-FWD-CAPRACE-1 on REAL Postgres: the FORWARD_COPY send-cap check and the
 * forward's claim (the mailRuleForward row the cap counts) must run inside ONE
 * per-workspace-locked transaction. On main the claim is a SEPARATE later
 * transaction, so two forwards arriving together at cap-1 both pass the check
 * and both send — mocks cannot show that, only a real advisory lock can.
 *
 * Scenario: cap 2, one recipient already used (1 of 2). Two forwards arrive
 * concurrently. Exactly one proceeds; the other is skipped as send_cap.
 * A getThreadDetail barrier forces the interleaving on main (both forwards
 * reach the detail read before either claims), so the race is deterministic.
 * Fictional example.com data only.
 */
import { randomUUID } from 'crypto';
import { MailboxAccount, MailRule } from '@prisma/client';
import { MailRulesService } from './mail-rules.service';
import { InboundRuleMessage, MailRuleRow } from './mail-rules.types';
import { PrismaService } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { StalwartMessageDetail } from '../stalwart/stalwart.types';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { SuppressionService } from '../unsubscribe/suppression.service';
import { MembershipService } from '../common/workspace/membership.service';
import { TEST_DATABASE_URL } from '../../test/test-db';

const DESTINATION = 'team@example.com';

const forwardDetail = {
  id: 'jmap-1',
  threadId: 'thr-1',
  from: { address: 'sender@example.com', name: null },
  to: [{ address: 'owner@example.com', name: null }],
  cc: [],
  bcc: [],
  subject: 'Weekly digest',
  sentAt: '2026-12-07T11:00:00.000Z',
  preview: 'text',
  direction: 'received',
  htmlBody: null,
  textBody: 'text',
  messageIdHeader: '<original-1@example.com>',
  rawBlobId: 'raw-original-1',
  size: 2048,
  references: null,
  headers: {},
  isUnread: true,
  flagged: false,
  attachments: [],
} as unknown as StalwartMessageDetail;

describe('EO-FWD-CAPRACE-1: forward cap check + claim in one locked transaction (real Postgres)', () => {
  let prisma: PrismaService;
  let service: MailRulesService;
  let send: jest.Mock;
  let getThreadDetail: jest.Mock;
  const ws = `fwd-race-${randomUUID()}`;
  let mailbox: MailboxAccount;
  let rule: MailRule;
  const priorCap = process.env.EO_WORKSPACE_DAILY_SEND_CAP;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.ADMIN_DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: ws, slug: ws, displayName: `Fwd race ${ws}` },
    });
    mailbox = await prisma.mailboxAccount.create({
      data: { workspaceId: ws, emailAddress: 'owner@example.com' },
    });
    rule = await prisma.mailRule.create({
      data: {
        workspaceId: ws,
        mailboxId: mailbox.id,
        name: 'Forward digests',
        priority: 10,
        match: { all: [{ field: 'subject', op: 'contains', value: 'digest' }] },
        actions: [{ type: 'FORWARD_COPY', value: DESTINATION }],
      },
    });
  });

  afterAll(async () => {
    if (priorCap === undefined) delete process.env.EO_WORKSPACE_DAILY_SEND_CAP;
    else process.env.EO_WORKSPACE_DAILY_SEND_CAP = priorCap;
    await prisma.workspace.delete({ where: { id: ws } }); // cascades the rest
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '2';
    // One recipient already sent inside the rolling 24 h window: the workspace
    // sits at cap - 1, exactly where the race bites.
    await prisma.emailMessage.create({
      data: { workspaceId: ws, toAddress: 'used@example.com' },
    });

    send = jest.fn().mockResolvedValue({
      accepted: true,
      providerMessageId: 'forwarded-1',
      threadId: 'forward-thread-1',
      lane: 'james',
    });
    // Barrier: on main BOTH forwards reach this read before either claims, so
    // both pass the (unlocked-against-the-claim) cap check. After the fix only
    // ONE forward ever gets here — the barrier times out and it proceeds.
    let arrivals = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => (release = resolve));
    getThreadDetail = jest.fn(async () => {
      arrivals += 1;
      if (arrivals >= 2) release();
      await Promise.race([barrier, new Promise((resolve) => setTimeout(resolve, 500))]);
      return [forwardDetail];
    });
    const stalwart = {
      getThreadDetail,
      getMessageDetail: jest.fn().mockResolvedValue(null),
      downloadBlob: jest.fn().mockResolvedValue(null),
      uploadBlob: jest.fn().mockResolvedValue({ blobId: 'b', type: 'message/rfc822', size: 32 }),
      send,
    } as unknown as StalwartPort;
    const mailProvider = {
      handles: jest.fn().mockReturnValue(false),
    } as unknown as MailProviderPort;
    const config = { get: () => undefined } as never;
    service = new MailRulesService(
      prisma,
      stalwart,
      mailProvider,
      new SuppressionService(prisma, config),
      new MembershipService(prisma, config),
    );
  });

  afterEach(async () => {
    await prisma.mailRuleForward.deleteMany({ where: { workspaceId: ws } });
    await prisma.agentInboxItem.deleteMany({ where: { workspaceId: ws } });
    await prisma.emailMessage.deleteMany({ where: { workspaceId: ws } });
  });

  const runForward = (messageId: string) =>
    service.applyInbound(
      ws,
      mailbox.id,
      mailbox.emailAddress,
      {
        threadId: `thr-${messageId}`,
        fromAddress: 'sender@example.com',
        subject: 'Weekly digest',
        messageId,
      } satisfies InboundRuleMessage,
      [rule] as MailRuleRow[],
      mailbox,
    );

  it('r2(a): getThreadDetail throws once → claim released, nothing sent; next poll of the same message forwards once', async () => {
    getThreadDetail.mockRejectedValueOnce(new Error('transient engine failure'));

    await runForward('msg-flaky'); // claim, then the engine read throws

    // The claim was released: no row remains, nothing was sent, no skip record.
    await expect(prisma.mailRuleForward.count({ where: { workspaceId: ws } })).resolves.toBe(0);
    expect(send).not.toHaveBeenCalled();
    await expect(prisma.agentInboxItem.count({ where: { workspaceId: ws } })).resolves.toBe(0);

    await runForward('msg-flaky'); // next watcher poll retries the SAME message

    expect(send).toHaveBeenCalledTimes(1);
    await expect(prisma.mailRuleForward.count({ where: { workspaceId: ws } })).resolves.toBe(1);
  }, 30_000);

  it('r2(b): duplicate claim (repeated poll) → returns with no skip record, and the next statement on a fresh call works', async () => {
    process.env.EO_WORKSPACE_DAILY_SEND_CAP = '5'; // room for two distinct forwards

    await runForward('msg-dup');
    await runForward('msg-dup'); // repeated poll: P2002 → already_claimed

    // One send, one claim, and NO skip record for the duplicate.
    expect(send).toHaveBeenCalledTimes(1);
    await expect(prisma.mailRuleForward.count({ where: { workspaceId: ws } })).resolves.toBe(1);
    await expect(prisma.agentInboxItem.count({ where: { workspaceId: ws } })).resolves.toBe(0);

    // A fresh call runs on a clean transaction: the duplicate's P2002 was
    // mapped OUTSIDE the withWorkspace callback, so no 25P02 aborted-transaction
    // error leaks into the next statement.
    await runForward('msg-next');
    expect(send).toHaveBeenCalledTimes(2);
    await expect(prisma.mailRuleForward.count({ where: { workspaceId: ws } })).resolves.toBe(2);
    await expect(prisma.agentInboxItem.count({ where: { workspaceId: ws } })).resolves.toBe(0);
  }, 30_000);

  it('cap 2 with 1 used: two CONCURRENT forwards → exactly one proceeds, the other skips as send_cap', async () => {
    await Promise.all([runForward('msg-1'), runForward('msg-2')]);

    // Exactly one forward was sent…
    expect(send).toHaveBeenCalledTimes(1);
    // …exactly one claim row exists (the cap counts these)…
    await expect(prisma.mailRuleForward.count({ where: { workspaceId: ws } })).resolves.toBe(1);
    // …and the loser left the existing send_cap skip record.
    const skips = await prisma.agentInboxItem.findMany({ where: { workspaceId: ws } });
    expect(skips).toHaveLength(1);
    expect(skips[0].summary).toBe('forward skipped: send cap reached');
    expect((skips[0].payload as { reason?: string }).reason).toBe('send_cap');
  }, 30_000);
});
