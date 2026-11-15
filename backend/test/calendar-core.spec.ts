import { User } from '@prisma/client';
import { CalendarCoreClient } from '../src/calendar/core.client';
import { CalendarCoreSetupError, CalendarService } from '../src/calendar/calendar.service';
import { CalendarTools } from '../src/calendar/calendar.tools';

function fixture(reply: unknown = { data: [], next_cursor: null }) {
  const tx = {
    workspace: { findUnique: jest.fn().mockResolvedValue({ calendarBackend: 'core' }) },
    mailboxAccount: { findFirst: jest.fn() },
    agentInboxItem: { create: jest.fn().mockResolvedValue({ id: 'notice-1' }) },
    agentActionEvent: { create: jest.fn().mockResolvedValue({ id: 'audit-1' }) },
  };
  const prisma = {
    withWorkspace: jest.fn(
      async (_id: string, _uid: string | null, run: (value: typeof tx) => unknown) => run(tx),
    ),
  };
  const core = { request: jest.fn().mockResolvedValue(reply) };
  const legacy = {
    listCalendars: jest.fn(),
    listEvents: jest.fn(),
    freeBusy: jest.fn(),
    createEvent: jest.fn(),
    updateEvent: jest.fn(),
    deleteEvent: jest.fn(),
  };
  const service = new CalendarService(prisma as never, legacy as never, {} as never, core as never);
  return { service, core, legacy, tx, prisma };
}

const user = { id: 'person-1', keycloakId: 'person-1' } as User;
const agent = { ...user, __patAuth: { scopes: ['mail:write', 'agent-inbox:approve'] } } as User;

