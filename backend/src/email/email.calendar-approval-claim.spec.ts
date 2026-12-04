import {
  AgentInboxKind,
  AgentInboxState,
  MailboxScope,
  MembershipStatus,
  WorkspaceRole,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from './email.service';
import { CalendarService } from '../calendar/calendar.service';

/**
 * EO-TWICE-F7 (unit, hermetic): the calendar NOTICE approval must CLAIM the
 * item (conditional PENDING → APPROVED, the same pattern the mail branch uses)
 * before applying the change, so two concurrent approvals apply exactly once.
 *
 * The race is forced deterministically: the winner's prep read of the PENDING
 * row is held until the loser has ALSO read it as PENDING (both pass the
 * state check), then the loser is released. Without the claim both callers
 * reach applyCalendarApproval; with the claim only the winner does.
 *
 * Fictional data only (example.test). No network, no database.
 */

const WS = '00000000-0000-4000-8000-000000000ca1';
const UC = 'uc-uid-calendar-claim';
const COOKIE = { headers: { cookie: 'access_token=fictional-human-session' } };

interface FakeItem extends Record<string, unknown> {
  id: string;
  workspaceId: string;
  state: string;
  reviewedAt: Date | null;
}

function makeFixture(armRaceBarrier = false) {
  const item: FakeItem = {
    id: 'item-cal-1',
    workspaceId: WS,
    kind: AgentInboxKind.NOTICE,
    state: AgentInboxState.PENDING,
    messageId: null,
    smsMessageId: null,
    approvalTier: 'MAILBOX_OWNER',
    approvalReason: null,
    draftedBy: 'calendar-agent:fictional',
    summary: 'Fictional create',
    reviewedByUcUid: null,
    reviewedAt: null,
    reviewNote: null,
    bodySha256: null,
    sentBodySha256: null,
    editedBeforeSend: null,
    factualCorrection: null,
    createdAt: new Date('2026-01-02T00:00:00.000Z'),
    payload: {
      type: 'calendar_event_draft',
      operation: 'create',
      mailbox_id: 'calendar-account-1',
      calendar_id: 'calendar-1',
      request_id: 'calendar-request-fictional-1',
      event: {
        summary: 'Fictional event',
        start: '2026-11-15T10:00:00Z',
        end: '2026-11-15T11:00:00Z',
      },
    },
  };
  const items: FakeItem[] = [item];

  // Barrier: the FIRST prep read snapshots the row (MVCC-style: the snapshot is
  // taken before the await) and only then resolves, once the test says go.
  let prepReads = 0;
  let releaseFirstRead!: () => void;
  const firstReadHeld = new Promise<void>((resolve) => (releaseFirstRead = resolve));
  let firstReadArrived!: () => void;
  const firstReadPending = new Promise<void>((resolve) => (firstReadArrived = resolve));

  const snapshot = (row: FakeItem) => ({ ...row, message: null });

  const tx: any = {
    user: { findFirst: jest.fn().mockResolvedValue(null) },
    membership: {
      findUnique: jest.fn().mockResolvedValue({
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        mailboxScope: MailboxScope.ALL,
        userKey: UC,
      }),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    mailboxGrant: { findMany: jest.fn().mockResolvedValue([]) },
    mailboxAccount: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    agentInboxItem: {
      findFirst: jest.fn(async ({ where = {} }: { where?: Record<string, unknown> }) => {
        const row = items.find((i) => i.id === where.id && i.workspaceId === where.workspaceId);
        if (!row) return null;
        const snap = snapshot(row);
        if (armRaceBarrier && prepReads === 0) {
          prepReads += 1;
          firstReadArrived();
          await firstReadHeld;
        }
        return snap;
      }),
      // Conditional update with real Prisma updateMany semantics: only rows
      // matching the FULL where (including the state predicate) flip.
      updateMany: jest.fn(async ({ where = {}, data = {} }) => {
        const rows = items.filter((i) =>
          Object.entries(where).every(([key, want]) => i[key] === want),
        );
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      }),
      update: jest.fn(async ({ where = {}, data = {} }) => {
        const row = items.find((i) => i.id === where.id);
        Object.assign(row!, data);
        return snapshot(row!);
      }),
    },
    agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
  };

  const prisma = {
    withWorkspace: jest.fn((_ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
      Promise.resolve(fn(tx)),
    ),
  } as unknown as PrismaService;

  const calendar = {
    calendarBackend: jest.fn().mockResolvedValue('core'),
    applyCalendarDraft: jest.fn(),
    createEvent: jest.fn().mockResolvedValue({ id: 'fictional-event-1' }),
    updateEvent: jest.fn(),
    deleteEvent: jest.fn(),
  };

  const service = new EmailService(
    prisma,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    undefined,
    calendar as unknown as CalendarService,
  );

  const approve = () =>
    service.approveAgentInboxItem(WS, UC, 'item-cal-1', {
      note: null,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.OWNER,
      calendarIncoming: COOKIE,
    });

  return { service, tx, items, item, calendar, approve, firstReadPending, releaseFirstRead };
}

describe('EO-TWICE-F7: calendar NOTICE approval claims before applying (unit)', () => {
  it('two concurrent approvals apply the calendar change exactly once', async () => {
    const { item, calendar, approve, firstReadPending, releaseFirstRead } =
      makeFixture(true);

    // Approval #1 reads the item as PENDING, then parks inside its read.
    const first = approve();
    await firstReadPending;
    // Approval #2 now reads the SAME still-PENDING row, claims, applies, and
    // completes while #1 is parked.
    const second = approve();
    const secondResult = await second;
    releaseFirstRead();
    const firstResult = await first;

    expect(calendar.createEvent).toHaveBeenCalledTimes(1);
    expect(item.state).toBe(AgentInboxState.APPROVED);
    // Both callers get a settled (approved) view; neither throws.
    expect(secondResult?.inbox.state).toBe('approved');
    expect(firstResult?.inbox.state).toBe('approved');
  });

  it('a failed application releases the claim so the notice returns to PENDING', async () => {
    const { item, calendar, approve } = makeFixture();
    calendar.createEvent.mockRejectedValueOnce(new Error('core maintenance (fictional)'));

    await expect(approve()).rejects.toThrow('core maintenance (fictional)');
    expect(item.state).toBe(AgentInboxState.PENDING);
    expect(item.reviewedAt).toBeNull();

    // Retryable: the next approval claims cleanly and applies.
    await expect(approve()).resolves.toMatchObject({ inbox: { state: 'approved' } });
    expect(calendar.createEvent).toHaveBeenCalledTimes(2);
    expect(item.state).toBe(AgentInboxState.APPROVED);
  });

  it('an agent principal is refused before the claim and the notice stays PENDING', async () => {
    const { item, calendar, service } = makeFixture();
    await expect(
      service.approveAgentInboxItem(WS, UC, 'item-cal-1', {
        note: null,
        agentPrincipal: true,
        reviewerRole: WorkspaceRole.OWNER,
        calendarIncoming: COOKIE,
      }),
    ).rejects.toThrow('fresh verified human session');
    expect(calendar.createEvent).not.toHaveBeenCalled();
    expect(item.state).toBe(AgentInboxState.PENDING);
  });
});
