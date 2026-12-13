import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
} from '@nestjs/common';
import {
  AgentInboxState,
  EmailMessageStatus,
  ScheduledSendState,
  SnoozedThreadState,
} from '@prisma/client';
import { RECIPIENT_SUPPRESSED } from '../unsubscribe/suppression.service';
import { EmailService, NO_MAILBOX_TO_SEND_FROM } from '../email/email.service';
import { SEND_EXCEEDS_CAP_CODE } from '../email/workspace-send-cap';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { PrismaService } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { DEFAULT_MAX_PENDING_SCHEDULED_SENDS, SchedulingService } from './scheduling.service';
import { ScheduledSendPayload } from './scheduling.types';
import { SchedulingWorker } from './scheduling.worker';

describe('SchedulingService', () => {
  const WS = 'ws-1';
  const UC = 'uc-1';
  const user = { id: 'local-1', keycloakId: UC, __ucUid: UC };
  const mailbox = {
    id: 'mb-1',
    workspaceId: WS,
    emailAddress: 'founder@acme.test',
    displayName: 'Founder',
    provider: 'stalwart',
    ownerKind: 'SHARED',
    ownerKey: null,
    active: true,
  };

  it.each([true, false])(
    'reconciles a stranded claim with Sent lookup result %s without sending',
    async (found) => {
      const now = new Date('2026-11-12T12:00:00Z');
      const row = {
        id: 'item-claim',
        workspaceId: WS,
        draftedBy: 'fictional-agent',
        messageId: 'message-claim',
        payload: {},
        message: {
          outboundMessageId: '<claim@example.com>',
          mailboxAccountId: mailbox.id,
          sendAt: null,
          sendAttempts: 1,
        },
      };
      const tx = {
        emailMessage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        agentInboxItem: { update: jest.fn().mockResolvedValue({}) },
        agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
      };
      const systemClient = {
        agentInboxItem: { findMany: jest.fn().mockResolvedValue([row]) },
        emailMessage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        mailboxAccount: { findFirst: jest.fn().mockResolvedValue(mailbox) },
      };
      const { service, stalwart, email } = make({ tx, systemClient });
      stalwart.listFolderThreads = jest
        .fn()
        .mockResolvedValue({ threads: found ? [{ id: 'thread-1' }] : [], total: found ? 1 : 0 });
      stalwart.getThreadDetail = jest
        .fn()
        .mockResolvedValue(found ? [{ messageIdHeader: 'claim@example.com' }] : []);
      expect(await service.reconcileAgentInboxClaims(now)).toBe(1);
      expect(tx.emailMessage.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: found ? EmailMessageStatus.SENT : EmailMessageStatus.PENDING_APPROVAL,
          }),
        }),
      );
      expect(tx.agentInboxItem.update).toHaveBeenCalledTimes(found ? 0 : 1);
      expect(tx.agentActionEvent.create).toHaveBeenCalledTimes(1);
      expect(stalwart.listFolderThreads).toHaveBeenCalledWith(mailbox.emailAddress, {
        folder: 'sent',
        query: '',
        limit: 100,
        offset: 0,
      });
      expect(email.composeEmail).not.toHaveBeenCalled();
    },
  );

  it.each(['cap', 'pace'])(
    'defers a clean failed scheduled retry when the %s gate applies',
    async (gate) => {
      const now = new Date('2026-11-12T12:00:00Z');
      const row = {
        id: 'item-retry',
        workspaceId: WS,
        reviewedByUcUid: UC,
        payload: { sends_at: now.toISOString() },
        message: {
          id: 'message-retry',
          mailboxAccountId: mailbox.id,
          sendAt: now,
          status: EmailMessageStatus.FAILED,
          fromAddress: 'sender@example.com',
          kitId: gate === 'cap' ? 'kit-1' : null,
          sendAttempts: 1,
        },
      };
      const tx = {
        emailMessage: {
          findFirst: jest
            .fn()
            .mockResolvedValue(
              gate === 'pace' ? { sentAt: new Date(now.getTime() - 60_000) } : null,
            ),
          count: jest.fn().mockResolvedValue(1),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        agentSendKit: { findFirst: jest.fn().mockResolvedValue({ capPerDay: 1 }) },
        agentInboxItem: { update: jest.fn().mockResolvedValue({}) },
      };
      const systemClient = { agentInboxItem: { findMany: jest.fn().mockResolvedValue([row]) } };
      const { service, email } = make({ tx, systemClient });
      email.approveAgentInboxItem = jest.fn();
      expect(await service.fireDueAgentInboxSends(now)).toBe(0);
      expect(email.approveAgentInboxItem).not.toHaveBeenCalled();
      expect(tx.emailMessage.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { sendAt: expect.any(Date) },
        }),
      );
      expect(tx.agentInboxItem.update).toHaveBeenCalledTimes(1);
    },
  );

  it('parks a deferred mailbox-less item with the stable reason so it stops retrying', async () => {
    const now = new Date('2026-11-12T12:00:00Z');
    const row = {
      id: 'item-nomb',
      workspaceId: WS,
      reviewedByUcUid: UC,
      payload: { sends_at: now.toISOString() },
      message: {
        id: 'message-nomb',
        mailboxAccountId: null,
        sendAt: now,
        status: EmailMessageStatus.PENDING_APPROVAL,
        fromAddress: null,
        kitId: null,
        sendAttempts: 0,
      },
    };
    const systemClient = {
      agentInboxItem: { findMany: jest.fn().mockResolvedValue([row]) },
      emailMessage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const { service, email } = make({ systemClient });
    email.approveAgentInboxItem = jest.fn().mockRejectedValue(new Error(NO_MAILBOX_TO_SEND_FROM));
    expect(await service.fireDueAgentInboxSends(now)).toBe(0);
    expect(systemClient.emailMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'message-nomb' }),
        data: {
          status: EmailMessageStatus.FAILED,
          sendAttempts: 3,
          sendFailureReason: NO_MAILBOX_TO_SEND_FROM,
        },
      }),
    );
  });

  it('parks a deferred send larger than the daily cap FAILED so it stops spinning (R3-1)', async () => {
    const now = new Date('2026-11-12T12:00:00Z');
    const row = {
      id: 'item-big',
      workspaceId: WS,
      reviewedByUcUid: UC,
      payload: { sends_at: now.toISOString() },
      message: {
        id: 'message-big',
        mailboxAccountId: mailbox.id,
        sendAt: now,
        status: EmailMessageStatus.PENDING_APPROVAL,
        fromAddress: null,
        kitId: null,
        sendAttempts: 0,
      },
    };
    const systemClient = {
      agentInboxItem: { findMany: jest.fn().mockResolvedValue([row]) },
      emailMessage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const { service, email } = make({ systemClient });
    email.approveAgentInboxItem = jest.fn().mockRejectedValue(
      new BadRequestException({
        statusCode: 400,
        code: SEND_EXCEEDS_CAP_CODE,
        message: 'too many recipients',
      }),
    );
    expect(await service.fireDueAgentInboxSends(now)).toBe(0);
    expect(systemClient.emailMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'message-big' }),
        data: {
          status: EmailMessageStatus.FAILED,
          sendAttempts: 3,
          sendFailureReason: SEND_EXCEEDS_CAP_CODE,
        },
      }),
    );
  });

  it('logs, and does not swallow, a failed park write (F6)', async () => {
    const now = new Date('2026-11-12T12:00:00Z');
    const row = {
      id: 'item-park',
      workspaceId: WS,
      reviewedByUcUid: UC,
      payload: { sends_at: now.toISOString() },
      message: {
        id: 'message-park',
        mailboxAccountId: mailbox.id,
        sendAt: now,
        status: EmailMessageStatus.PENDING_APPROVAL,
        fromAddress: null,
        kitId: null,
        sendAttempts: 0,
      },
    };
    const systemClient = {
      agentInboxItem: { findMany: jest.fn().mockResolvedValue([row]) },
      emailMessage: { updateMany: jest.fn().mockRejectedValue(new Error('db down')) },
    };
    const { service, email } = make({ systemClient });
    email.approveAgentInboxItem = jest.fn().mockRejectedValue(new Error(NO_MAILBOX_TO_SEND_FROM));
    const logger = (service as unknown as { logger: { warn: () => void; error: () => void } })
      .logger;
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    await service.fireDueAgentInboxSends(now);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('parking deferred agent send failed row=item-park'),
    );
  });

  function snoozed(overrides: Record<string, unknown> = {}) {
    return {
      id: 'snz-1',
      workspaceId: WS,
      mailboxId: 'mb-1',
      threadId: 'thr-1',
      snoozeUntil: new Date('2026-07-18T10:00:00.000Z'),
      subject: 'Weekly digest',
      createdBy: UC,
      state: SnoozedThreadState.ACTIVE,
      createdAt: new Date('2026-07-17T10:00:00.000Z'),
      ...overrides,
    };
  }

  function scheduled(overrides: Record<string, unknown> = {}) {
    return {
      id: 'sch-1',
      workspaceId: WS,
      mailboxId: 'mb-1',
      payload: { toAddress: 'you@acme.test', subject: 'Later', body: 'Body' },
      sendAt: new Date('2030-07-18T10:00:00.000Z'),
      state: ScheduledSendState.PENDING,
      createdBy: UC,
      createdAt: new Date('2026-07-17T10:00:00.000Z'),
      sentAt: null,
      ...overrides,
    };
  }

  function make(
    opts: {
      tx?: Record<string, unknown>;
      systemClient?: Record<string, unknown>;
      configured?: boolean;
      handles?: boolean;
      move?: boolean;
      composeStatus?: string;
      threadDetail?: { subject: string | null }[];
    } = {},
  ) {
    // The workspace-cap guard (EO-COST-2e) takes its advisory lock via
    // tx.$executeRaw, so the shared tx mock always carries it.
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      ...(opts.tx ?? {
        mailboxAccount: { findFirst: jest.fn().mockResolvedValue(mailbox) },
        user: { findFirst: jest.fn().mockResolvedValue(null) },
        snoozedThread: {
          create: jest.fn().mockResolvedValue(snoozed()),
          findFirst: jest.fn().mockResolvedValue(snoozed()),
          findMany: jest.fn().mockResolvedValue([snoozed()]),
          update: jest.fn().mockResolvedValue(snoozed({ state: SnoozedThreadState.CANCELLED })),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        scheduledSend: {
          create: jest.fn().mockResolvedValue(scheduled()),
          count: jest.fn().mockResolvedValue(0),
          findMany: jest.fn().mockResolvedValue([scheduled()]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      }),
    };
    const systemClient = opts.systemClient ?? {
      snoozedThread: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      scheduledSend: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      mailboxAccount: {
        findFirst: jest.fn().mockResolvedValue({ emailAddress: mailbox.emailAddress }),
      },
    };
    const prisma = {
      // EOREM-6: the fire path reads the creator's membership rows. None here
      // by default (a creator with no row is not judged), unless a test says so.
      systemClient: {
        user: { findMany: jest.fn().mockResolvedValue([]) },
        membership: { findMany: jest.fn().mockResolvedValue([]) },
        ...systemClient,
      },
      withWorkspace: jest.fn(
        (_workspaceId: string, _ucUid: string | null, fn: (t: unknown) => unknown) => fn(tx),
      ),
    } as unknown as PrismaService;
    const stalwart = {
      isConfigured: jest.fn().mockReturnValue(opts.configured ?? true),
      moveThreadToFolder: jest.fn().mockResolvedValue(opts.move ?? true),
      getThreadDetail: jest
        .fn()
        .mockResolvedValue(opts.threadDetail ?? [{ subject: 'Engine subject' }]),
    } as unknown as StalwartPort;
    const mailProvider = {
      handles: jest.fn().mockReturnValue(opts.handles ?? false),
    } as unknown as MailProviderPort;
    const email = {
      composeEmail: jest.fn().mockResolvedValue({
        id: 'msg-1',
        status: opts.composeStatus ?? 'sent',
        mode: 'send',
        thread_id: 'thr-new',
        external_source: 'email-ops-client',
        external_ref: 'scheduled-send:sch-1',
        created_at: new Date().toISOString(),
      }),
    } as unknown as EmailService;
    const service = new SchedulingService(prisma, stalwart, mailProvider, email);
    return {
      service,
      prisma,
      tx: tx as any,
      systemClient: systemClient as any,
      stalwart: stalwart as any,
      email: email as any,
    };
  }

  it('snoozes a sovereign thread by moving it out of Inbox and recording state', async () => {
    const { service, tx, stalwart } = make();
    const out = await service.snoozeThread(user, {
      workspaceId: WS,
      mailboxId: 'mb-1',
      threadId: 'thr-1',
      until: new Date('2026-07-18T10:00:00.000Z'),
    });

    expect(stalwart.moveThreadToFolder).toHaveBeenCalledWith(
      'founder@acme.test',
      'thr-1',
      'archive',
    );
    expect(tx.snoozedThread.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          workspaceId: WS,
          mailboxId: 'mb-1',
          threadId: 'thr-1',
          createdBy: UC,
        }),
      }),
    );
    expect(out.snoozed).toBe(true);
    expect(out.item?.state).toBe('active');
  });

  it('unsnoozes by restoring the thread to Inbox and cancelling the active row', async () => {
    const { service, tx, stalwart } = make();
    const out = await service.unsnooze(user, WS, 'snz-1');

    expect(stalwart.moveThreadToFolder).toHaveBeenCalledWith('founder@acme.test', 'thr-1', 'inbox');
    expect(tx.snoozedThread.updateMany).toHaveBeenCalledWith({
      where: { id: 'snz-1', workspaceId: WS, state: SnoozedThreadState.ACTIVE },
      data: expect.objectContaining({
        state: SnoozedThreadState.CANCELLED,
        surfacingAt: expect.any(Date), // claimed-at marker (release guard + crash recovery)
      }),
    });
    expect(out).toEqual({ unsnoozed: true });
  });

  it('releases the unsnooze claim (CANCELLED → ACTIVE) when the James move fails', async () => {
    const { service, tx } = make({ move: false });
    const out = await service.unsnooze(user, WS, 'snz-1');

    // The release is guarded on the claimed-at marker it stamped, so it can
    // never resurrect a legitimate CANCELLED on the same row.
    expect(tx.snoozedThread.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: 'snz-1',
        workspaceId: WS,
        state: SnoozedThreadState.CANCELLED,
        surfacingAt: expect.any(Date),
      },
      data: { state: SnoozedThreadState.ACTIVE, surfacingAt: null },
    });
    expect(out).toEqual({ unsnoozed: false });
  });

  it('releases the unsnooze claim (CANCELLED → ACTIVE) and rethrows when the James move throws', async () => {
    const { service, tx, stalwart } = make();
    (stalwart.moveThreadToFolder as jest.Mock).mockRejectedValue(new Error('engine down'));

    await expect(service.unsnooze(user, WS, 'snz-1')).rejects.toThrow('engine down');

    expect(tx.snoozedThread.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: 'snz-1',
        workspaceId: WS,
        state: SnoozedThreadState.CANCELLED,
        surfacingAt: expect.any(Date),
      },
      data: { state: SnoozedThreadState.ACTIVE, surfacingAt: null },
    });
  });

  it('lists active snoozed threads for one sovereign mailbox', async () => {
    const { service, tx } = make();
    const out = await service.listSnoozed(user, WS, 'mb-1');

    expect(tx.snoozedThread.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId: WS, mailboxId: 'mb-1', state: SnoozedThreadState.ACTIVE },
        orderBy: { snoozeUntil: 'asc' },
      }),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'snz-1', thread_id: 'thr-1', subject: 'Weekly digest' });
  });

  it('captures the caller-supplied subject on the snooze row (no engine lookup)', async () => {
    const { service, tx, stalwart } = make();
    await service.snoozeThread(user, {
      workspaceId: WS,
      mailboxId: 'mb-1',
      threadId: 'thr-1',
      until: new Date('2026-07-18T10:00:00.000Z'),
      subject: '  Quarterly board deck  ',
    });
    // The reader had the subject in hand — no need to hit the engine for it.
    expect(stalwart.getThreadDetail).not.toHaveBeenCalled();
    expect(tx.snoozedThread.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ subject: 'Quarterly board deck' }), // trimmed
      }),
    );
  });

  it('resolves the subject from the engine when the caller omits it (agent path)', async () => {
    const { service, tx, stalwart } = make({
      threadDetail: [{ subject: 'Older' }, { subject: 'Most recent' }],
    });
    await service.snoozeThread(user, {
      workspaceId: WS,
      mailboxId: 'mb-1',
      threadId: 'thr-1',
      until: new Date('2026-07-18T10:00:00.000Z'),
    });
    expect(stalwart.getThreadDetail).toHaveBeenCalledWith('founder@acme.test', 'thr-1');
    // The most recent non-empty subject wins (matches what the reader shows).
    expect(tx.snoozedThread.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ subject: 'Most recent' }),
      }),
    );
  });

  it('stores a null subject when the engine lookup degrades (never throws)', async () => {
    const { service, tx, stalwart } = make();
    (stalwart.getThreadDetail as jest.Mock).mockRejectedValue(new Error('engine down'));
    const out = await service.snoozeThread(user, {
      workspaceId: WS,
      mailboxId: 'mb-1',
      threadId: 'thr-1',
      until: new Date('2026-07-18T10:00:00.000Z'),
    });
    expect(out.snoozed).toBe(true); // the snooze still succeeds; only the label degrades
    expect(tx.snoozedThread.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ subject: null }),
      }),
    );
  });

  it('refuses external mailboxes cleanly without creating snooze state', async () => {
    const { service, tx, stalwart } = make({ handles: true });
    const out = await service.snoozeThread(user, {
      workspaceId: WS,
      mailboxId: 'mb-1',
      threadId: 'thr-1',
      until: new Date('2026-07-18T10:00:00.000Z'),
    });

    expect(out).toEqual({ snoozed: false, item: null });
    expect(stalwart.moveThreadToFolder).not.toHaveBeenCalled();
    expect(tx.snoozedThread.create).not.toHaveBeenCalled();
  });

  it('schedules a send for a sovereign mailbox', async () => {
    const { service, tx } = make();
    const out = await service.scheduleSend(user, {
      workspaceId: WS,
      mailboxId: 'mb-1',
      sendAt: new Date('2030-07-18T10:00:00.000Z'),
      payload: { toAddress: 'you@acme.test', subject: 'Later', body: 'Body' },
    });

    expect(tx.scheduledSend.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          workspaceId: WS,
          mailboxId: 'mb-1',
          payload: expect.objectContaining({ toAddress: 'you@acme.test' }),
        }),
      }),
    );
    expect(out.scheduled).toBe(true);
    expect(out.item?.state).toBe('pending');
  });

  it('EO-SILENT-F2b: listScheduledSends lists FAILED rows with their state (a failed send never vanishes)', async () => {
    const tx = {
      mailboxAccount: { findFirst: jest.fn().mockResolvedValue(mailbox) },
      user: { findFirst: jest.fn().mockResolvedValue(null) },
      scheduledSend: {
        findMany: jest.fn().mockResolvedValue([
          scheduled(),
          scheduled({ id: 'sch-failed', state: ScheduledSendState.FAILED }),
        ]),
      },
    };
    const { service } = make({ tx });
    const rows = await service.listScheduledSends(user, WS, 'mb-1');
    // The FAILED row is LISTED, carrying its state (no retry, no state change).
    expect(rows.map((r) => r.state)).toEqual(['pending', 'failed']);
    expect(rows[1]).toMatchObject({ id: 'sch-failed', state: 'failed' });
    // The query includes FAILED next to PENDING/CLAIMED (SENT/CANCELLED stay out).
    expect(tx.scheduledSend.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          workspaceId: WS,
          mailboxId: 'mb-1',
          state: {
            in: expect.arrayContaining([
              ScheduledSendState.PENDING,
              ScheduledSendState.CLAIMED,
              ScheduledSendState.FAILED,
            ]),
          },
        }),
      }),
    );
    const stateIn = (tx.scheduledSend.findMany.mock.calls[0] as any)[0].where.state.in;
    expect(stateIn).not.toContain(ScheduledSendState.SENT);
    expect(stateIn).not.toContain(ScheduledSendState.CANCELLED);
  });

  it('getScheduledSend returns a terminal row the pending list hides (undo-bar verdict)', async () => {
    const tx = {
      mailboxAccount: { findFirst: jest.fn().mockResolvedValue(mailbox) },
      user: { findFirst: jest.fn().mockResolvedValue(null) },
      scheduledSend: {
        findFirst: jest.fn().mockResolvedValue(
          scheduled({
            state: ScheduledSendState.SENT,
            sentAt: new Date('2026-07-18T10:00:30.000Z'),
          }),
        ),
      },
    };
    const { service } = make({ tx });
    const view = await service.getScheduledSend(user, WS, 'mb-1', 'sch-1');
    expect(view?.state).toBe('sent');
    // The fence: scoped by id AND workspace AND mailbox — a foreign id nulls out.
    expect(tx.scheduledSend.findFirst).toHaveBeenCalledWith({
      where: { id: 'sch-1', workspaceId: WS, mailboxId: 'mb-1' },
    });
  });

  it('getScheduledSend degrades to null when the engine is dormant (no DB read)', async () => {
    const tx = {
      mailboxAccount: { findFirst: jest.fn().mockResolvedValue(mailbox) },
      user: { findFirst: jest.fn().mockResolvedValue(null) },
      scheduledSend: { findFirst: jest.fn() },
    };
    const { service } = make({ tx, configured: false });
    const view = await service.getScheduledSend(user, WS, 'mb-1', 'sch-1');
    expect(view).toBeNull();
    expect(tx.scheduledSend.findFirst).not.toHaveBeenCalled();
  });

  it('refuses an invalid snooze `until` BEFORE archiving the thread (no stranding)', async () => {
    const { service, tx, stalwart } = make();
    const out = await service.snoozeThread(user, {
      workspaceId: WS,
      mailboxId: 'mb-1',
      threadId: 'thr-1',
      until: new Date('not-a-date'), // Invalid Date, as an LLM might emit
    });
    expect(out).toEqual({ snoozed: false, item: null });
    // Critical: the thread must NOT have been archived (else it strands out of Inbox).
    expect(stalwart.moveThreadToFolder).not.toHaveBeenCalled();
    expect(tx.snoozedThread.create).not.toHaveBeenCalled();
  });

  it('refuses an invalid scheduled-send sendAt without writing', async () => {
    const { service, tx } = make();
    const out = await service.scheduleSend(user, {
      workspaceId: WS,
      mailboxId: 'mb-1',
      sendAt: new Date('whenever'),
      payload: { toAddress: 'you@acme.test', subject: 'x', body: 'y' },
    });
    expect(out).toEqual({ scheduled: false, item: null });
    expect(tx.scheduledSend.create).not.toHaveBeenCalled();
  });

  it('refuses a past scheduled-send sendAt without writing', async () => {
    const { service, tx } = make();
    const out = await service.scheduleSend(user, {
      workspaceId: WS,
      mailboxId: 'mb-1',
      sendAt: new Date('2020-01-01T09:00:00.000Z'),
      payload: { toAddress: 'you@acme.test', subject: 'x', body: 'y' },
    });
    expect(out).toEqual({ scheduled: false, item: null });
    expect(tx.scheduledSend.create).not.toHaveBeenCalled();
  });

  describe('EO-UP-1: attachment policy at schedule time', () => {
    const schedule = (service: SchedulingService, attachments: ScheduledSendPayload['attachments']) =>
      service.scheduleSend(user, {
        workspaceId: WS,
        mailboxId: 'mb-1',
        sendAt: new Date('2030-07-18T10:00:00.000Z'),
        payload: {
          toAddress: 'you@example.com',
          subject: 'Attachment',
          body: 'See attached',
          attachments,
        },
      });

    it('hides attachment validation details from the caller', async () => {
      const { service } = make();
      const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
      const error = await schedule(service, [
        { filename: 'secret.example.com.html', content_type: 'text/html', content_base64: 'YQ==' },
      ]).catch((e: Error) => e);
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      const ref = message.match(/^Invalid attachment\. \(ref ([0-9a-f]{8})\)$/)?.[1];
      expect(ref).toBeDefined();
      expect(message).not.toContain('secret.example.com.html');
      expect(warn.mock.calls[0][0]).toContain(ref);
      expect(warn.mock.calls[0][0]).toContain('secret.example.com.html');
      warn.mockRestore();
    });

    it.each([
      [
        'a disallowed inline type',
        { filename: 'payload.html', content_type: 'text/html', content_base64: 'PHNjcmlwdD4=' },
      ],
      [
        'an allowed extension over a disallowed type',
        { filename: 'report.pdf', content_type: 'text/html', content_base64: 'PHNjcmlwdD4=' },
      ],
      [
        'a decoy name/type beside the filename/content_type compose will use',
        {
          name: 'ok.txt',
          type: 'text/plain',
          filename: 'payload.html',
          content_type: 'text/html',
          content_base64: 'PHNjcmlwdD4=',
        },
      ],
      ['a disallowed uploaded blob', { blob_id: 'b1', name: 'run.exe', type: 'application/x-dosexec' }],
      [
        'bytes that are not base64',
        { filename: 'a.txt', content_type: 'text/plain', content_base64: '<script>' },
      ],
      [
        'a blob reference that also carries bytes',
        { blob_id: 'b1', name: 'a.txt', type: 'text/plain', content_base64: 'aGk=' },
      ],
    ])('refuses %s with 400 before writing', async (_label, attachment) => {
      const { service, tx } = make();
      await expect(schedule(service, [attachment])).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.scheduledSend.create).not.toHaveBeenCalled();
    });

    it('still schedules an allowed blob and an allowed inline file', async () => {
      const { service, tx } = make();
      const out = await schedule(service, [
        { blob_id: 'b1', name: 'a.txt', type: 'text/plain' },
        { filename: 'b.csv', content_type: 'text/csv', content_base64: 'YSxi' },
      ]);
      expect(out.scheduled).toBe(true);
      expect(tx.scheduledSend.create).toHaveBeenCalledTimes(1);
    });

    // EO-UP-1: an inline scheduled file is judged by its bytes, not only its labels.
    it('refuses MZ bytes inline as report.png / image/png with 400 before writing', async () => {
      const { service, tx } = make();
      const mz = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00]);
      await expect(
        schedule(service, [
          { filename: 'report.png', content_type: 'image/png', content_base64: mz.toString('base64') },
        ]),
      ).rejects.toThrow(/^Invalid attachment\. \(ref [0-9a-f]{8}\)$/);
      expect(tx.scheduledSend.create).not.toHaveBeenCalled();
    });

    it('schedules a real inline PNG and PDF', async () => {
      const { service, tx } = make();
      const out = await schedule(service, [
        {
          filename: 'report.png',
          content_type: 'image/png',
          content_base64:
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
        },
        {
          filename: 'brief.pdf',
          content_type: 'application/pdf',
          content_base64: Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n').toString('base64'),
        },
      ]);
      expect(out.scheduled).toBe(true);
      expect(tx.scheduledSend.create).toHaveBeenCalledTimes(1);
    });

    it('answers a mailbox out of reach as before, without judging the attachment', async () => {
      const { service, tx } = make({
        tx: {
          mailboxAccount: { findFirst: jest.fn().mockResolvedValue(null) },
          user: { findFirst: jest.fn().mockResolvedValue(null) },
          scheduledSend: { create: jest.fn() },
        },
      });
      const out = await schedule(service, [
        { filename: 'payload.html', content_type: 'text/html', content_base64: 'PHNjcmlwdD4=' },
      ]);
      expect(out).toEqual({ scheduled: false, item: null });
      expect(tx.scheduledSend.create).not.toHaveBeenCalled();
    });
  });

  describe('EO-COST-2e: the workspace PENDING scheduled-send cap', () => {
    it('refuses a schedule past the cap (409) with the scheduled-send message, not the agent message', async () => {
      const { service, tx } = make();
      tx.scheduledSend.count = jest.fn().mockResolvedValue(DEFAULT_MAX_PENDING_SCHEDULED_SENDS);
      await expect(
        service.scheduleSend(user, {
          workspaceId: WS,
          mailboxId: 'mb-1',
          sendAt: new Date('2030-07-18T10:00:00.000Z'),
          payload: { toAddress: 'you@acme.test', subject: 'x', body: 'y' },
        }),
      ).rejects.toThrow(
        `This workspace has reached its limit of ${DEFAULT_MAX_PENDING_SCHEDULED_SENDS} pending scheduled sends`,
      );
      expect(tx.scheduledSend.create).not.toHaveBeenCalled();
    });

    it('uses its own advisory lock key (scheduled_send-cap), not the agent key', async () => {
      const { service, tx } = make();
      tx.scheduledSend.count = jest.fn().mockResolvedValue(DEFAULT_MAX_PENDING_SCHEDULED_SENDS);
      await expect(
        service.scheduleSend(user, {
          workspaceId: WS,
          mailboxId: 'mb-1',
          sendAt: new Date('2030-07-18T10:00:00.000Z'),
          payload: { toAddress: 'you@acme.test', subject: 'x', body: 'y' },
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      // The advisory lock key must be 'scheduled_send-cap:<ws>', distinct from 'agent-cap:<ws>'.
      const callArgs = (tx.$executeRaw as jest.Mock).mock.calls[0];
      const lockKey = callArgs[callArgs.length - 1];
      expect(lockKey).toContain('scheduled_send-cap:');
      expect(lockKey).not.toContain('agent-cap:');
    });

    it('refuses only the workspace-wide PENDING count (SENT rows do not count)', async () => {
      const { service, tx } = make();
      const count = jest.fn().mockResolvedValue(DEFAULT_MAX_PENDING_SCHEDULED_SENDS);
      tx.scheduledSend.count = count;
      await expect(
        service.scheduleSend(user, {
          workspaceId: WS,
          mailboxId: 'mb-1',
          sendAt: new Date('2030-07-18T10:00:00.000Z'),
          payload: { toAddress: 'you@acme.test', subject: 'x', body: 'y' },
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(count).toHaveBeenCalledWith({
        where: { workspaceId: WS, state: ScheduledSendState.PENDING },
      });
    });

    it('still schedules one under the cap', async () => {
      const { service, tx } = make();
      tx.scheduledSend.count = jest.fn().mockResolvedValue(DEFAULT_MAX_PENDING_SCHEDULED_SENDS - 1);
      const out = await service.scheduleSend(user, {
        workspaceId: WS,
        mailboxId: 'mb-1',
        sendAt: new Date('2030-07-18T10:00:00.000Z'),
        payload: { toAddress: 'you@acme.test', subject: 'x', body: 'y' },
      });
      expect(out.scheduled).toBe(true);
      expect(tx.scheduledSend.create).toHaveBeenCalledTimes(1);
    });
  });

  it('fires a scheduled send with claim-then-send idempotency', async () => {
    const row = scheduled();
    const systemClient = {
      scheduledSend: {
        findMany: jest.fn().mockResolvedValue([row]),
        updateMany: jest
          .fn()
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValueOnce({ count: 0 }),
      },
      snoozedThread: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
      mailboxAccount: { findFirst: jest.fn().mockResolvedValue({ id: 'mb-1' }) },
    };
    const { service, email } = make({ systemClient });

    const first = await service.fireDueScheduledSends(new Date('2026-07-18T10:00:00.000Z'));
    const second = await service.fireDueScheduledSends(new Date('2026-07-18T10:00:00.000Z'));

    expect(first).toBe(1);
    expect(second).toBe(0);
    expect(email.composeEmail).toHaveBeenCalledTimes(1);
    expect(email.composeEmail).toHaveBeenCalledWith(
      WS,
      UC,
      expect.objectContaining({
        mode: 'send',
        externalSource: 'email-ops-client',
        externalRef: 'scheduled-send:sch-1',
        fromMailboxAccountId: 'mb-1',
      }),
    );
  });

  it.each([
    ['REVOKED', [{ status: 'REVOKED' }], false],
    ['SUSPENDED', [{ status: 'SUSPENDED' }], false],
    ['REVOKED under one key and ACTIVE under the other', [{ status: 'REVOKED' }, { status: 'ACTIVE' }], true],
    ['no membership row at all', [], true],
  ])(
    'EOREM-6: a due send whose creator is %s (cancelled unless one row is ACTIVE or there is none)',
    async (_label, rows, sends) => {
      const row = scheduled();
      const systemClient = {
        scheduledSend: {
          findMany: jest.fn().mockResolvedValue([row]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        mailboxAccount: { findFirst: jest.fn().mockResolvedValue({ id: 'mb-1' }) },
        user: { findMany: jest.fn().mockResolvedValue([{ id: 'local-1', keycloakId: UC }]) },
        membership: { findMany: jest.fn().mockResolvedValue(rows) },
      };
      const { service, email } = make({ systemClient });

      await expect(
        service.fireDueScheduledSends(new Date('2026-07-18T10:00:00.000Z')),
      ).resolves.toBe(sends ? 1 : 0);

      // Every key of the creator is read, in the send's own workspace.
      expect(systemClient.membership.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { workspaceId: WS, userKey: { in: expect.arrayContaining([UC, 'local-1']) } },
        }),
      );
      expect(email.composeEmail).toHaveBeenCalledTimes(sends ? 1 : 0);
      const last = systemClient.scheduledSend.updateMany.mock.calls.at(-1)![0];
      expect(last.data.state).toBe(sends ? 'SENT' : 'CANCELLED');
      expect(last.where).toEqual({
        id: row.id,
        state: 'CLAIMED',
        claimedAt: new Date('2026-07-18T10:00:00.000Z'),
      });
    },
  );

  const later = new Date('2030-07-18T10:00:00.000Z');
  const dueAt = new Date('2026-07-18T10:00:00.000Z');
  const patUser = {
    id: 'local-pat',
    __ucUid: 'pat-uc',
    __patAuth: { id: 'pat-1', scopes: ['agent-inbox:approve'], expiresAt: null, revokedAt: null },
  };
  const federationUser = {
    __ucUid: 'federation:customer-ops',
    __isFederationActor: true,
    __federationActor: 'customer-ops',
  };

  function dueClient(row: ReturnType<typeof scheduled>) {
    return {
      scheduledSend: {
        findMany: jest.fn().mockResolvedValue([row]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      mailboxAccount: { findFirst: jest.fn().mockResolvedValue({ id: 'mb-1' }) },
    };
  }

  it('records a human web schedule as human-web and replays the trusted client', async () => {
    const { service, tx, email, systemClient } = make();
    await service.scheduleSend(user, {
      workspaceId: WS,
      mailboxId: 'mb-1',
      sendAt: later,
      payload: { toAddress: 'you@acme.test', subject: 'Later', body: 'Body' },
    });
    const stored = tx.scheduledSend.create.mock.calls[0][0].data.payload;
    expect(stored.creatorPrincipal).toBe('human-web');
    systemClient.scheduledSend.findMany.mockResolvedValue([scheduled({ payload: stored })]);
    systemClient.scheduledSend.updateMany.mockResolvedValue({ count: 1 });
    systemClient.mailboxAccount.findFirst.mockResolvedValue({ id: 'mb-1' });

    expect(await service.fireDueScheduledSends(dueAt)).toBe(1);
    const call = email.composeEmail.mock.calls[0];
    expect(call).toHaveLength(3);
    expect(call[2].externalSource).toBe('email-ops-client');
    expect(call[2].composeCaller).toBeUndefined();
    expect(call[2].draftedBy).toBeNull();
  });

  it('replays an agent or PAT schedule through the same send gate, not the trusted client', async () => {
    const { service, tx, email, systemClient } = make();
    await service.scheduleSend(patUser, {
      workspaceId: WS,
      mailboxId: 'mb-1',
      sendAt: later,
      payload: { toAddress: 'person@example.com', subject: 'Later', body: 'Body' },
    });
    const stored = tx.scheduledSend.create.mock.calls[0][0].data.payload;
    expect(stored.creatorPrincipal).toBe('agent');
    email.composeEmail.mockResolvedValue({
      id: 'msg-1',
      status: 'pending_approval',
      mode: 'draft',
    });
    systemClient.scheduledSend.findMany.mockResolvedValue([
      scheduled({ createdBy: 'pat-uc', payload: stored }),
    ]);
    systemClient.scheduledSend.updateMany.mockResolvedValue({ count: 1 });
    systemClient.mailboxAccount.findFirst.mockResolvedValue({ id: 'mb-1' });

    expect(await service.fireDueScheduledSends(dueAt)).toBe(0);
    expect(email.composeEmail).toHaveBeenCalledWith(
      WS,
      'pat-uc',
      expect.objectContaining({
        mode: 'send',
        externalSource: 'scheduled-agent',
        draftedBy: null,
        composeCaller: { kind: 'agent' },
      }),
    );
    expect(email.composeEmail.mock.calls[0][2].externalSource).not.toBe('email-ops-client');
    expect(systemClient.scheduledSend.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ state: ScheduledSendState.FAILED }),
      }),
    );
  });

  it('replays a customer-ops federation schedule as that verified actor', async () => {
    const { service, tx, email, systemClient } = make();
    await service.scheduleSend(federationUser, {
      workspaceId: WS,
      mailboxId: 'mb-1',
      sendAt: later,
      payload: { toAddress: 'person@example.com', subject: 'Later', body: 'Body' },
    });
    const stored = tx.scheduledSend.create.mock.calls[0][0].data.payload;
    expect(stored).toEqual(
      expect.objectContaining({ creatorPrincipal: 'federation', creatorActor: 'customer-ops' }),
    );
    systemClient.scheduledSend.findMany.mockResolvedValue([
      scheduled({ createdBy: 'federation:customer-ops', payload: stored }),
    ]);
    systemClient.scheduledSend.updateMany.mockResolvedValue({ count: 1 });
    systemClient.mailboxAccount.findFirst.mockResolvedValue({ id: 'mb-1' });

    expect(await service.fireDueScheduledSends(dueAt)).toBe(1);
    expect(email.composeEmail).toHaveBeenCalledWith(
      WS,
      'federation:customer-ops',
      expect.objectContaining({
        externalSource: 'customer-ops',
        draftedBy: 'customer-ops',
        composeCaller: { kind: 'federation', actor: 'customer-ops' },
      }),
    );
  });

  it.each([
    ['human-web', user, undefined],
    ['agent', patUser, 'agent' as const],
  ])(
    'honours suppression for a %s scheduled send and does not mark it sent',
    async (_label, principal, kind) => {
      const { service, email, systemClient } = make();
      const payload = {
        toAddress: 'person@example.com',
        subject: 'Later',
        body: 'Body',
        ...(kind ? { creatorPrincipal: kind } : { creatorPrincipal: 'human-web' as const }),
      };
      const row = scheduled({
        createdBy: principal.__ucUid,
        payload,
      });
      const client = dueClient(row);
      systemClient.scheduledSend.findMany = client.scheduledSend.findMany;
      systemClient.scheduledSend.updateMany = client.scheduledSend.updateMany;
      systemClient.mailboxAccount.findFirst = client.mailboxAccount.findFirst;
      email.composeEmail.mockRejectedValue(new ForbiddenException(RECIPIENT_SUPPRESSED));

      expect(await service.fireDueScheduledSends(dueAt)).toBe(0);
      expect(email.composeEmail).toHaveBeenCalledTimes(1);
      if (kind === 'agent') {
        expect(email.composeEmail.mock.calls[0][2].externalSource).toBe('scheduled-agent');
        expect(email.composeEmail.mock.calls[0][2].composeCaller).toEqual({ kind: 'agent' });
      } else {
        expect(email.composeEmail.mock.calls[0][2].externalSource).toBe('email-ops-client');
        expect(email.composeEmail.mock.calls[0][2].composeCaller).toBeUndefined();
      }
      expect(client.scheduledSend.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ state: ScheduledSendState.FAILED }),
        }),
      );
    },
  );

  it('wakes a snoozed thread by restoring it to Inbox', async () => {
    const row = snoozed();
    const systemClient = {
      snoozedThread: {
        findMany: jest.fn().mockResolvedValue([row]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      scheduledSend: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
      mailboxAccount: {
        findFirst: jest.fn().mockResolvedValue({ emailAddress: 'founder@acme.test' }),
      },
    };
    const { service, stalwart } = make({ systemClient });

    const out = await service.surfaceDueSnoozes(new Date('2026-07-18T10:00:00.000Z'));

    expect(out).toBe(1);
    expect(stalwart.moveThreadToFolder).toHaveBeenCalledWith('founder@acme.test', 'thr-1', 'inbox');
  });

  describe('EO167-F-11: a claimed snooze whose thread did not move is released', () => {
    function wake(opts: {
      move?: boolean;
      moveThrows?: boolean;
      mailbox?: boolean;
      configured?: boolean;
    }) {
      const updateMany = jest.fn().mockResolvedValue({ count: 1 });
      const systemClient = {
        snoozedThread: { findMany: jest.fn().mockResolvedValue([snoozed()]), updateMany },
        scheduledSend: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
        mailboxAccount: {
          findFirst: jest
            .fn()
            .mockResolvedValue(
              opts.mailbox === false ? null : { emailAddress: 'founder@acme.test' },
            ),
        },
      };
      const made = make({ systemClient, move: opts.move, configured: opts.configured });
      if (opts.moveThrows) {
        (made.stalwart.moveThreadToFolder as jest.Mock).mockRejectedValue(new Error('engine down'));
      }
      return { ...made, updateMany };
    }
    const released = (updateMany: jest.Mock) =>
      updateMany.mock.calls.some(
        ([a]) =>
          a.where.state === SnoozedThreadState.SURFACED &&
          a.data.state === SnoozedThreadState.ACTIVE,
      );

    it.each([
      ['the engine refuses the move', { move: false }],
      ['the move throws', { moveThrows: true }],
      ['the mailbox is gone', { mailbox: false }],
      ['the engine is not configured', { configured: false }],
    ])('%s: SURFACED goes back to ACTIVE', async (_label, opts) => {
      const { service, updateMany } = wake(opts);
      expect(await service.surfaceDueSnoozes(new Date('2026-07-18T10:00:00.000Z'))).toBe(0);
      expect(released(updateMany)).toBe(true);
    });

    it('a moved thread keeps its SURFACED claim', async () => {
      const { service, updateMany } = wake({ move: true });
      expect(await service.surfaceDueSnoozes(new Date('2026-07-18T10:00:00.000Z'))).toBe(1);
      expect(released(updateMany)).toBe(false);
    });
  });

  it('reclaims a stale CLAIMED scheduled send and retries it (crash recovery)', async () => {
    const claimedAt = new Date('2026-07-18T09:50:00.000Z'); // 10 min before "now" — past the TTL
    const stale = scheduled({ state: ScheduledSendState.CLAIMED, claimedAt });
    const updateMany = jest.fn().mockResolvedValue({ count: 1 }); // reclaim + mark-sent
    const systemClient = {
      scheduledSend: {
        findMany: jest.fn().mockResolvedValue([stale]),
        updateMany,
      },
      snoozedThread: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
      mailboxAccount: { findFirst: jest.fn().mockResolvedValue({ id: 'mb-1' }) },
    };
    const { service, email } = make({ systemClient });

    const sent = await service.fireDueScheduledSends(new Date('2026-07-18T10:00:00.000Z'));

    expect(sent).toBe(1);
    // The sweep must look for stale CLAIMED rows, not just PENDING.
    expect(systemClient.scheduledSend.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            expect.objectContaining({ state: ScheduledSendState.CLAIMED }),
          ]),
        }),
      }),
    );
    // Reclaim guards on the exact prior claimedAt so only one worker wins the race.
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          state: ScheduledSendState.CLAIMED,
          claimedAt,
        }),
        data: expect.objectContaining({ state: ScheduledSendState.CLAIMED }),
      }),
    );
    expect(email.composeEmail).toHaveBeenCalledTimes(1);
  });

  it('cancelScheduledSend refuses a caller who cannot act through a HUMAN mailbox', async () => {
    const cancelUpdate = jest.fn().mockResolvedValue({ count: 1 });
    const tx = {
      mailboxAccount: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ ...mailbox, ownerKind: 'HUMAN', ownerKey: 'someone-else' }),
      },
      user: { findFirst: jest.fn().mockResolvedValue(null) },
      scheduledSend: {
        findFirst: jest.fn().mockResolvedValue(scheduled()),
        updateMany: cancelUpdate,
      },
    };
    const { service } = make({ tx });

    const out = await service.cancelScheduledSend(user, WS, 'sch-1');

    expect(out).toEqual({ cancelled: false });
    expect(cancelUpdate).not.toHaveBeenCalled(); // owner gate blocks before the write
  });

  function workerPrisma(locked: boolean | Error = false) {
    const queryRaw = jest.fn(() =>
      locked instanceof Error ? Promise.reject(locked) : Promise.resolve([{ held: locked }]),
    );
    return {
      $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => fn({ $queryRaw: queryRaw })),
      queryRaw,
    } as unknown as PrismaService & { queryRaw: jest.Mock };
  }

  it('worker runOnce is reentrant-safe', async () => {
    let release!: () => void;
    const service = {
      surfaceDueSnoozes: jest.fn(
        () =>
          new Promise<number>((resolve) => {
            release = () => resolve(1);
          }),
      ),
      fireDueScheduledSends: jest.fn().mockResolvedValue(1),
    };
    const worker = new SchedulingWorker(
      service as unknown as SchedulingService,
      workerPrisma(true),
    );
    const first = worker.runOnce();
    const second = await worker.runOnce();
    await new Promise((r) => setImmediate(r));
    release();
    const firstOut = await first;

    expect(second).toEqual({ snoozes: 0, scheduledSends: 0 });
    expect(firstOut).toEqual({ snoozes: 1, scheduledSends: 1 });
    expect(service.surfaceDueSnoozes).toHaveBeenCalledTimes(1);
  });

  it('the lock is a transaction-scoped advisory lock, never a session lock', async () => {
    const service = {
      surfaceDueSnoozes: jest.fn().mockResolvedValue(0),
      fireDueScheduledSends: jest.fn().mockResolvedValue(0),
    };
    const prisma = workerPrisma(true);
    await new SchedulingWorker(service as unknown as SchedulingService, prisma).runOnce();
    const sql = (prisma.queryRaw.mock.calls[0] as unknown as [TemplateStringsArray])[0].join('?');
    expect(sql).toContain('pg_try_advisory_xact_lock');
    expect(service.surfaceDueSnoozes).toHaveBeenCalledTimes(1);
  });

  it('a lock held elsewhere skips the tick without touching the service', async () => {
    const service = {
      surfaceDueSnoozes: jest.fn().mockResolvedValue(0),
      fireDueScheduledSends: jest.fn().mockResolvedValue(0),
    };
    await new SchedulingWorker(
      service as unknown as SchedulingService,
      workerPrisma(false),
    ).runOnce();
    expect(service.surfaceDueSnoozes).not.toHaveBeenCalled();
    expect(service.fireDueScheduledSends).not.toHaveBeenCalled();
  });

  it('a lock query that errors SKIPS the tick (the sweep never runs unlocked)', async () => {
    const service = {
      surfaceDueSnoozes: jest.fn().mockResolvedValue(0),
      fireDueScheduledSends: jest.fn().mockResolvedValue(0),
    };
    const out = await new SchedulingWorker(
      service as unknown as SchedulingService,
      workerPrisma(new Error('connection refused')),
    ).runOnce();
    expect(out).toEqual({ snoozes: 0, scheduledSends: 0 });
    expect(service.surfaceDueSnoozes).not.toHaveBeenCalled();
    expect(service.fireDueScheduledSends).not.toHaveBeenCalled();
  });

  it('fires the due agent-inbox rows and skips older, future, and already-sent rows', async () => {
    const now = new Date('2026-11-06T17:40:00.000Z');
    const dueApprovedAt = new Date('2026-11-06T17:37:00.000Z');
    const duePendingAt = new Date('2026-11-06T17:39:30.000Z');
    const futureAt = new Date('2026-11-06T18:00:00.000Z');
    const sentAt = new Date('2026-11-06T17:30:00.000Z');

    function inboxRow(overrides: Record<string, unknown> = {}) {
      return {
        id: 'item-1',
        workspaceId: WS,
        state: AgentInboxState.APPROVED,
        reviewedByUcUid: UC,
        payload: {},
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        message: {
          mailboxAccountId: 'mb-1',
          status: EmailMessageStatus.PENDING_APPROVAL,
          sendAt: null as Date | null,
        },
        ...overrides,
      };
    }

    const oldRows = Array.from({ length: 200 }, (_, index) =>
      inboxRow({
        id: `old-${index}`,
        createdAt: new Date(Date.UTC(2025, 0, 1, 0, index, 0)),
        payload: { agent_principal: true },
        message: {
          mailboxAccountId: 'mb-old',
          status: EmailMessageStatus.PENDING_APPROVAL,
          sendAt: null,
        },
      }),
    );
    const dueApproved = inboxRow({
      id: 'due-approved',
      reviewedByUcUid: UC,
      createdAt: new Date('2026-11-06T17:37:05.000Z'),
      payload: {
        sends_at: dueApprovedAt.toISOString(),
        agent_principal: false,
      },
      message: {
        mailboxAccountId: 'mb-due-a',
        status: EmailMessageStatus.PENDING_APPROVAL,
        sendAt: dueApprovedAt,
      },
    });
    const duePending = inboxRow({
      id: 'due-pending',
      state: AgentInboxState.PENDING,
      reviewedByUcUid: null,
      createdAt: new Date('2026-11-06T17:39:35.000Z'),
      payload: { sends_at: duePendingAt.toISOString() },
      message: {
        mailboxAccountId: 'mb-due-b',
        status: EmailMessageStatus.PENDING_APPROVAL,
        sendAt: duePendingAt,
      },
    });
    const future = inboxRow({
      id: 'future',
      createdAt: new Date('2026-11-06T17:41:00.000Z'),
      payload: { sends_at: futureAt.toISOString(), agent_principal: true },
      message: {
        mailboxAccountId: 'mb-future',
        status: EmailMessageStatus.PENDING_APPROVAL,
        sendAt: futureAt,
      },
    });
    const alreadySent = inboxRow({
      id: 'already-sent',
      createdAt: new Date('2026-11-06T17:30:05.000Z'),
      payload: { sends_at: sentAt.toISOString(), agent_principal: true },
      message: {
        mailboxAccountId: 'mb-sent',
        status: EmailMessageStatus.SENT,
        sendAt: sentAt,
      },
    });
    const unknown = inboxRow({
      id: 'unknown-outcome',
      state: AgentInboxState.PENDING,
      payload: { sends_at: duePendingAt.toISOString() },
      message: {
        mailboxAccountId: 'mb-unknown',
        status: EmailMessageStatus.UNKNOWN_OUTCOME,
        sendAt: duePendingAt,
      },
    });
    const fixture = [...oldRows, alreadySent, future, unknown, duePending, dueApproved];

    const findMany = jest.fn(
      async (args: {
        where?: {
          state?: { in?: string[] } | string;
          message?: {
            is?: { status?: string | { in?: string[] }; sendAt?: { lte?: Date } };
            status?: string | { in?: string[] };
            sendAt?: { lte?: Date };
          };
        };
        orderBy?: { createdAt?: 'asc' | 'desc'; message?: { sendAt?: 'asc' | 'desc' } };
        take?: number;
      }) => {
        const where = args.where ?? {};
        let rows = fixture.slice();
        const stateIn = typeof where.state === 'object' && where.state ? where.state.in : undefined;
        const stateEq = typeof where.state === 'string' ? where.state : undefined;
        if (stateIn) rows = rows.filter((row) => stateIn.includes(row.state));
        else if (stateEq) rows = rows.filter((row) => row.state === stateEq);

        const messageFilter = where.message?.is ?? where.message;
        if (messageFilter && (messageFilter.status || messageFilter.sendAt)) {
          rows = rows.filter((row) => {
            const message = row.message;
            if (!message) return false;
            if (
              messageFilter.status &&
              (typeof messageFilter.status === 'string'
                ? message.status !== messageFilter.status
                : !messageFilter.status.in?.includes(message.status))
            )
              return false;
            const lte = messageFilter.sendAt?.lte;
            if (
              lte &&
              (!(message.sendAt instanceof Date) || message.sendAt.getTime() > lte.getTime())
            ) {
              return false;
            }
            return true;
          });
        }

        if (args.orderBy?.createdAt === 'asc') {
          rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        } else if (args.orderBy?.message?.sendAt === 'asc') {
          rows.sort((a, b) => {
            const aAt =
              a.message?.sendAt instanceof Date
                ? a.message.sendAt.getTime()
                : Number.POSITIVE_INFINITY;
            const bAt =
              b.message?.sendAt instanceof Date
                ? b.message.sendAt.getTime()
                : Number.POSITIVE_INFINITY;
            return aAt - bAt;
          });
        }
        return rows.slice(0, args.take ?? rows.length);
      },
    );
    const { service, email } = make({
      systemClient: {
        agentInboxItem: { findMany },
        emailMessage: { findFirst: jest.fn().mockResolvedValue(null) },
        agentSendKit: { findFirst: jest.fn().mockResolvedValue(null) },
      },
    });
    email.approveAgentInboxItem = jest.fn().mockResolvedValue({
      inbox: { state: 'approved' },
      message: { status: 'sent' },
    });
    const log = jest
      .spyOn((service as unknown as { logger: { log: (m: string) => void } }).logger, 'log')
      .mockImplementation(() => undefined);

    const fired = await service.fireDueAgentInboxSends(now);

    expect(fired).toBe(2);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          state: { in: [AgentInboxState.APPROVED, AgentInboxState.PENDING] },
          message: {
            is: expect.objectContaining({
              status: { in: [EmailMessageStatus.PENDING_APPROVAL, EmailMessageStatus.FAILED] },
              sendAt: { lte: now },
            }),
          },
        }),
      }),
    );
    expect(email.approveAgentInboxItem).toHaveBeenCalledTimes(2);
    expect(email.approveAgentInboxItem).toHaveBeenNthCalledWith(1, WS, UC, 'due-approved', {
      note: 'scheduled send',
      trustRecipients: false,
      agentPrincipal: false,
    });
    expect(email.approveAgentInboxItem).toHaveBeenNthCalledWith(2, WS, null, 'due-pending', {
      note: 'scheduled send',
      trustRecipients: false,
      agentPrincipal: true,
    });
    expect((email.approveAgentInboxItem as jest.Mock).mock.calls.map((call) => call[2])).toEqual([
      'due-approved',
      'due-pending',
    ]);
    expect(log).toHaveBeenCalledWith(
      'deferred agent send fired item=due-approved mailbox=mb-due-a sendAt=2026-11-06T17:37:00.000Z status=sent',
    );
    expect(log).toHaveBeenCalledWith(
      'deferred agent send fired item=due-pending mailbox=mb-due-b sendAt=2026-11-06T17:39:30.000Z status=sent',
    );
    log.mockRestore();
  });

  it('warns and continues when one deferred agent send fails', async () => {
    const now = new Date('2026-11-06T17:40:00.000Z');
    const firstAt = new Date('2026-11-06T17:37:00.000Z');
    const secondAt = new Date('2026-11-06T17:38:00.000Z');
    const rows = [
      {
        id: 'due-fail',
        workspaceId: WS,
        state: AgentInboxState.APPROVED,
        reviewedByUcUid: UC,
        createdAt: firstAt,
        payload: { sends_at: firstAt.toISOString(), agent_principal: true },
        message: {
          mailboxAccountId: 'mb-fail',
          status: EmailMessageStatus.PENDING_APPROVAL,
          sendAt: firstAt,
        },
      },
      {
        id: 'due-ok',
        workspaceId: WS,
        state: AgentInboxState.APPROVED,
        reviewedByUcUid: UC,
        createdAt: secondAt,
        payload: { sends_at: secondAt.toISOString(), agent_principal: true },
        message: {
          mailboxAccountId: 'mb-ok',
          status: EmailMessageStatus.PENDING_APPROVAL,
          sendAt: secondAt,
        },
      },
    ];
    const findMany = jest.fn(async () => rows);
    const { service, email } = make({ systemClient: { agentInboxItem: { findMany } } });
    email.approveAgentInboxItem = jest
      .fn()
      .mockRejectedValueOnce(new Error('engine down'))
      .mockResolvedValueOnce({ inbox: { state: 'approved' }, message: { status: 'sent' } });
    const warn = jest
      .spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn')
      .mockImplementation(() => undefined);

    const fired = await service.fireDueAgentInboxSends(now);

    expect(fired).toBe(1);
    expect(email.approveAgentInboxItem).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith('deferred agent send failed row=due-fail: engine down');
    warn.mockRestore();
  });

  describe('EO-ABUSE-1-F5/F6: the workspace send cap defers, never drops or spins', () => {
    const capError = () =>
      new HttpException(
        { statusCode: 429, code: 'workspace_daily_send_cap_exceeded', message: 'cap' },
        429,
      );
    const now = new Date('2026-11-25T12:00:00.000Z');

    it('F6: a user-scheduled send held by the cap goes back to PENDING with a later sendAt', async () => {
      const row = scheduled();
      const systemClient = {
        scheduledSend: {
          findMany: jest.fn().mockResolvedValue([row]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        mailboxAccount: { findFirst: jest.fn().mockResolvedValue({ id: 'mb-1' }) },
      };
      const { service, email } = make({ systemClient });
      email.composeEmail = jest.fn().mockRejectedValue(capError());
      jest
        .spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn')
        .mockImplementation(() => undefined);

      expect(await service.fireDueScheduledSends(now)).toBe(0);

      const calls = systemClient.scheduledSend.updateMany.mock.calls.map((c) => c[0]);
      expect(calls.some((c) => c.data.state === ScheduledSendState.FAILED)).toBe(false);
      const defer = calls.find((c) => c.data.state === ScheduledSendState.PENDING);
      expect(defer.where).toEqual({
        id: row.id,
        state: ScheduledSendState.CLAIMED,
        claimedAt: now,
      });
      expect(defer.data.attemptCount).toEqual({ decrement: 1 });
      expect(defer.data.sendAt.getTime()).toBe(now.getTime() + 30 * 60 * 1000);
      expect(defer.data.claimedAt).toBeNull();
      expect(defer.data.payload.sendCapDeferrals).toBe(1);
    });

    it('F6: backoff doubles with each deferral and caps at 6 h', async () => {
      const row = scheduled({ payload: { ...scheduled().payload, sendCapDeferrals: 2 } });
      const systemClient = {
        scheduledSend: {
          findMany: jest.fn().mockResolvedValue([row]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        mailboxAccount: { findFirst: jest.fn().mockResolvedValue({ id: 'mb-1' }) },
      };
      const { service, email } = make({ systemClient });
      email.composeEmail = jest.fn().mockRejectedValue(capError());
      jest
        .spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn')
        .mockImplementation(() => undefined);
      await service.fireDueScheduledSends(now);
      const defer = systemClient.scheduledSend.updateMany.mock.calls
        .map((c) => c[0])
        .find((c) => c.data.state === ScheduledSendState.PENDING);
      expect(defer.data.sendAt.getTime()).toBe(now.getTime() + 2 * 60 * 60 * 1000);
    });

    it('F6: other workspaces still send and a capped workspace is not re-tried this tick', async () => {
      const capped1 = scheduled({ id: 'sch-capped-1', workspaceId: 'ws-capped' });
      const capped2 = scheduled({ id: 'sch-capped-2', workspaceId: 'ws-capped' });
      const other = scheduled({ id: 'sch-other', workspaceId: 'ws-other' });
      const systemClient = {
        scheduledSend: {
          findMany: jest.fn().mockResolvedValue([capped1, capped2, other]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        mailboxAccount: { findFirst: jest.fn().mockResolvedValue({ id: 'mb-1' }) },
      };
      const { service, email } = make({ systemClient });
      email.composeEmail = jest.fn(async (workspaceId: string) => {
        if (workspaceId === 'ws-capped') throw capError();
        return { status: 'sent' };
      });
      jest
        .spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn')
        .mockImplementation(() => undefined);

      expect(await service.fireDueScheduledSends(now)).toBe(1);
      expect(email.composeEmail).toHaveBeenCalledTimes(2); // capped-1 once, other once
      const deferred = systemClient.scheduledSend.updateMany.mock.calls
        .map((c) => c[0])
        .filter((c) => c.data.state === ScheduledSendState.PENDING)
        .map((c) => c.where.id);
      expect(deferred).toEqual(['sch-capped-1', 'sch-capped-2']);
    });

    const lockTimeoutError = () =>
      new HttpException(
        { statusCode: 503, code: 'workspace_send_cap_lock_timeout', message: 'busy' },
        503,
      );
    const quiet = (service: unknown) =>
      jest
        .spyOn((service as { logger: { warn: () => void } }).logger, 'warn')
        .mockImplementation(() => undefined);

    it('F3F4/NEW4: a lock-wait timeout releases the claim, nudges one tick, no backoff bump', async () => {
      const row = scheduled();
      const systemClient = {
        scheduledSend: {
          findMany: jest.fn().mockResolvedValue([row, scheduled({ id: 'sch-2' })]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        mailboxAccount: { findFirst: jest.fn().mockResolvedValue({ id: 'mb-1' }) },
      };
      const { service, email } = make({ systemClient });
      email.composeEmail = jest.fn().mockRejectedValue(lockTimeoutError());
      quiet(service);
      expect(await service.fireDueScheduledSends(now)).toBe(0);
      // One wait per workspace per tick: the second row is skipped, not re-tried.
      expect(email.composeEmail).toHaveBeenCalledTimes(1);
      const writes = systemClient.scheduledSend.updateMany.mock.calls.map((c) => c[0]);
      const release = writes.find((c) => c.where.id === row.id && c.data.sendAt);
      expect(release.data.state).toBe(ScheduledSendState.PENDING);
      expect(release.data.claimedAt).toBeNull();
      // NEW4: both rows leave the due window by one tick; the deferral count is untouched.
      expect(writes.filter((c) => c.data.sendAt).map((c) => c.where.id)).toEqual([row.id, 'sch-2']);
      for (const c of writes) {
        if (c.data.sendAt) expect(c.data.sendAt.getTime()).toBe(now.getTime() + 30000);
      }
      // R6-4: the skip path holds no claim, so it matches PENDING only; our own release may match both.
      const skip = writes.find((c) => c.where.id === 'sch-2' && c.data.sendAt);
      expect(skip.where.state.in).toEqual([ScheduledSendState.PENDING]);
      expect(release.where.state.in).toContain(ScheduledSendState.CLAIMED);
      expect(writes.some((c) => 'payload' in c.data)).toBe(false);
      expect(writes.some((c) => c.data.state === ScheduledSendState.FAILED)).toBe(false);
    });

    it('F3F4: a lock-wait timeout on a deferred agent send nudges one tick without a deferral bump (R6-5)', async () => {
      const row = {
        id: 'item-busy',
        workspaceId: WS,
        reviewedByUcUid: UC,
        payload: { sends_at: now.toISOString() },
        message: {
          id: 'message-busy',
          mailboxAccountId: 'mb-1',
          sendAt: now,
          status: EmailMessageStatus.PENDING_APPROVAL,
          fromAddress: null,
          kitId: null,
          sendAttempts: 0,
        },
      };
      const systemClient = {
        agentInboxItem: { findMany: jest.fn().mockResolvedValue([row]) },
        emailMessage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      };
      const tx = {
        emailMessage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        agentInboxItem: { update: jest.fn().mockResolvedValue({}) },
      };
      const { service, email } = make({ systemClient, tx });
      email.approveAgentInboxItem = jest.fn().mockRejectedValue(lockTimeoutError());
      quiet(service);
      expect(await service.fireDueAgentInboxSends(now)).toBe(0);
      // The write goes through withWorkspace (tx), not the system client.
      const next = new Date(now.getTime() + 30000);
      expect(tx.emailMessage.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'message-busy' }), data: { sendAt: next } }),
      );
      const update = tx.agentInboxItem.update.mock.calls[0][0];
      expect(update.data.payload.sends_at).toBe(next.toISOString());
      expect('send_cap_deferrals' in update.data.payload).toBe(false);
    });

    it('N2: a send larger than the whole cap is FAILED visibly, never deferred', async () => {
      const row = scheduled();
      const systemClient = {
        scheduledSend: {
          findMany: jest.fn().mockResolvedValue([row]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        mailboxAccount: { findFirst: jest.fn().mockResolvedValue({ id: 'mb-1' }) },
      };
      const { service, email } = make({ systemClient });
      email.composeEmail = jest.fn().mockRejectedValue(
        new BadRequestException({
          code: 'send_exceeds_daily_cap',
          message: 'too many recipients',
        }),
      );
      jest
        .spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn')
        .mockImplementation(() => undefined);
      await service.fireDueScheduledSends(now);
      const calls = systemClient.scheduledSend.updateMany.mock.calls.map((c) => c[0]);
      expect(calls.some((c) => c.data.state === ScheduledSendState.FAILED)).toBe(true);
      expect(calls.some((c) => c.data.state === ScheduledSendState.PENDING)).toBe(false);
    });

    it('N1: a capped workspace leaves the due window so another tenant is not held', async () => {
      // Stateful fake: PENDING rows are due while sendAt <= now; take limits the window.
      const rowsDb = [
        scheduled({ id: 'c1', workspaceId: 'ws-capped', sendAt: new Date(now.getTime() - 4000) }),
        scheduled({ id: 'c2', workspaceId: 'ws-capped', sendAt: new Date(now.getTime() - 3000) }),
        scheduled({ id: 'c3', workspaceId: 'ws-capped', sendAt: new Date(now.getTime() - 2000) }),
        scheduled({ id: 'o1', workspaceId: 'ws-other', sendAt: new Date(now.getTime() - 1000) }),
      ].map((r) => ({ ...r, state: ScheduledSendState.PENDING, claimedAt: null as Date | null }));
      const matches = (r: Record<string, any>, where: Record<string, any>): boolean =>
        Object.entries(where).every(([k, v]) => {
          if (k === 'state' && v && typeof v === 'object') return v.in.includes(r.state);
          return r[k] === v;
        });
      const systemClient = {
        scheduledSend: {
          findMany: jest.fn(async ({ take }: { take: number }) =>
            rowsDb
              .filter((r) => r.state === ScheduledSendState.PENDING && r.sendAt <= now)
              .sort((a, b) => a.sendAt.getTime() - b.sendAt.getTime())
              .slice(0, take),
          ),
          updateMany: jest.fn(async ({ where, data }: { where: any; data: any }) => {
            const hit = rowsDb.filter((r) => matches(r, where));
            hit.forEach((r) => Object.assign(r, data));
            return { count: hit.length };
          }),
        },
        mailboxAccount: { findFirst: jest.fn().mockResolvedValue({ id: 'mb-1' }) },
      };
      const { service, email } = make({ systemClient });
      email.composeEmail = jest.fn(async (workspaceId: string) => {
        if (workspaceId === 'ws-capped') throw capError();
        return { status: 'sent' };
      });
      jest
        .spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn')
        .mockImplementation(() => undefined);

      // Window of 3 is filled by the capped workspace; the other tenant waits one tick.
      await service.fireDueScheduledSends(now, 3);
      expect(rowsDb.filter((r) => r.workspaceId === 'ws-capped').every((r) => r.sendAt > now)).toBe(
        true,
      );
      // Next tick the capped rows are out of the due set: the other tenant sends.
      expect(await service.fireDueScheduledSends(now, 3)).toBe(1);
      expect((email.composeEmail as jest.Mock).mock.calls.map((c) => c[0])).toEqual([
        'ws-capped',
        'ws-other',
      ]);
    });

    it('F5: a deferred agent send held by the cap keeps its row, moves sendAt, and leaves the due set', async () => {
      const row = {
        id: 'due-capped',
        workspaceId: WS,
        state: AgentInboxState.PENDING,
        reviewedByUcUid: UC,
        payload: { sends_at: now.toISOString(), agent_principal: true },
        message: {
          id: 'msg-capped',
          mailboxAccountId: 'mb-1',
          status: EmailMessageStatus.PENDING_APPROVAL,
          sendAt: now,
          fromAddress: null,
          kitId: null,
          sendAttempts: 0,
        },
      };
      const tx = {
        emailMessage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        agentInboxItem: { update: jest.fn().mockResolvedValue({}) },
      };
      const { service, email } = make({
        tx,
        systemClient: { agentInboxItem: { findMany: jest.fn().mockResolvedValue([row]) } },
      });
      email.approveAgentInboxItem = jest.fn().mockRejectedValue(capError());
      jest
        .spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn')
        .mockImplementation(() => undefined);

      expect(await service.fireDueAgentInboxSends(now)).toBe(0);

      const next = new Date(now.getTime() + 30 * 60 * 1000);
      expect(tx.emailMessage.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'msg-capped',
          status: { in: [EmailMessageStatus.PENDING_APPROVAL, EmailMessageStatus.FAILED] },
        },
        data: { sendAt: next },
      });
      expect(tx.agentInboxItem.update).toHaveBeenCalledWith({
        where: { id: 'due-capped' },
        data: {
          payload: expect.objectContaining({
            sends_at: next.toISOString(),
            send_cap_deferrals: 1,
          }),
        },
      });
    });

    it('F5: a capped workspace is deferred without further attempts and does not block another', async () => {
      const mk = (id: string, workspaceId: string) => ({
        id,
        workspaceId,
        state: AgentInboxState.PENDING,
        reviewedByUcUid: UC,
        payload: { sends_at: now.toISOString(), agent_principal: true },
        message: {
          id: `m-${id}`,
          mailboxAccountId: 'mb-1',
          status: EmailMessageStatus.PENDING_APPROVAL,
          sendAt: now,
          fromAddress: null,
          kitId: null,
          sendAttempts: 0,
        },
      });
      const rows = [mk('c1', 'ws-capped'), mk('c2', 'ws-capped'), mk('o1', 'ws-other')];
      const tx = {
        emailMessage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        agentInboxItem: { update: jest.fn().mockResolvedValue({}) },
      };
      const { service, email } = make({
        tx,
        systemClient: { agentInboxItem: { findMany: jest.fn().mockResolvedValue(rows) } },
      });
      email.approveAgentInboxItem = jest.fn(async (workspaceId: string) => {
        if (workspaceId === 'ws-capped') throw capError();
        return { inbox: { state: 'approved' }, message: { status: 'sent' } };
      });
      jest
        .spyOn(
          (service as unknown as { logger: { warn: () => void; log: () => void } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      jest
        .spyOn(
          (service as unknown as { logger: { warn: () => void; log: () => void } }).logger,
          'log',
        )
        .mockImplementation(() => undefined);

      expect(await service.fireDueAgentInboxSends(now)).toBe(1);
      expect(email.approveAgentInboxItem).toHaveBeenCalledTimes(2); // c1, o1
      expect(tx.agentInboxItem.update.mock.calls.map((c) => c[0].where.id)).toEqual(['c1', 'c2']);
    });
  });
});