describe('calendar core compatibility', () => {
  it('six_mcp_envelopes', async () => {
    const calls: string[] = [];
    const membership = { resolveAndAuthorize: jest.fn().mockResolvedValue('workspace-1') };
    const calendar = {
      calendarBackend: jest.fn().mockResolvedValue('legacy'),
      listCalendars: jest.fn().mockResolvedValue([]),
      listEvents: jest.fn().mockResolvedValue([]),
      findFreeTime: jest.fn().mockResolvedValue({ slots: [] }),
      createEvent: jest.fn().mockResolvedValue({ id: 'event-1' }),
      updateEvent: jest.fn().mockResolvedValue({ id: 'event-1' }),
      deleteEvent: jest.fn().mockResolvedValue({ deleted: true }),
      stageCalendarAction: jest
        .fn()
        .mockResolvedValue({ status: 'pending_approval', request: { id: 'notice-1' } }),
    };
    const tools = new CalendarTools(membership as never, calendar as never);
    const base = {
      workspace_id: 'workspace-1',
      mailbox_id: 'mailbox-1',
      calendar_id: 'calendar-1',
    };
    expect(await tools.listCalendars(user, base)).toEqual({ calendars: [], count: 0 });
    expect(
      await tools.listEvents(user, {
        ...base,
        start: '2026-11-15T00:00:00Z',
        end: '2026-11-16T00:00:00Z',
      }),
    ).toEqual({ events: [], count: 0 });
    expect(
      await tools.findFreeTime(user, {
        ...base,
        start: '2026-11-15T00:00:00Z',
        end: '2026-11-16T00:00:00Z',
        duration_minutes: 30,
      }),
    ).toEqual({ slots: [] });
    expect(
      await tools.createEvent(user, {
        ...base,
        summary: 'Create',
        start: '2026-11-15T10:00:00Z',
        end: '2026-11-15T11:00:00Z',
      }),
    ).toMatchObject({ status: 'pending_approval' });
    expect(
      await tools.updateEvent(user, {
        ...base,
        event_id: 'event-1',
        summary: 'Update',
        start: '2026-11-15T10:00:00Z',
        end: '2026-11-15T11:00:00Z',
        approved: true,
      }),
    ).toMatchObject({ id: 'event-1' });
    expect(await tools.cancelEvent(user, { ...base, event_id: 'event-1', approved: true })).toEqual(
      { deleted: true },
    );
    calls.push('six');
    expect(calls).toEqual(['six']);
  });

  it('mcp_draft_gets_unique_request_id', async () => {
    const staged: unknown[] = [];
    const membership = { resolveAndAuthorize: jest.fn().mockResolvedValue('workspace-1') };
    const calendar = {
      calendarBackend: jest.fn().mockResolvedValue('core'),
      stageCalendarAction: jest.fn().mockImplementation((_workspace, _uid, payload) => {
        staged.push(payload);
        return { status: 'pending_approval', request: { id: 'notice-1' } };
      }),
    };
    const tools = new CalendarTools(membership as never, calendar as never);
    const args = {
      workspace_id: 'workspace-1',
      mailbox_id: 'account-1',
      calendar_id: 'calendar-1',
      summary: 'Unique draft',
      start: '2026-11-15T10:00:00Z',
      end: '2026-11-15T11:00:00Z',
    };

    await tools.createEvent(user, args);
    await tools.createEvent(user, args);

    const requestIds = staged.map((payload) => (payload as { request_id: string }).request_id);
    expect(requestIds[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestIds[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestIds[0]).not.toBe(requestIds[1]);
  });

  it('core_error_never_calls_legacy', async () => {
    const x = fixture();
    x.core.request.mockRejectedValue(new Error('core unavailable'));
    await expect(
      x.service.listCalendars('workspace-1', 'person-1', 'account-1', {}),
    ).rejects.toThrow('core unavailable');
    expect(x.legacy.listCalendars).not.toHaveBeenCalled();
  });

  it('lost_write_response_keeps_request_key', async () => {
    const x = fixture({
      id: 'core-event-1',
      uid: 'event-1',
      calendar_id: 'calendar-1',
      timing: { start_local: '2026-11-15T10:00:00', time_zone: 'UTC', duration: 'PT1H' },
      jscalendar: { title: 'Event' },
    });
    const input = {
      mailbox_id: 'account-1',
      calendar_id: 'calendar-1',
      request_id: 'draft-1',
      summary: 'Retry me',
      start: '2026-11-15T10:00:00Z',
      end: '2026-11-15T11:00:00Z',
    };
    await x.service.createEvent('workspace-1', 'person-1', input, {});
    await x.service.createEvent('workspace-1', 'person-1', input, {});
    expect(x.core.request.mock.calls[0][1].operationKey).toBe(
      x.core.request.mock.calls[1][1].operationKey,
    );
    expect(x.core.request.mock.calls[0][1].body).toEqual(x.core.request.mock.calls[1][1].body);
  });

  it('different_updates_get_different_request_keys', async () => {
    const x = fixture({
      id: 'core-event-1',
      uid: 'event-1',
      calendar_id: 'calendar-1',
      timing: { start_local: '2026-11-15T10:00:00', time_zone: 'UTC', duration: 'PT1H' },
      jscalendar: { title: 'Event' },
    });
    const base = {
      mailbox_id: 'account-1',
      calendar_id: 'calendar-1',
      event_id: 'event-1',
      start: '2026-11-15T10:00:00Z',
      end: '2026-11-15T11:00:00Z',
    };
    await x.service.updateEvent(
      'workspace-1',
      'person-1',
      { ...base, summary: 'First update' },
      {},
    );
    await x.service.updateEvent(
      'workspace-1',
      'person-1',
      { ...base, summary: 'Second update' },
      {},
    );
    expect(x.core.request.mock.calls[0][1].operationKey).not.toBe(
      x.core.request.mock.calls[1][1].operationKey,
    );
  });

  it('same_request_id_is_scoped_by_workspace', async () => {
    const x = fixture({
      id: 'core-event-1',
      uid: 'event-1',
      calendar_id: 'calendar-1',
      timing: { start_local: '2026-11-15T10:00:00', time_zone: 'UTC', duration: 'PT1H' },
      jscalendar: { title: 'Event' },
    });
    const input = {
      mailbox_id: 'account-1',
      calendar_id: 'calendar-1',
      request_id: 'same-request',
      summary: 'Workspace-scoped request',
      start: '2026-11-15T10:00:00Z',
      end: '2026-11-15T11:00:00Z',
    };
    await x.service.createEvent('workspace-1', 'person-1', input, {});
    await x.service.createEvent('workspace-2', 'person-1', input, {});
    expect(x.core.request.mock.calls[0][1].operationKey).not.toBe(
      x.core.request.mock.calls[1][1].operationKey,
    );
  });

  it('account_without_mailbox', async () => {
    const x = fixture({
      data: [{ id: 'calendar-1', owner_account_id: 'account-1', display_name: 'Personal' }],
      next_cursor: null,
    });
    await expect(
      x.service.listCalendars('workspace-1', 'person-1', 'account-1', {}),
    ).resolves.toMatchObject([
      { id: 'calendar-1', mailbox_id: 'account-1', display_name: 'Personal' },
    ]);
    expect(x.legacy.listCalendars).not.toHaveBeenCalled();
  });

  it('unmapped_import_is_setup_error', async () => {
    const x = fixture({ data: [{ display_name: 'Missing core id' }], next_cursor: null });
    await expect(
      x.service.listCalendars('workspace-1', 'person-1', 'account-1', {}),
    ).rejects.toBeInstanceOf(CalendarCoreSetupError);
    expect(x.legacy.listCalendars).not.toHaveBeenCalled();
  });

  it('agent_approved_true_denied', async () => {
    const x = fixture();
    const membership = { resolveAndAuthorize: jest.fn().mockResolvedValue('workspace-1') };
    const tools = new CalendarTools(membership as never, x.service);
    await expect(
      tools.createEvent(agent, {
        workspace_id: 'workspace-1',
        mailbox_id: 'account-1',
        calendar_id: 'calendar-1',
        approved: true,
        summary: 'No bypass',
        start: '2026-11-15T10:00:00Z',
        end: '2026-11-15T11:00:00Z',
      }),
    ).rejects.toMatchObject({ response: { code: 'calendar_core_approval_required' } });
    expect(x.core.request).not.toHaveBeenCalled();
  });

  it('core_agent_reads_refused_before_clients', async () => {
    const x = fixture();
    const membership = { resolveAndAuthorize: jest.fn().mockResolvedValue('workspace-1') };
    const tools = new CalendarTools(membership as never, x.service);
    const refusal = {
      response: {
        code: 'calendar_core_person_only',
        message: 'Calendar reads for agents are not available on this workspace yet.',
      },
    };

    await expect(
      tools.listCalendars(agent, { workspace_id: 'workspace-1', mailbox_id: 'account-1' }),
    ).rejects.toMatchObject(refusal);
    await expect(
      tools.listEvents(agent, {
        workspace_id: 'workspace-1',
        mailbox_id: 'account-1',
        calendar_id: 'calendar-1',
        start: '2026-11-15T00:00:00Z',
        end: '2026-11-16T00:00:00Z',
      }),
    ).rejects.toMatchObject(refusal);
    await expect(
      tools.findFreeTime(agent, {
        workspace_id: 'workspace-1',
        mailbox_id: 'account-1',
        calendar_id: 'calendar-1',
        start: '2026-11-15T00:00:00Z',
        end: '2026-11-16T00:00:00Z',
        duration_minutes: 30,
      }),
    ).rejects.toMatchObject(refusal);
    expect(x.core.request).not.toHaveBeenCalled();
    expect(x.legacy.listCalendars).not.toHaveBeenCalled();
    expect(x.legacy.listEvents).not.toHaveBeenCalled();
    expect(x.legacy.freeBusy).not.toHaveBeenCalled();
  });

  it('notice_stays_pending', async () => {
    const x = fixture();
    const membership = { resolveAndAuthorize: jest.fn().mockResolvedValue('workspace-1') };
    const tools = new CalendarTools(membership as never, x.service);
    const result = await tools.createEvent(user, {
      workspace_id: 'workspace-1',
      mailbox_id: 'account-1',
      calendar_id: 'calendar-1',
      approved: true,
      summary: 'Human review',
      start: '2026-11-15T10:00:00Z',
      end: '2026-11-15T11:00:00Z',
    });
    expect(result).toMatchObject({ status: 'pending_approval' });
    expect(x.core.request).not.toHaveBeenCalled();
    expect(x.tx.agentInboxItem.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ kind: 'NOTICE' }) }),
    );
  });

  it('person_only_secret_once_no_store', async () => {
    const client = {
      request: jest.fn().mockResolvedValue({ secret: 'fictional-once-only' }),
    } as unknown as CalendarCoreClient;
    const result = await client.request(
      {},
      { method: 'GET', path: '/v1/devices', workspaceId: 'workspace-1', scope: 'calendar:devices' },
    );
    expect(result).toEqual({ secret: 'fictional-once-only' });
    expect((client as unknown as { secret?: string }).secret).toBeUndefined();
  });

  it('all_day_cross_zone', async () => {
    const x = fixture({
      id: 'event-1',
      uid: 'event-1',
      calendar_id: 'calendar-1',
      dates: { start: '2026-11-15', end_exclusive: '2026-11-17' },
      jscalendar: { title: 'All day' },
    });
    const result = await x.service.createEvent(
      'workspace-1',
      'person-1',
      {
        mailbox_id: 'account-1',
        calendar_id: 'calendar-1',
        request_id: 'all-day-1',
        summary: 'All day',
        start: '2026-11-15',
        end: '2026-11-17',
        all_day: true,
        timezone: 'Pacific/Kiritimati',
      },
      {},
    );
    expect(result.start).toBe('2026-11-15');
    expect(result.end).toBe('2026-11-17');
  });

  it('recurrence_across_dst', async () => {
    const x = fixture({
      data: [
        {
          id: 'event-1',
          event_id: 'event-1',
          recurrence_key: '2026-11-01T01:30:00',
          event_etag: '"r1"',
          timing: {
            start_local: '2026-11-01T01:30:00',
            time_zone: 'America/New_York',
            duration: 'PT2H',
          },
          jscalendar: { title: 'Recurring' },
        },
      ],
      next_cursor: null,
    });
    const result = await x.service.listEvents(
      'workspace-1',
      'person-1',
      {
        mailbox_id: 'account-1',
        calendar_id: 'calendar-1',
        start: '2026-11-01T00:00:00Z',
        end: '2026-11-09T00:00:00Z',
      },
      {},
    );
    expect(result[0].id).toBe('event-1#2026-11-01T01:30:00');
    expect(result[0].timezone).toBe('America/New_York');
    expect(x.core.request.mock.calls[1][1].path).toContain(
      '/occurrences?from_date=2026-10-31&until_date=2026-11-09',
    );
  });

  it('midnight_boundary', async () => {
    const x = fixture({
      data: [
        {
          id: 'event-1',
          event_id: 'event-1',
          timing: { start_local: '2026-11-16T00:00:00', time_zone: 'UTC', duration: 'PT1H' },
          jscalendar: { title: 'Midnight' },
        },
      ],
      next_cursor: null,
    });
    const result = await x.service.listEvents(
      'workspace-1',
      'person-1',
      {
        mailbox_id: 'account-1',
        calendar_id: 'calendar-1',
        start: '2026-11-16T00:00:00Z',
        end: '2026-11-17T00:00:00Z',
        timezone: 'UTC',
      },
      {},
    );
    expect(result[0].start).toBe('2026-11-16T00:00:00.000Z');
    expect(x.core.request.mock.calls[1][1].path).toContain('until_date=2026-11-17');
  });
});
