import { HttpException } from '@nestjs/common';
import { ScheduledSendState } from '@prisma/client';
import { EmailService } from '../email/email.service';
import { SEND_CAP_LOCK_TIMEOUT_CODE, WORKSPACE_SEND_CAP_CODE } from '../email/workspace-send-cap';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { PrismaService } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { SchedulingService } from './scheduling.service';

const NOW = new Date('2026-12-07T12:00:00.000Z');
const mailbox = {
  id: 'mailbox-1',
  workspaceId: 'workspace-1',
  emailAddress: 'desk@example.com',
  provider: 'stalwart',
  ownerKind: 'SHARED',
  ownerKey: null,
  active: true,
};

function fixture(outcomes: Array<'failed' | 'sent' | 'queued' | 'unknown_outcome' | Error>) {
  const row = {
    id: 'schedule-1',
    workspaceId: mailbox.workspaceId,
    mailboxId: mailbox.id,
    payload: { toAddress: 'reader@example.com', subject: 'Later', body: 'Hello' },
    sendAt: NOW,
    state: ScheduledSendState.PENDING as ScheduledSendState,
    attemptCount: 0,
    failureReason: null as string | null,
    createdBy: null,
    createdAt: NOW,
    claimedAt: null as Date | null,
    sentAt: null as Date | null,
  };
  const updateMany = jest.fn(async (args: any) => {
    const state = args.where.state;
    const allowed = typeof state === 'string' ? state === row.state : state.in.includes(row.state);
    if (!allowed) return { count: 0 };
    if (args.where.sendAt && args.where.sendAt.getTime() !== row.sendAt.getTime())
      return { count: 0 };
    if (args.where.attemptCount !== undefined && args.where.attemptCount !== row.attemptCount)
      return { count: 0 };
    if (args.where.claimedAt && args.where.claimedAt.getTime() !== row.claimedAt?.getTime())
      return { count: 0 };
    if (args.data.attemptCount?.increment) row.attemptCount += args.data.attemptCount.increment;
    if (args.data.attemptCount?.decrement) row.attemptCount -= args.data.attemptCount.decrement;
    Object.assign(
      row,
      Object.fromEntries(Object.entries(args.data).filter(([key]) => key !== 'attemptCount')),
    );
    return { count: 1 };
  });
  const findMany = jest.fn(async (args: any) => {
    if (args.where.OR) {
      return row.state === ScheduledSendState.PENDING && row.sendAt <= args.where.OR[0].sendAt.lte
        ? [{ ...row }]
        : [];
    }
    return [row];
  });
  const tx = {
    mailboxAccount: { findFirst: jest.fn().mockResolvedValue(mailbox) },
    user: { findFirst: jest.fn().mockResolvedValue(null) },
    scheduledSend: { findMany },
  };
  const prisma = {
    systemClient: {
      scheduledSend: { findMany, updateMany },
      mailboxAccount: { findFirst: jest.fn().mockResolvedValue(mailbox) },
    },
    withWorkspace: jest.fn((_workspaceId, _ucUid, fn) => fn(tx)),
  } as unknown as PrismaService;
  const stalwart = { isConfigured: () => true } as unknown as StalwartPort;
  const provider = { handles: () => false } as unknown as MailProviderPort;
  const composeEmail = jest.fn(async (_ws: string, _uid: string | null, _input: unknown) => {
    const outcome = outcomes.shift() ?? 'failed';
    if (outcome instanceof Error) throw outcome;
    return { status: outcome };
  });
  const email = { composeEmail } as unknown as EmailService;
  const service = new SchedulingService(prisma, stalwart, provider, email);
  return { row, service, composeEmail, findMany, updateMany };
}

