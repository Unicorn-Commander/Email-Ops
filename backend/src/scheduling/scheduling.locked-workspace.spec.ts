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
    claimedAt: null,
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
    expect(last.where).toEqual({
      id: 'sch-locked',
      state: ScheduledSendState.CLAIMED,
      claimedAt: new Date('2026-07-18T10:00:00.000Z'),
    });
    expect(last.data.state).toBe(ScheduledSendState.FAILED);
    // EO-STATE r2-2: the locked refusal keeps its stable reason on the row.
    expect(last.data.failureReason).toBe('workspace_inactive');
  });

  it('EO-STATE r2-2: the stored reason is projected on the API view (failure_reason)', async () => {
    // The row as the fire loop left it: FAILED carrying workspace_inactive.
    const failed = {
      id: 'sch-locked',
      workspaceId: WS,
      mailboxId: 'mb-1',
      payload: { toAddress: 'you@acme.test', subject: 'Later', body: 'Body' },
      sendAt: new Date('2026-07-18T10:00:00.000Z'),
      state: ScheduledSendState.FAILED,
      failureReason: 'workspace_inactive',
      createdBy: UC,
      createdAt: new Date('2026-07-17T10:00:00.000Z'),
      sentAt: null,
    };
    const tx: any = {
      user: { findFirst: jest.fn().mockResolvedValue(null) },
      membership: { findUnique: jest.fn().mockResolvedValue(null) },
      mailboxAccount: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'mb-1',
          workspaceId: WS,
          active: true,
          provider: 'stalwart',
          emailAddress: 'desk@example.test',
          ownerKind: 'SHARED',
          ownerKey: null,
        }),
      },
      scheduledSend: { findFirst: jest.fn().mockResolvedValue(failed) },
    };
    const prisma: any = {
      systemClient: {},
      withWorkspace: jest.fn(async (_w: string, _u: string | null, fn: (t: unknown) => unknown) =>
        fn(tx),
      ),
    };
    const stalwart: any = { isConfigured: () => true };
    const mailProvider: any = { handles: () => false };
    const service = new SchedulingService(prisma, stalwart, mailProvider, {} as never);
    const view = await service.getScheduledSend(
      { id: UC, keycloakId: UC } as never,
      WS,
      'mb-1',
      'sch-locked',
    );
    expect(view?.state).toBe('failed');
    expect(view?.failure_reason).toBe('workspace_inactive');
  });
});
