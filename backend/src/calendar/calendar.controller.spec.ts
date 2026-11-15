import { UnauthorizedException } from '@nestjs/common';
import { User } from '@prisma/client';
import { CalendarController } from './calendar.controller';
import { CalendarService } from './calendar.service';

const human = { id: 'human-1', keycloakId: 'person-1' } as User;
const request = { headers: { cookie: 'access_token=fictional' } } as any;

function setup() {
  const calendar = {
    listCalendars: jest.fn().mockResolvedValue([]),
    listEvents: jest.fn().mockResolvedValue([]),
    freeBusy: jest.fn().mockResolvedValue({ busy: [] }),
    findFreeTime: jest.fn().mockResolvedValue({ slots: [] }),
    createEvent: jest.fn().mockResolvedValue({ id: 'event-1' }),
    updateEvent: jest.fn().mockResolvedValue({ id: 'event-1' }),
    deleteEvent: jest.fn().mockResolvedValue({ deleted: true }),
  };
  return { controller: new CalendarController(calendar as unknown as CalendarService), calendar };
}

describe('CalendarController core request forwarding', () => {
  it('passes the same request through every read and write without a mailbox', async () => {
    const { controller, calendar } = setup();
    const range = { calendar_id: 'calendar-1', start: '2026-10-01T00:00:00Z', end: '2026-11-01T00:00:00Z' };
    await controller.listCalendars('workspace-1', human, {}, request);
    await controller.listEvents('workspace-1', human, range, request);
    await controller.freeBusy('workspace-1', human, range, request);
    await controller.findFreeTime('workspace-1', human, { ...range, duration_minutes: 30 }, request);
    await controller.createEvent('workspace-1', human, { calendar_id: 'calendar-1', summary: 'Focus', start: range.start, end: range.end, request_id: 'same-key' }, request);
    await controller.updateEvent('workspace-1', human, 'event-1', { calendar_id: 'calendar-1', summary: 'Focus', start: range.start, end: range.end, request_id: 'same-key' }, request);
    await controller.deleteEvent('workspace-1', human, 'event-1', { calendar_id: 'calendar-1', request_id: 'same-key' }, request);
    expect(calendar.listCalendars).toHaveBeenCalledWith('workspace-1', expect.anything(), '', request);
    expect(calendar.listEvents).toHaveBeenCalledWith('workspace-1', expect.anything(), { ...range, mailbox_id: '' }, request);
    for (const method of ['freeBusy', 'findFreeTime', 'createEvent', 'updateEvent', 'deleteEvent'] as const) {
      expect(calendar[method].mock.calls[0].at(-1)).toBe(request);
    }
    expect(calendar.createEvent.mock.calls[0][2]).toMatchObject({ mailbox_id: '', request_id: 'same-key' });
    expect(calendar.deleteEvent.mock.calls[0][2]).toMatchObject({ mailbox_id: '', request_id: 'same-key' });
  });

  it('keeps the core client reauthentication response for PAT requests', async () => {
    const { controller, calendar } = setup();
    calendar.listCalendars.mockRejectedValue(new UnauthorizedException({ code: 'calendar_reauthentication_required' }));
    await expect(controller.listCalendars('workspace-1', human, {}, { headers: {} } as any)).rejects.toMatchObject({
      status: 401,
      response: { code: 'calendar_reauthentication_required' },
    });
  });
});
