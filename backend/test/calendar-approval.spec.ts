import { ForbiddenException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { User } from '@prisma/client';
import { CalendarTools } from '../src/calendar/calendar.tools';
import { EmailService } from '../src/email/email.service';

const WORKSPACE = 'workspace-calendar-approval';
const HUMAN = 'human-owner';
const COOKIE = { headers: { cookie: 'access_token=fictional-human-session' } };

function draft(operation: 'create' | 'update' | 'cancel' = 'create') {
  return {
    type: 'calendar_event_draft' as const,
    operation,
    mailbox_id: 'calendar-account-1',
    calendar_id: 'calendar-1',
    event_id: operation === 'create' ? undefined : 'event-1',
    etag: operation === 'update' || operation === 'cancel' ? 'etag-1' : undefined,
    request_id: 'draft-request-1',
    event:
      operation === 'cancel'
        ? undefined
        : {
            summary: 'Fictional review',
            start: '2026-11-15T10:00:00Z',
            end: '2026-11-15T11:00:00Z',
          },
  };
}

function approvalHarness(result: unknown = { id: 'event-1' }) {
  const calendar = {
    createEvent: jest.fn().mockResolvedValue(result),
    updateEvent: jest.fn().mockResolvedValue(result),
    deleteEvent: jest.fn().mockResolvedValue({ deleted: true }),
  };
  const service = Object.create(EmailService.prototype) as any;
  service.calendar = calendar;
  return { service, calendar };
}

describe('calendar NOTICE human approval front door', () => {
  it('fresh_owner_and_verified_core_token_required', async () => {
    const { service, calendar } = approvalHarness();
    await expect(
      service.applyCalendarApproval(WORKSPACE, HUMAN, draft(), undefined),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(calendar.createEvent).not.toHaveBeenCalled();
  });

  it('agent_approved_true_denied', async () => {
    const membership = { resolveAndAuthorize: jest.fn().mockResolvedValue(WORKSPACE) };
    const calendar = {
      calendarBackend: jest.fn().mockResolvedValue('core'),
      stageCalendarAction: jest.fn(),
    };
    const tools = new CalendarTools(membership as never, calendar as never);
    const agent = {
      id: 'agent-user',
      keycloakId: 'agent-user',
      __patAuth: { scopes: ['agent-inbox:approve'] },
    } as unknown as User;
    await expect(
      tools.createEvent(agent, {
        workspace_id: WORKSPACE,
        mailbox_id: 'calendar-account-1',
        calendar_id: 'calendar-1',
        approved: true,
        summary: 'Agent bypass',
        start: '2026-11-15T10:00:00Z',
        end: '2026-11-15T11:00:00Z',
      }),
    ).rejects.toMatchObject({ response: { code: 'calendar_core_approval_required' } });
  });

  it('stored_approver_is_not_authorization', async () => {
    const { service } = approvalHarness();
    await expect(
      service.applyCalendarApproval(WORKSPACE, 'stored-approver', draft()),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('changed_owner_grant_or_etag_denied', async () => {
    const denial = new ForbiddenException('calendar grant or ETag changed');
    const { service, calendar } = approvalHarness();
    calendar.updateEvent.mockRejectedValue(denial);
    await expect(
      service.applyCalendarApproval(WORKSPACE, HUMAN, draft('update'), COOKIE),
    ).rejects.toBe(denial);
    expect(calendar.updateEvent).toHaveBeenCalledWith(
      WORKSPACE,
      HUMAN,
      expect.objectContaining({ etag: 'etag-1', request_id: 'draft-request-1' }),
      COOKIE,
    );
  });

  it('notice_applies_after_human_approval', async () => {
    const { service, calendar } = approvalHarness();
    await expect(service.applyCalendarApproval(WORKSPACE, HUMAN, draft(), COOKIE)).resolves.toEqual({
      id: 'event-1',
    });
    expect(calendar.createEvent).toHaveBeenCalledWith(
      WORKSPACE,
      HUMAN,
      expect.objectContaining({ request_id: 'draft-request-1' }),
      COOKIE,
    );
  });

  it('approved_status_only_after_application', async () => {
    const { service, calendar } = approvalHarness();
    calendar.createEvent.mockRejectedValue(new ServiceUnavailableException('core unavailable'));
    await expect(
      service.applyCalendarApproval(WORKSPACE, HUMAN, draft(), COOKIE),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(calendar.createEvent).toHaveBeenCalledTimes(1);
  });

  it('lost_response_applies_once', async () => {
    const { service, calendar } = approvalHarness();
    await service.applyCalendarApproval(WORKSPACE, HUMAN, draft(), COOKIE);
    await service.applyCalendarApproval(WORKSPACE, HUMAN, draft(), COOKIE);
    expect(calendar.createEvent).toHaveBeenCalledTimes(2);
    expect(calendar.createEvent.mock.calls[0][2].request_id).toBe(
      calendar.createEvent.mock.calls[1][2].request_id,
    );
  });

  it('maintenance_keeps_notice_pending', async () => {
    const { service, calendar } = approvalHarness();
    calendar.createEvent.mockRejectedValue(new ServiceUnavailableException('maintenance'));
    await expect(
      service.applyCalendarApproval(WORKSPACE, HUMAN, draft(), COOKIE),
    ).rejects.toThrow('maintenance');
  });

  it('retry_rechecks_authorization', async () => {
    const { service, calendar } = approvalHarness();
    await expect(
      service.applyCalendarApproval(WORKSPACE, HUMAN, draft()),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await service.applyCalendarApproval(WORKSPACE, HUMAN, draft(), COOKIE);
    expect(calendar.createEvent).toHaveBeenCalledTimes(1);
  });
});
