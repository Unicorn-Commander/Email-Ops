import { randomUUID } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { AgentInboxApprovalTier, AgentInboxKind, MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { CalendarIdentityError } from '../auth/keycloak-broker.service';

const COOKIE = { headers: { cookie: 'access_token=fictional-human-session' } };

describe('calendar NOTICE approval persistence (integration)', () => {
  let prisma: PrismaService;
  let service: EmailService;
  let user: User;
  let backend: 'legacy' | 'core' = 'core';
  const workspaceId = randomUUID();
  const calendar = {
    calendarBackend: jest.fn(() => backend),
    applyCalendarDraft: jest.fn(),
    createEvent: jest.fn(),
    updateEvent: jest.fn(),
    deleteEvent: jest.fn(),
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    user = await prisma.user.create({
      data: {
        id: randomUUID(),
        keycloakId: `calendar-human-${randomUUID()}`,
        email: `calendar-human-${randomUUID()}@example.com`,
        username: `calendar-human-${randomUUID()}`,
      },
    });
    await prisma.workspace.create({
      data: { id: workspaceId, slug: `calendar-approval-${workspaceId}`, displayName: 'Calendar approval fixture' },
    });
    await prisma.membership.create({
      data: {
        userKey: user.keycloakId!,
        workspaceId,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
      },
    });
    service = new EmailService(
      prisma,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      calendar as never,
    );
  });

  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: workspaceId } });
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    backend = 'core';
    calendar.applyCalendarDraft.mockResolvedValue({ id: 'fictional-event-1' });
    calendar.createEvent.mockImplementation((_workspace, _uid, _input, incoming) =>
      incoming
        ? Promise.resolve({ id: 'fictional-event-1' })
        : Promise.reject(new CalendarIdentityError(401, 'calendar_reauthentication_required')),
    );
    calendar.updateEvent.mockResolvedValue({ id: 'fictional-event-1' });
    calendar.deleteEvent.mockResolvedValue({ deleted: true });
  });

  async function item(operation: 'create' | 'update' | 'cancel' = 'create') {
    const requestId = `calendar-request-${randomUUID()}`;
    const row = await prisma.agentInboxItem.create({
      data: {
        workspaceId,
        kind: AgentInboxKind.NOTICE,
        approvalTier: AgentInboxApprovalTier.MAILBOX_OWNER,
        draftedBy: 'calendar-agent:fictional',
        summary: `Fictional ${operation}`,
        payload: {
          type: 'calendar_event_draft',
          operation,
          mailbox_id: 'calendar-account-1',
          calendar_id: 'calendar-1',
          request_id: requestId,
          ...(operation === 'cancel' ? { event_id: 'event-1', etag: 'etag-1' } : {}),
          ...(operation === 'update' ? { event_id: 'event-1', etag: 'etag-1' } : {}),
          ...(operation === 'cancel'
            ? {}
            : { event: { summary: 'Fictional event', start: '2026-11-15T10:00:00Z', end: '2026-11-15T11:00:00Z' } }),
        },
      },
    });
    return { row, requestId };
  }

  it('legacy_notice_approval_unchanged', async () => {
    backend = 'legacy';
    const { row } = await item();
    const result = await service.approveAgentInboxItem(workspaceId, user.keycloakId, row.id, {
      note: null,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.OWNER,
    });

    expect(result?.inbox.state).toBe('approved');
    expect(calendar.applyCalendarDraft).toHaveBeenCalledWith(workspaceId, user.keycloakId, expect.anything());
    await expect(prisma.agentInboxItem.findUnique({ where: { id: row.id } })).resolves.toMatchObject({
      state: 'APPROVED',
      reviewedByUcUid: user.keycloakId,
    });
  });

  it('core_pat_human_denied_stays_pending', async () => {
    const { row } = await item();
    await expect(
      service.approveAgentInboxItem(workspaceId, user.keycloakId, row.id, {
        note: null,
        agentPrincipal: false,
        reviewerRole: WorkspaceRole.OWNER,
      }),
    ).rejects.toThrow('calendar_reauthentication_required');
    await expect(prisma.agentInboxItem.findUnique({ where: { id: row.id } })).resolves.toMatchObject({
      state: 'PENDING',
      reviewedByUcUid: null,
    });
  });

  it('notice_applies_after_human_approval', async () => {
    const { row, requestId } = await item();
    const result = await service.approveAgentInboxItem(workspaceId, user.keycloakId, row.id, {
      note: 'approved by human',
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.OWNER,
      calendarIncoming: COOKIE,
    });
    expect(result?.inbox.state).toBe('approved');
    expect(calendar.createEvent).toHaveBeenCalledWith(workspaceId, user.keycloakId, expect.objectContaining({ request_id: requestId }), COOKIE);
    await expect(prisma.agentInboxItem.findUnique({ where: { id: row.id } })).resolves.toMatchObject({ state: 'APPROVED', reviewedByUcUid: user.keycloakId });
  });

  it('approved_status_only_after_application', async () => {
    const { row } = await item();
    calendar.createEvent.mockRejectedValue(new ServiceUnavailableException('core maintenance'));
    await expect(service.approveAgentInboxItem(workspaceId, user.keycloakId, row.id, {
      note: null,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.OWNER,
      calendarIncoming: COOKIE,
    })).rejects.toThrow('core maintenance');
    await expect(prisma.agentInboxItem.findUnique({ where: { id: row.id } })).resolves.toMatchObject({ state: 'PENDING', reviewedByUcUid: null });
  });

  it('agent_approved_true_denied', async () => {
    const { row } = await item();
    await expect(service.approveAgentInboxItem(workspaceId, user.keycloakId, row.id, {
      note: null,
      agentPrincipal: true,
      reviewerRole: WorkspaceRole.OWNER,
      calendarIncoming: COOKIE,
    })).rejects.toThrow('fresh verified human session');
    await expect(prisma.agentInboxItem.findUnique({ where: { id: row.id } })).resolves.toMatchObject({ state: 'PENDING' });
  });

  it('stored_approver_is_not_authorization', async () => {
    const { row } = await item();
    await prisma.agentInboxItem.update({ where: { id: row.id }, data: { reviewNote: 'stored approver' } });
    await expect(service.approveAgentInboxItem(workspaceId, user.keycloakId, row.id, {
      note: null,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.OWNER,
    })).rejects.toThrow('calendar_reauthentication_required');
    await expect(prisma.agentInboxItem.findUnique({ where: { id: row.id } })).resolves.toMatchObject({ state: 'PENDING' });
  });

  it('changed_owner_grant_or_etag_denied', async () => {
    const { row } = await item('update');
    calendar.updateEvent.mockRejectedValue(new ServiceUnavailableException('etag no longer matches'));
    await expect(service.approveAgentInboxItem(workspaceId, user.keycloakId, row.id, {
      note: null,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.OWNER,
      calendarIncoming: COOKIE,
    })).rejects.toThrow('etag no longer matches');
    expect(calendar.updateEvent).toHaveBeenCalledWith(workspaceId, user.keycloakId, expect.objectContaining({ etag: 'etag-1', request_id: expect.any(String) }), COOKIE);
    await expect(prisma.agentInboxItem.findUnique({ where: { id: row.id } })).resolves.toMatchObject({ state: 'PENDING' });
  });

  it('lost_response_applies_once', async () => {
    const { row, requestId } = await item();
    await service.approveAgentInboxItem(workspaceId, user.keycloakId, row.id, {
      note: null,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.OWNER,
      calendarIncoming: COOKIE,
    });
    await service.approveAgentInboxItem(workspaceId, user.keycloakId, row.id, {
      note: null,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.OWNER,
      calendarIncoming: COOKIE,
    });
    expect(calendar.createEvent).toHaveBeenCalledTimes(1);
    expect(calendar.createEvent.mock.calls[0][2].request_id).toBe(requestId);
    await expect(prisma.agentInboxItem.findUnique({ where: { id: row.id } })).resolves.toMatchObject({ state: 'APPROVED' });
  });

  it('maintenance_keeps_notice_pending', async () => {
    const { row } = await item('cancel');
    calendar.deleteEvent.mockRejectedValue(new ServiceUnavailableException('maintenance'));
    await expect(service.approveAgentInboxItem(workspaceId, user.keycloakId, row.id, {
      note: null,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.OWNER,
      calendarIncoming: COOKIE,
    })).rejects.toThrow('maintenance');
    await expect(prisma.agentInboxItem.findUnique({ where: { id: row.id } })).resolves.toMatchObject({ state: 'PENDING' });
  });

  it('retry_rechecks_authorization', async () => {
    const { row } = await item();
    await expect(service.approveAgentInboxItem(workspaceId, user.keycloakId, row.id, {
      note: null,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.OWNER,
    })).rejects.toThrow('calendar_reauthentication_required');
    await expect(prisma.agentInboxItem.findUnique({ where: { id: row.id } })).resolves.toMatchObject({ state: 'PENDING' });
    await service.approveAgentInboxItem(workspaceId, user.keycloakId, row.id, {
      note: null,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.OWNER,
      calendarIncoming: COOKIE,
    });
    // The unauthenticated attempt reaches the core path and is refused there; only the cookie attempt applies.
    expect(calendar.createEvent).toHaveBeenCalledTimes(2);
    expect(calendar.createEvent.mock.calls[0][3]).toBeUndefined();
    expect(calendar.createEvent.mock.calls[1][3]).toBe(COOKIE);
    await expect(prisma.agentInboxItem.findUnique({ where: { id: row.id } })).resolves.toMatchObject({ state: 'APPROVED' });
  });
});