describe('EO-SILENT-F2 scheduled send retry', () => {
  it('keeps a stale claimed attempt and its key when an earlier row hits the cap', async () => {
    const cap = new HttpException({ code: WORKSPACE_SEND_CAP_CODE }, 429);
    const { row, service, composeEmail, findMany, updateMany } = fixture([cap, 'sent']);
    const stale = {
      ...row,
      id: 'accepted-earlier',
      state: ScheduledSendState.CLAIMED,
      attemptCount: 1,
      claimedAt: new Date(NOW.getTime() - 10 * 60_000),
    };
    findMany.mockResolvedValueOnce([{ ...row }, stale]);
    await service.fireDueScheduledSends(NOW);
    expect(updateMany.mock.calls.some(([args]) => args.where.id === stale.id)).toBe(false);

    // The next sweep reclaims the still-CLAIMED row, not a new PENDING attempt.
    Object.assign(row, stale);
    findMany.mockResolvedValueOnce([{ ...row }]);
    await service.fireDueScheduledSends(new Date(NOW.getTime() + 60_000));
    expect(row.state).toBe(ScheduledSendState.SENT);
    expect(row.attemptCount).toBe(1);
    expect((composeEmail.mock.calls[1][2] as { externalRef: string }).externalRef).toBe(
      'scheduled-send:accepted-earlier',
    );
  });

  it('retries a confirmed transient failure, then sends exactly once', async () => {
    const { row, service, composeEmail } = fixture(['failed', 'sent']);
    expect(await service.fireDueScheduledSends(NOW)).toBe(0);
    expect(row.state).toBe(ScheduledSendState.PENDING);
    expect(row.attemptCount).toBe(1);
    expect(row.sendAt.getTime()).toBeGreaterThan(NOW.getTime());
    expect(await service.fireDueScheduledSends(row.sendAt)).toBe(1);
    expect(row.state).toBe(ScheduledSendState.SENT);
    expect(composeEmail).toHaveBeenCalledTimes(2);
    expect((composeEmail.mock.calls[0][2] as { externalRef: string }).externalRef).toBe(
      'scheduled-send:schedule-1',
    );
    expect((composeEmail.mock.calls[1][2] as { externalRef: string }).externalRef).toBe(
      'scheduled-send:schedule-1:retry:2',
    );
  });

  it('does not reclaim an old due snapshot after another worker sets backoff', async () => {
    const { row, service, composeEmail, findMany } = fixture(['failed', 'sent']);
    const oldSnapshot = { ...row };
    await service.fireDueScheduledSends(NOW);
    findMany.mockResolvedValueOnce([oldSnapshot]);
    await service.fireDueScheduledSends(NOW);
    expect(row.state).toBe(ScheduledSendState.PENDING);
    expect(row.attemptCount).toBe(1);
    expect(composeEmail).toHaveBeenCalledTimes(1);
  });

  it('does not release a newer worker claim after a stale worker gets a failure', async () => {
    const { row, service, composeEmail, findMany } = fixture([]);
    Object.assign(row, {
      state: ScheduledSendState.CLAIMED,
      attemptCount: 1,
      claimedAt: new Date(NOW.getTime() - 10 * 60_000),
    });
    findMany.mockResolvedValueOnce([{ ...row }]);
    const newerClaimAt = new Date(NOW.getTime() + 1_000);
    composeEmail.mockImplementationOnce(async () => {
      row.claimedAt = newerClaimAt;
      return { status: 'failed' };
    });
    await service.fireDueScheduledSends(NOW);
    expect(row.state).toBe(ScheduledSendState.CLAIMED);
    expect(row.claimedAt).toEqual(newerClaimAt);
    expect(row.attemptCount).toBe(1);
  });

  it.each([
    ['lock timeout', SEND_CAP_LOCK_TIMEOUT_CODE, 503],
    ['workspace cap', WORKSPACE_SEND_CAP_CODE, 429],
  ])('does not spend an attempt when %s defers before transport', async (_name, code, status) => {
    const safeDeferral = new HttpException({ code }, status as number);
    const { row, service, composeEmail } = fixture([safeDeferral, 'failed', 'sent']);
    await service.fireDueScheduledSends(NOW);
    expect(row.state).toBe(ScheduledSendState.PENDING);
    expect(row.attemptCount).toBe(0);
    await service.fireDueScheduledSends(row.sendAt);
    expect(row.attemptCount).toBe(1);
    await service.fireDueScheduledSends(row.sendAt);
    expect(row.state).toBe(ScheduledSendState.SENT);
    expect(composeEmail).toHaveBeenCalledTimes(3);
  });

  it('parks a stale CLAIMED replay of a QUEUED message for human review', async () => {
    const { row, service, composeEmail, findMany } = fixture(['queued']);
    Object.assign(row, {
      state: ScheduledSendState.CLAIMED,
      attemptCount: 1,
      claimedAt: new Date(NOW.getTime() - 10 * 60_000),
    });
    findMany.mockResolvedValueOnce([{ ...row }]);
    expect(await service.fireDueScheduledSends(NOW)).toBe(0);
    expect(row.state).toBe(ScheduledSendState.FAILED);
    expect(row.failureReason).toBe('send_outcome_unknown');
    expect(composeEmail).toHaveBeenCalledTimes(1);
  });

  it('lists a send that still fails after the last attempt', async () => {
    const { row, service, composeEmail } = fixture(['failed', 'failed', 'failed']);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await service.fireDueScheduledSends(row.sendAt);
    }
    expect(row.attemptCount).toBe(3);
    expect(row.state).toBe(ScheduledSendState.FAILED);
    expect(composeEmail).toHaveBeenCalledTimes(3);
    const listed = await service.listScheduledSends(
      { __ucUid: 'member-1' },
      mailbox.workspaceId,
      mailbox.id,
    );
    expect(listed).toEqual([expect.objectContaining({ id: row.id, state: 'failed' })]);
  });

  it.each(['unknown_outcome' as const, new Error('send outcome unknown')])(
    'never retries an unknown outcome (%s)',
    async (outcome) => {
      const { row, service, composeEmail } = fixture([outcome]);
      await service.fireDueScheduledSends(NOW);
      await service.fireDueScheduledSends(new Date(NOW.getTime() + 60 * 60_000));
      expect(row.state).toBe(ScheduledSendState.FAILED);
      expect(row.failureReason).toBe('send_outcome_unknown');
      expect(composeEmail).toHaveBeenCalledTimes(1);
    },
  );
});
