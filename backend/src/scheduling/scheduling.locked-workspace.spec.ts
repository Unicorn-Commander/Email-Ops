import { ForbiddenException } from '@nestjs/common';
import { ScheduledSendState } from '@prisma/client';
import { EmailService } from '../email/email.service';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { PrismaService } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { workspaceInactiveProblem } from '../common/workspace/membership.service';
import { SchedulingService } from './scheduling.service';

/**
 * EO-STATE-1: a scheduled send due in a LOCKED workspace.
 *
 * fireDueScheduledSends claims the row (PENDING -> CLAIMED) then calls
 * EmailService.composeEmail, which now throws the workspace-inactive 403 for a
 * locked workspace. The fire loop's generic catch marks the CLAIMED row FAILED
 * (a terminal state the due-set query never re-selects), so the send is NOT
 * delivered and the row is NOT retried every tick (no hot retry loop). This
 * spec pins that outcome: composeEmail is called once, the row ends FAILED, and
 * nothing is sent.
 *
 * Fictional data only (example.test). No network, no database.
 */

const WS = 'ws-locked';
const UC = 'uc-1';

function dueRow() {
  return {
    id: 'sch-locked',
    workspaceId: WS,
    mailboxId: 'mb-1',
    payload: { toAddress: 'you@acme.test', subject: 'Later', body: 'Body' },
    sendAt: new Date('2026-07-18T10:00:00.000Z'),
    state: ScheduledSendState.PENDING,
    createdBy: UC,
    createdAt: new Date('2026-07-17T10:00:00.000Z'),
    sentAt: null,
  };
}

function setup() {
  const row = dueRow();
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const systemClient: any = {
    scheduledSend: {
      findMany: jest.fn().mockResolvedValue([row]),
      updateMany,
    },
    mailboxAccount: { findFirst: jest.fn().mockResolvedValue({ id: 'mb-1' }) },
    user: { findMany: jest.fn().mockResolvedValue([]) },
    membership: { findMany: jest.fn().mockResolvedValue([]) },
    snoozedThread: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
  };
  const prisma = { systemClient } as unknown as PrismaService;
  const stalwart = { isConfigured: jest.fn().mockReturnValue(true) } as unknown as StalwartPort;
  const mailProvider = { handles: jest.fn().mockReturnValue(false) } as unknown as MailProviderPort;
  // The locked-workspace refusal composeEmail now throws.
  const email = {
    composeEmail: jest
      .fn()
      .mockRejectedValue(new ForbiddenException(workspaceInactiveProblem(WS, 'suspended'))),
  } as unknown as EmailService;
  const service = new SchedulingService(prisma, stalwart, mailProvider, email);
  return { service, email, updateMany, systemClient };
}

describe('EO-STATE-1 a scheduled send due in a locked workspace', () => {
  it('is not sent, leaves the row FAILED (terminal), and does not retry-storm', async () => {
    const { service, email, updateMany } = setup();

    const sent = await service.fireDueScheduledSends(new Date('2026-07-18T10:00:00.000Z'));

    expect(sent).toBe(0);
    // composeEmail was entered once (the claim happened), then refused.
    expect(email.composeEmail).toHaveBeenCalledTimes(1);

    // The final transition is CLAIMED -> FAILED: terminal, so the due-set query
    // (PENDING or stale CLAIMED) never returns the row again -> no retry storm.
    const last = updateMany.mock.calls.at(-1)![0];
    expect(last.where).toEqual({ id: 'sch-locked', state: ScheduledSendState.CLAIMED });
    expect(last.data.state).toBe(ScheduledSendState.FAILED);
  });
});
