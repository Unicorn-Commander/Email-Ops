import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AgentActionKind, AgentInboxApprovalTier, AgentInboxKind } from '@prisma/client';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { assertMailboxVisible } from '../common/mailbox/mailbox-scope';
import { CalDavPort } from './caldav.port';
import { CalendarCredentialsPort } from './calendar-credentials.port';
import {
  CalendarBusyInterval,
  CalendarCredentialMailbox,
  CalendarDraftPayload,
  CalendarEventInput,
  CalendarEventView,
  CalendarFindFreeTimeInput,
  CalendarRange,
  CalendarView,
  DEFAULT_CALENDAR_TIMEZONE,
} from './calendar.types';
import { formatCalendarDate, parseICalendarEvents, serializeICalendarEvent } from './icalendar';
import {
  CalendarCoreClient,
  CalendarCoreIncomingRequest,
  coreCreateBody,
  coreEventPath,
  corePatchBody,
  coreRange,
} from './core.client';

interface VisibleMailbox extends CalendarCredentialMailbox {
  workspaceId: string;
}

interface CalendarWithMailbox {
  mailbox: VisibleMailbox;
  calendar: CalendarView;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isoDate(value: string, field: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new BadRequestException(`${field} must be an ISO date.`);
  return date;
}

function rangeDates(range: CalendarRange): { start: Date; end: Date } {
  const start = isoDate(range.start, 'start');
  const end = isoDate(range.end, 'end');
  if (end <= start) throw new BadRequestException('Calendar range end must be after start.');
  return { start, end };
}

function timeParts(value: string): { hour: number; minute: number } {
  const match = value.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) throw new BadRequestException('Workday times must use HH:MM.');
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) throw new BadRequestException('Workday time is out of range.');
  return { hour, minute };
}

function calendarEventPayload(input: CalendarEventInput): CalendarEventInput {
  const summary = input.summary?.trim();
  if (!summary) throw new BadRequestException('Calendar event summary is required.');
  const allDay = input.all_day === true;
  const start =
    allDay && /^\d{4}-\d{2}-\d{2}$/.test(input.start)
      ? input.start
      : isoDate(input.start, 'start').toISOString();
  const end =
    allDay && /^\d{4}-\d{2}-\d{2}$/.test(input.end)
      ? input.end
      : isoDate(input.end, 'end').toISOString();
  if (!allDay && new Date(end).getTime() <= new Date(start).getTime()) {
    throw new BadRequestException('Calendar event end must be after start.');
  }
  if (allDay && end <= start)
    throw new BadRequestException('All-day event end date must be after start date.');
  return {
    uid: input.uid?.trim() || undefined,
    summary,
    description: input.description?.trim() || null,
    location: input.location?.trim() || null,
    start,
    end,
    all_day: allDay,
    timezone: input.timezone?.trim() || DEFAULT_CALENDAR_TIMEZONE,
    recurrence_rule: input.recurrence_rule?.trim() || null,
    attendees: (input.attendees ?? []).map((address) => address.trim()).filter(Boolean),
    organizer: input.organizer?.trim() || null,
    status: input.status?.trim() || null,
    url: input.url?.trim() || null,
  };
}

export type CalendarDraftRequestPayload = CalendarDraftPayload & { request_id?: string };

export function getCalendarDraftPayload(value: unknown): CalendarDraftRequestPayload | null {
  if (!isRecord(value) || value.type !== 'calendar_event_draft') return null;
  if (
    (value.operation !== 'create' &&
      value.operation !== 'update' &&
      value.operation !== 'cancel') ||
    typeof value.mailbox_id !== 'string' ||
    typeof value.calendar_id !== 'string'
  ) {
    return null;
  }
  if (value.operation !== 'cancel' && !isRecord(value.event)) return null;
  return {
    type: 'calendar_event_draft',
    operation: value.operation,
    mailbox_id: value.mailbox_id,
    calendar_id: value.calendar_id,
    event_id: typeof value.event_id === 'string' ? value.event_id : undefined,
    etag: typeof value.etag === 'string' ? value.etag : null,
    request_id: typeof value.request_id === 'string' ? value.request_id : undefined,
    event: value.event as unknown as CalendarEventInput | undefined,
  };
}

export class CalendarCorePersonOnlyError extends ForbiddenException {
  readonly code = 'calendar_core_person_only';

  constructor() {
    super({
      code: 'calendar_core_person_only',
      message: 'Calendar reads for agents are not available on this workspace yet.',
    });
  }
}

export class CalendarCoreSetupError extends ServiceUnavailableException {
  readonly code = 'calendar_core_setup_required';

  constructor() {
    super({
      code: 'calendar_core_setup_required',
      message: 'Calendar core account mapping is not configured for this workspace.',
    });
  }
}

@Injectable()
export class CalendarService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly caldav: CalDavPort,
    private readonly credentials: CalendarCredentialsPort,
    private readonly core?: CalendarCoreClient,
  ) {}

  async calendarBackend(workspaceId: string, ucUid: string | null): Promise<'legacy' | 'core'> {
    const setting = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) =>
      tx.workspace?.findUnique
        ? tx.workspace.findUnique({ where: { id: workspaceId }, select: { calendarBackend: true } })
        : undefined,
    );
    // Older isolated unit fixtures construct only the calendar-related Prisma
    // delegates. Production Prisma always has this delegate, so undefined is
    // only a compatibility accommodation for those fixtures.
    if (setting === undefined) return 'legacy';
    if (!setting || (setting.calendarBackend !== 'legacy' && setting.calendarBackend !== 'core')) {
      throw new InternalServerErrorException('Workspace calendar backend setting is invalid.');
    }
    return setting.calendarBackend;
  }

  async deviceStatus<T = unknown>(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
  ): Promise<T> {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.deviceStatus<T>(incoming, workspaceId);
  }

  async enrollDevice<T = unknown>(
    workspaceId: string,
    ucUid: string | null,
    body: Record<string, unknown>,
    incoming: CalendarCoreIncomingRequest,
    requestId?: string,
  ): Promise<T> {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.enrollDevice<T>(incoming, workspaceId, body, requestId);
  }

  async calendarFeed<T = unknown>(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
    page?: { limit?: number; cursor?: string },
  ): Promise<T> {
    await this.requireCore(workspaceId, ucUid);
    return page
      ? this.core!.calendarFeed<T>(incoming, workspaceId, page)
      : this.core!.calendarFeed<T>(incoming, workspaceId);
  }

  async listEnrollmentSessions(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
    page?: { limit?: number; cursor?: string },
  ) {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.listEnrollmentSessions(incoming, workspaceId, page);
  }

  async createEnrollmentSession(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
    body: { label: string; platform: 'apple' | 'android' | 'other' },
    requestId?: string,
  ) {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.createEnrollmentSession(incoming, workspaceId, body, requestId);
  }

  async approveEnrollmentSession(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
    sessionId: string,
    etag: string,
    requestId?: string,
  ) {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.approveEnrollmentSession(incoming, workspaceId, sessionId, etag, requestId);
  }

  async revokeEnrollmentSession(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
    sessionId: string,
    etag: string,
    requestId?: string,
  ) {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.revokeEnrollmentSession(incoming, workspaceId, sessionId, etag, requestId);
  }

  async issueFeedLink(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
    body: { label: string; calendar_ids: string[]; mode: 'full' | 'busy'; expires_at?: string },
    requestId?: string,
  ) {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.issueFeedLink(incoming, workspaceId, body, requestId);
  }

  async rotateFeedLink(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
    feedId: string,
    etag: string,
    requestId?: string,
  ) {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.rotateFeedLink(incoming, workspaceId, feedId, etag, requestId);
  }

  async revokeFeedLink(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
    feedId: string,
    etag: string,
    requestId?: string,
  ) {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.revokeFeedLink(incoming, workspaceId, feedId, etag, requestId);
  }

  async createCalendar(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
    body: {
      display_name: string;
      timezone: string;
      description?: string;
      color?: string | null;
      owner_account_id?: string;
    },
    requestId?: string,
  ) {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.createCalendar(incoming, workspaceId, body, requestId);
  }

  async getCalendar(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
    calendarId: string,
  ) {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.getCalendar(incoming, workspaceId, calendarId);
  }

  async updateCalendar(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
    calendarId: string,
    body: { display_name?: string; timezone?: string; description?: string; color?: string | null },
    etag: string,
    requestId?: string,
  ) {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.updateCalendar(incoming, workspaceId, calendarId, body, etag, requestId);
  }

  async deleteCalendar(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
    calendarId: string,
    etag: string,
    requestId?: string,
  ) {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.deleteCalendar(incoming, workspaceId, calendarId, etag, requestId);
  }

  async getAccount(
    workspaceId: string,
    ucUid: string | null,
    incoming: CalendarCoreIncomingRequest,
  ) {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.getAccount(incoming, workspaceId);
  }

  async setDefaultCalendar<T = unknown>(
    workspaceId: string,
    ucUid: string | null,
    calendarId: string,
    incoming: CalendarCoreIncomingRequest,
    requestId?: string,
  ): Promise<T> {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.setDefaultCalendar<T>(incoming, workspaceId, calendarId, requestId);
  }

  async revokeDevice<T = unknown>(
    workspaceId: string,
    ucUid: string | null,
    deviceId: string,
    incoming: CalendarCoreIncomingRequest,
  ): Promise<T> {
    await this.requireCore(workspaceId, ucUid);
    return this.coreRequest<T>(incoming, {
      method: 'DELETE',
      path: `/v1/device-passwords/${encodeURIComponent(deviceId)}`,
      workspaceId,
      scope: 'calendar:devices',
      operationKey: coreIdempotencyKey('revoke-device', workspaceId, undefined, deviceId, null),
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  private async requireCore(workspaceId: string, ucUid: string | null): Promise<void> {
    if ((await this.calendarBackend(workspaceId, ucUid)) !== 'core') {
      throw new BadRequestException('Calendar core is not enabled for this workspace.');
    }
    if (!this.core) throw new ServiceUnavailableException('Calendar core is unavailable.');
  }

  private async visibleMailbox(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
  ): Promise<VisibleMailbox | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const mailbox = await tx.mailboxAccount.findFirst({ where: { id: mailboxId, workspaceId } });
      if (!mailbox) return null;
      await assertMailboxVisible(tx, workspaceId, ucUid, mailbox);
      return {
        id: mailbox.id,
        emailAddress: mailbox.emailAddress,
        provider: mailbox.provider,
        ownerKind: mailbox.ownerKind,
        ownerKey: mailbox.ownerKey,
        workspaceId,
      };
    });
  }

  private async mailboxOrThrow(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
  ): Promise<VisibleMailbox> {
    const mailbox = await this.visibleMailbox(workspaceId, ucUid, mailboxId);
    if (!mailbox) throw new NotFoundException('Mailbox not found in this workspace.');
    if (!['james', 'stalwart'].includes(mailbox.provider.toLowerCase())) {
      throw new BadRequestException('Calendar is available only for a Davis-backed mailbox.');
    }
    return mailbox;
  }

  private async credentialFor(mailbox: VisibleMailbox) {
    const credential = await this.credentials.resolve(mailbox.workspaceId, mailbox);
    if (!credential) {
      throw new ServiceUnavailableException(
        'Calendar mailbox credentials are not configured. A Davis app-key bridge is required before the calendar can connect.',
      );
    }
    return credential;
  }

  private async calendarFor(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    calendarId: string,
  ): Promise<CalendarWithMailbox> {
    const mailbox = await this.mailboxOrThrow(workspaceId, ucUid, mailboxId);
    const credential = await this.credentialFor(mailbox);
    const calendars = await this.caldav.listCalendars(credential, mailbox.emailAddress, mailbox.id);
    const calendar = calendars.find(
      (item) =>
        item.id === calendarId || item.href === calendarId || item.display_name === calendarId,
    );
    if (!calendar) throw new NotFoundException('Calendar not found in this mailbox.');
    return { mailbox, calendar };
  }

  async listCalendars(
    workspaceId: string,
    ucUid: string | null,
    mailboxId: string,
    incoming?: CalendarCoreIncomingRequest,
  ): Promise<CalendarView[]> {
    if ((await this.calendarBackend(workspaceId, ucUid)) === 'core') {
      const values = await this.corePages(incoming, '/v1/calendars', workspaceId, 'calendar:busy');
      return this.coreCalendars(values, mailboxId);
    }
    const mailbox = await this.mailboxOrThrow(workspaceId, ucUid, mailboxId);
    const credential = await this.credentialFor(mailbox);
    return this.caldav.listCalendars(credential, mailbox.emailAddress, mailbox.id);
  }

  async listEvents(
    workspaceId: string,
    ucUid: string | null,
    input: CalendarRange & { mailbox_id: string; calendar_id: string; timezone?: string | null },
    incoming?: CalendarCoreIncomingRequest,
  ): Promise<CalendarEventView[]> {
    const { start, end } = rangeDates(input);
    if ((await this.calendarBackend(workspaceId, ucUid)) === 'core') {
      const zone = input.timezone || DEFAULT_CALENDAR_TIMEZONE;
      const query = new URLSearchParams(coreRange(input.start, input.end, zone));
      const root = `/v1/calendars/${encodeURIComponent(input.calendar_id)}`;
      const masters = await this.corePages(incoming, `${root}/events?${query}`, workspaceId);
      const byId = new Map(
        masters.map((value) => {
          const row = record(value);
          return [stringValue(row.id), row] as const;
        }),
      );
      const occurrences = await this.corePages(
        incoming,
        `${root}/occurrences?${query}`,
        workspaceId,
      );
      const values = occurrences.map((value) => {
        const occurrence = record(value);
        const master = byId.get(stringValue(occurrence.event_id ?? occurrence.id));
        if (!master) throw new CalendarCoreSetupError();
        return {
          ...master,
          ...occurrence,
          jscalendar: master.jscalendar,
          uid: master.uid,
          calendar_id: master.calendar_id ?? input.calendar_id,
        };
      });
      return this.coreEvents(values, input).filter((event) => {
        const begin = Date.parse(event.start);
        const finish = Date.parse(event.end);
        return (
          event.all_day ||
          (!Number.isNaN(begin) &&
            !Number.isNaN(finish) &&
            begin < end.getTime() &&
            finish > start.getTime())
        );
      });
    }
    const { mailbox, calendar } = await this.calendarFor(
      workspaceId,
      ucUid,
      input.mailbox_id,
      input.calendar_id,
    );
    const credential = await this.credentialFor(mailbox);
    const remoteEvents = await this.caldav.listEvents(credential, calendar.href, start, end);
    const timezone = input.timezone || calendar.timezone || DEFAULT_CALENDAR_TIMEZONE;
    return remoteEvents.flatMap((remote) =>
      parseICalendarEvents(remote.data, start, end, timezone).map((event) => ({
        ...event,
        id: event.recurrence_rule ? `${remote.href}#${event.start}` : remote.href,
        href: remote.href,
        etag: remote.etag,
        mailbox_id: mailbox.id,
        calendar_id: calendar.id,
      })),
    );
  }

  async freeBusy(
    workspaceId: string,
    ucUid: string | null,
    input: CalendarRange & { mailbox_id: string; calendar_id: string },
    incoming?: CalendarCoreIncomingRequest,
  ): Promise<{ busy: CalendarBusyInterval[] }> {
    const { start, end } = rangeDates(input);
    if ((await this.calendarBackend(workspaceId, ucUid)) === 'core') {
      const raw = await this.coreRequest(incoming, {
        method: 'POST',
        path: '/v1/busy-query',
        workspaceId,
        scope: 'calendar:busy',
        operationKey: coreIdempotencyKey('busy', workspaceId, undefined, undefined, input),
        body: {
          calendar_ids: [input.calendar_id],
          ...coreRange(input.start, input.end, DEFAULT_CALENDAR_TIMEZONE),
        },
      });
      return { busy: this.coreBusy(raw, start, end) };
    }
    const { mailbox, calendar } = await this.calendarFor(
      workspaceId,
      ucUid,
      input.mailbox_id,
      input.calendar_id,
    );
    const credential = await this.credentialFor(mailbox);
    let busy = await this.caldav.freeBusy(credential, calendar.href, start, end);
    if (!busy.length) {
      const remoteEvents = await this.caldav.listEvents(credential, calendar.href, start, end);
      busy = remoteEvents.flatMap((remote) =>
        parseICalendarEvents(remote.data, start, end, calendar.timezone).map((event) => ({
          start: event.start,
          end: event.end,
          type: 'BUSY',
        })),
      );
    }
    return { busy: mergeBusy(busy, start, end) };
  }

  async findFreeTime(
    workspaceId: string,
    ucUid: string | null,
    input: CalendarFindFreeTimeInput,
    incoming?: CalendarCoreIncomingRequest,
  ): Promise<{
    slots: Array<{ start: string; end: string; display_start: string; display_end: string }>;
  }> {
    if (
      !Number.isInteger(input.duration_minutes) ||
      input.duration_minutes < 5 ||
      input.duration_minutes > 1_440
    ) {
      throw new BadRequestException('duration_minutes must be between 5 and 1440.');
    }
    const { start, end } = rangeDates(input);
    const timezone = input.timezone || DEFAULT_CALENDAR_TIMEZONE;
    const workdayStart = timeParts(input.workday_start ?? '09:00');
    const workdayEnd = timeParts(input.workday_end ?? '17:00');
    const durationMs = input.duration_minutes * 60_000;
    if ((await this.calendarBackend(workspaceId, ucUid)) === 'core') {
      const raw = await this.coreRequest(incoming, {
        method: 'POST',
        path: '/v1/free-slots',
        workspaceId,
        scope: 'calendar:busy',
        operationKey: coreIdempotencyKey('slots', workspaceId, undefined, undefined, input),
        body: {
          calendar_ids: [input.calendar_id],
          ...coreRange(input.start, input.end, timezone),
          duration_minutes: input.duration_minutes,
          limit: Math.min(100, Math.max(1, input.limit ?? 10)),
        },
      });
      return this.coreSlots(raw, input.timezone || DEFAULT_CALENDAR_TIMEZONE);
    }
    const busy = (await this.freeBusy(workspaceId, ucUid, input)).busy;
    const limit = Math.min(20, Math.max(1, input.limit ?? 10));
    const slots: Array<{ start: string; end: string; display_start: string; display_end: string }> =
      [];
    for (
      let candidate = new Date(Math.ceil(start.getTime() / 1_800_000) * 1_800_000);
      candidate.getTime() + durationMs <= end.getTime();
      candidate = new Date(candidate.getTime() + 1_800_000)
    ) {
      const local = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        hourCycle: 'h23',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
      }).formatToParts(candidate);
      const values = new Map(local.map((part) => [part.type, part.value]));
      const weekday = values.get('weekday');
      const hour = Number(values.get('hour'));
      const minute = Number(values.get('minute'));
      const localMinutes = hour * 60 + minute;
      if (
        weekday === 'Sun' ||
        weekday === 'Sat' ||
        localMinutes < workdayStart.hour * 60 + workdayStart.minute ||
        localMinutes + input.duration_minutes > workdayEnd.hour * 60 + workdayEnd.minute
      )
        continue;
      const candidateEnd = new Date(candidate.getTime() + durationMs);
      if (
        busy.some(
          (interval) =>
            new Date(interval.start) < candidateEnd && new Date(interval.end) > candidate,
        )
      )
        continue;
      slots.push({
        start: candidate.toISOString(),
        end: candidateEnd.toISOString(),
        display_start: displayDate(candidate, timezone),
        display_end: displayDate(candidateEnd, timezone),
      });
      if (slots.length >= limit) break;
    }
    return { slots };
  }

  async createEvent(
    workspaceId: string,
    ucUid: string | null,
    input: CalendarEventInput & { mailbox_id: string; calendar_id: string; request_id?: string },
    incoming?: CalendarCoreIncomingRequest,
  ): Promise<CalendarEventView> {
    const backend = await this.calendarBackend(workspaceId, ucUid);
    const normalized = calendarEventPayload({
      ...input,
      uid: input.uid ?? (backend === 'core' ? stableCoreUid(workspaceId, input) : randomUUID()),
    });
    if (backend === 'core') {
      const raw = await this.coreRequest(incoming, {
        method: 'POST',
        path: `/v1/calendars/${encodeURIComponent(input.calendar_id)}/events`,
        workspaceId,
        scope: 'calendar:write',
        operationKey: coreIdempotencyKey('create', workspaceId, input.request_id, undefined, {
          ...normalized,
          uid: input.uid ?? null,
        }),
        body: coreCreateBody(normalized),
      });
      return this.coreEventView(raw, input.mailbox_id, input.calendar_id, normalized);
    }
    const { mailbox, calendar } = await this.calendarFor(
      workspaceId,
      ucUid,
      input.mailbox_id,
      input.calendar_id,
    );
    const credential = await this.credentialFor(mailbox);
    const data = serializeICalendarEvent(normalized);
    const written = await this.caldav.createEvent(credential, calendar.href, normalized.uid!, data);
    return this.localEvent(normalized, written.href, written.etag, mailbox.id, calendar.id);
  }

  async updateEvent(
    workspaceId: string,
    ucUid: string | null,
    input: CalendarEventInput & {
      mailbox_id: string;
      calendar_id: string;
      event_id: string;
      etag?: string | null;
      request_id?: string;
    },
    incoming?: CalendarCoreIncomingRequest,
  ): Promise<CalendarEventView> {
    const backend = await this.calendarBackend(workspaceId, ucUid);
    const eventHref = input.event_id;
    const uid = input.uid ?? uidFromHref(eventHref);
    const normalized = calendarEventPayload({ ...input, uid });
    if (backend === 'core') {
      const raw = await this.coreRequest(incoming, {
        method: 'PATCH',
        path: coreEventPath(input.calendar_id, input.event_id),
        workspaceId,
        scope: 'calendar:write',
        operationKey: coreIdempotencyKey('update', workspaceId, input.request_id, input.event_id, {
          event: normalized,
          etag: input.etag ?? null,
        }),
        headers: input.etag ? { 'If-Match': input.etag } : undefined,
        body: corePatchBody(normalized),
      });
      return this.coreEventView(raw, input.mailbox_id, input.calendar_id, normalized);
    }
    const { mailbox, calendar } = await this.calendarFor(
      workspaceId,
      ucUid,
      input.mailbox_id,
      input.calendar_id,
    );
    const credential = await this.credentialFor(mailbox);
    const legacyEventHref = eventHrefFor(calendar.href, input.event_id);
    const written = await this.caldav.updateEvent(
      credential,
      legacyEventHref,
      serializeICalendarEvent(normalized),
      input.etag,
    );
    return this.localEvent(normalized, written.href, written.etag, mailbox.id, calendar.id);
  }

  async deleteEvent(
    workspaceId: string,
    ucUid: string | null,
    input: {
      mailbox_id: string;
      calendar_id: string;
      event_id: string;
      etag?: string | null;
      request_id?: string;
    },
    incoming?: CalendarCoreIncomingRequest,
  ): Promise<{ deleted: boolean }> {
    if ((await this.calendarBackend(workspaceId, ucUid)) === 'core') {
      await this.coreRequest(incoming, {
        method: 'DELETE',
        path: coreEventPath(input.calendar_id, input.event_id),
        workspaceId,
        scope: 'calendar:write',
        operationKey: coreIdempotencyKey('cancel', workspaceId, input.request_id, input.event_id, {
          mailbox_id: input.mailbox_id,
          calendar_id: input.calendar_id,
          etag: input.etag ?? null,
        }),
        headers: input.etag ? { 'If-Match': input.etag } : undefined,
      });
      return { deleted: true };
    }
    const { mailbox, calendar } = await this.calendarFor(
      workspaceId,
      ucUid,
      input.mailbox_id,
      input.calendar_id,
    );
    const credential = await this.credentialFor(mailbox);
    await this.caldav.deleteEvent(
      credential,
      eventHrefFor(calendar.href, input.event_id),
      input.etag,
    );
    return { deleted: true };
  }

  async stageCalendarAction(
    workspaceId: string,
    ucUid: string | null,
    payload: CalendarDraftRequestPayload,
    draftedBy: string,
  ): Promise<{
    status: 'pending_approval';
    request: { id: string; summary: string; operation: string };
  }> {
    const parsed = getCalendarDraftPayload(payload);
    if (!parsed) throw new BadRequestException('Invalid calendar draft.');
    const backend = await this.calendarBackend(workspaceId, ucUid);
    if (backend === 'legacy') await this.mailboxOrThrow(workspaceId, ucUid, parsed.mailbox_id);
    const summary =
      parsed.operation === 'cancel'
        ? `Cancel calendar event ${parsed.event_id ?? ''}`
        : `${parsed.operation === 'create' ? 'Create' : 'Update'} calendar event: ${parsed.event?.summary ?? '(untitled)'}`;
    const request = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const item = await tx.agentInboxItem.create({
        data: {
          workspaceId,
          kind: AgentInboxKind.NOTICE,
          approvalTier: AgentInboxApprovalTier.MAILBOX_OWNER,
          draftedBy,
          summary,
          payload: parsed as unknown as object,
        },
      });
      await tx.agentActionEvent.create({
        data: {
          workspaceId,
          kind: AgentActionKind.STAGED_FOR_APPROVAL,
          agentKey: draftedBy,
          actorUcUid: ucUid,
          detail: summary,
        },
      });
      return item;
    });
    return {
      status: 'pending_approval',
      request: { id: request.id, summary, operation: parsed.operation },
    };
  }

  async applyCalendarDraft(
    workspaceId: string,
    ucUid: string | null,
    payload: CalendarDraftRequestPayload,
  ): Promise<CalendarEventView | { deleted: boolean }> {
    const parsed = getCalendarDraftPayload(payload);
    if (!parsed) throw new BadRequestException('Invalid calendar draft.');
    if (parsed.operation === 'cancel') {
      if (!parsed.event_id)
        throw new BadRequestException('Calendar cancellation requires event_id.');
      return this.deleteEvent(
        workspaceId,
        ucUid,
        {
          mailbox_id: parsed.mailbox_id,
          calendar_id: parsed.calendar_id,
          event_id: parsed.event_id,
          etag: parsed.etag,
          request_id: parsed.request_id,
        },
        undefined,
      );
    }
    if (!parsed.event) throw new BadRequestException('Calendar write requires event details.');
    if (parsed.operation === 'create') {
      return this.createEvent(
        workspaceId,
        ucUid,
        {
          ...parsed.event,
          mailbox_id: parsed.mailbox_id,
          calendar_id: parsed.calendar_id,
          request_id: parsed.request_id,
        },
        undefined,
      );
    }
    if (!parsed.event_id) throw new BadRequestException('Calendar update requires event_id.');
    return this.updateEvent(
      workspaceId,
      ucUid,
      {
        ...parsed.event,
        mailbox_id: parsed.mailbox_id,
        calendar_id: parsed.calendar_id,
        event_id: parsed.event_id,
        etag: parsed.etag,
        request_id: parsed.request_id,
      },
      undefined,
    );
  }

  private async coreRequest<T>(
    incoming: CalendarCoreIncomingRequest | undefined,
    operation: Parameters<CalendarCoreClient['request']>[1],
  ): Promise<T> {
    if (!this.core) throw new ServiceUnavailableException('Calendar core is unavailable.');
    // The client owns all identity exchange and error redaction. In particular,
    // this method never catches a core error to retry through CalDAV.
    return this.core.request<T>(incoming ?? {}, operation);
  }

  private async corePages(
    incoming: CalendarCoreIncomingRequest | undefined,
    path: string,
    workspaceId: string,
    scope: 'calendar:read' | 'calendar:busy' = 'calendar:read',
  ): Promise<unknown[]> {
    const values: unknown[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const current = cursor
        ? `${path}${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`
        : path;
      const page = await this.coreRequest<unknown>(incoming, {
        method: 'GET',
        path: current,
        workspaceId,
        scope,
      });
      if (
        !isRecord(page) ||
        !Array.isArray(page.data) ||
        (page.next_cursor !== null && typeof page.next_cursor !== 'string')
      )
        throw new CalendarCoreSetupError();
      values.push(...page.data);
      cursor = page.next_cursor as string | null;
      if (cursor) {
        if (seen.has(cursor)) throw new CalendarCoreSetupError();
        seen.add(cursor);
      }
    } while (cursor);
    return values;
  }

  private coreCalendars(raw: unknown, fallbackAccountId: string): CalendarView[] {
    const values = strictArray(raw);
    return values.map((value) => {
      const row = record(value);
      const id = stringValue(row.id ?? row.calendar_id ?? row.account_id);
      if (!id) throw new CalendarCoreSetupError();
      const accountId = stringValue(row.owner_account_id) ?? fallbackAccountId;
      return {
        id,
        mailbox_id: accountId,
        href: stringValue(row.href ?? row.url) ?? `core://calendar/${encodeURIComponent(id)}`,
        display_name: stringValue(row.display_name ?? row.name) ?? id,
        color: stringValue(row.color),
        timezone: stringValue(row.timezone ?? row.time_zone) ?? DEFAULT_CALENDAR_TIMEZONE,
        ctag: stringValue(row.ctag ?? row.etag),
      };
    });
  }

  private coreEvents(
    raw: unknown,
    input: CalendarRange & { mailbox_id: string; calendar_id: string; timezone?: string | null },
  ): CalendarEventView[] {
    return strictArray(raw).map((value) =>
      this.coreEventView(value, input.mailbox_id, input.calendar_id),
    );
  }

  private coreEventView(
    raw: unknown,
    mailboxId: string,
    calendarId: string,
    fallback?: CalendarEventInput,
  ): CalendarEventView {
    const row = record(isRecord(raw) && isRecord(raw.data) ? raw.data : raw);
    const source = record(row.jscalendar);
    const dates = record(row.dates);
    const timing = record(row.timing);
    const allDay = !!row.dates;
    const timezone =
      stringValue(timing.time_zone) ?? fallback?.timezone ?? DEFAULT_CALENDAR_TIMEZONE;
    const start = allDay
      ? (stringValue(dates.start) ?? fallback?.start ?? '')
      : stringValue(timing.start_local)
        ? coreLocalInstant(String(timing.start_local), timezone)
        : (fallback?.start ?? '');
    const end = allDay
      ? (stringValue(dates.end_exclusive) ?? fallback?.end ?? '')
      : stringValue(timing.duration) && start
        ? new Date(Date.parse(start) + coreDurationMs(String(timing.duration))).toISOString()
        : (fallback?.end ?? '');
    const summary = stringValue(source.title) ?? fallback?.summary ?? '';
    const baseId = stringValue(row.id ?? row.event_id);
    const id =
      baseId && stringValue(row.recurrence_key)
        ? `${baseId}#${String(row.recurrence_key)}`
        : baseId;
    if (!id || (!row.dates && !row.timing)) throw new CalendarCoreSetupError();
    const uid = stringValue(row.uid ?? source.uid ?? row.event_id) ?? fallback?.uid ?? id;
    return {
      id,
      uid,
      href: stringValue(row.href ?? row.url) ?? undefined,
      etag: stringValue(row.event_etag ?? row.etag),
      mailbox_id: stringValue(row.account_id ?? row.accountId) ?? mailboxId,
      calendar_id: stringValue(row.calendar_id ?? row.calendarId) ?? calendarId,
      summary,
      description: stringValue(source.description),
      location: stringValue(
        record(source.locations).location1 && record(record(source.locations).location1).name,
      ),
      start,
      end,
      display_start:
        stringValue(row.display_start ?? row.displayStart) ??
        displayCalendarValue(start, timezone, allDay),
      display_end:
        stringValue(row.display_end ?? row.displayEnd) ??
        displayCalendarValue(end, timezone, allDay),
      timezone,
      all_day: allDay,
      recurrence_rule: null,
      attendees: [],
      organizer: null,
      status: stringValue(source.status),
      url: null,
    };
  }

  private coreBusy(raw: unknown, start: Date, end: Date): CalendarBusyInterval[] {
    const data = record(isRecord(raw) && isRecord(raw.data) ? raw.data : raw);
    const values = strictArray(data.calendars).flatMap((calendar) => {
      const item = record(calendar);
      return Array.isArray(item.timed_intervals) ? item.timed_intervals : [];
    });
    return mergeBusy(
      values.flatMap((value) => {
        const row = record(value);
        const begin = stringValue(row.start_at);
        const finish = stringValue(row.end_at);
        return begin && finish ? [{ start: begin, end: finish, type: stringValue(row.type) }] : [];
      }),
      start,
      end,
    );
  }

  private coreSlots(
    raw: unknown,
    timezone: string,
  ): {
    slots: Array<{ start: string; end: string; display_start: string; display_end: string }>;
  } {
    return {
      slots: strictArray(
        record(isRecord(raw) && isRecord(raw.data) ? raw.data : raw).slots,
      ).flatMap((value) => {
        const row = record(value);
        const start = stringValue(row.start_at);
        const end = stringValue(row.end_at);
        return start && end
          ? [
              {
                start,
                end,
                display_start:
                  stringValue(row.display_start ?? row.displayStart) ??
                  displayCalendarValue(start, timezone),
                display_end:
                  stringValue(row.display_end ?? row.displayEnd) ??
                  displayCalendarValue(end, timezone),
              },
            ]
          : [];
      }),
    };
  }

  private localEvent(
    input: CalendarEventInput,
    href: string,
    etag: string | null,
    mailboxId: string,
    calendarId: string,
  ): CalendarEventView {
    const allDay = input.all_day === true;
    const start = allDay ? input.start : new Date(input.start).toISOString();
    const end = allDay ? input.end : new Date(input.end).toISOString();
    return {
      id: href,
      uid: input.uid!,
      href,
      etag,
      mailbox_id: mailboxId,
      calendar_id: calendarId,
      summary: input.summary,
      description: input.description ?? null,
      location: input.location ?? null,
      start,
      end,
      display_start: displayDate(start, input.timezone ?? DEFAULT_CALENDAR_TIMEZONE, allDay),
      display_end: displayDate(end, input.timezone ?? DEFAULT_CALENDAR_TIMEZONE, allDay),
      timezone: input.timezone ?? DEFAULT_CALENDAR_TIMEZONE,
      all_day: allDay,
      recurrence_rule: input.recurrence_rule ?? null,
      attendees: (input.attendees ?? []).map((address) => ({
        address,
        name: null,
        role: null,
        status: null,
      })),
      organizer: input.organizer ?? null,
      status: input.status ?? null,
      url: input.url ?? null,
    };
  }
}

function mergeBusy(
  intervals: CalendarBusyInterval[],
  rangeStart: Date,
  rangeEnd: Date,
): CalendarBusyInterval[] {
  const sorted = intervals
    .map((interval) => ({
      start: new Date(interval.start),
      end: new Date(interval.end),
      type: interval.type ?? 'BUSY',
    }))
    .filter(
      (interval) =>
        !Number.isNaN(interval.start.getTime()) &&
        !Number.isNaN(interval.end.getTime()) &&
        interval.end > rangeStart &&
        interval.start < rangeEnd,
    )
    .map((interval) => ({
      start: new Date(Math.max(interval.start.getTime(), rangeStart.getTime())),
      end: new Date(Math.min(interval.end.getTime(), rangeEnd.getTime())),
      type: interval.type,
    }))
    .sort((left, right) => left.start.getTime() - right.start.getTime());
  const merged: CalendarBusyInterval[] = [];
  for (const interval of sorted) {
    const previous = merged.at(-1);
    if (!previous || new Date(previous.end).getTime() < interval.start.getTime()) {
      merged.push({
        start: interval.start.toISOString(),
        end: interval.end.toISOString(),
        type: interval.type,
      });
    } else if (new Date(previous.end).getTime() < interval.end.getTime()) {
      previous.end = interval.end.toISOString();
    }
  }
  return merged;
}

function eventHrefFor(calendarHref: string, eventId: string): string {
  const raw = eventId.split('#')[0];
  try {
    const event = new URL(raw, calendarHref);
    const calendar = new URL(calendarHref);
    if (event.origin !== calendar.origin || !event.pathname.startsWith(calendar.pathname)) {
      throw new Error('event is outside the selected calendar');
    }
    return event.toString();
  } catch {
    if (!/^[A-Za-z0-9._:@-]+$/.test(raw))
      throw new BadRequestException('Invalid calendar event id.');
    return `${calendarHref.replace(/\/$/, '')}/${encodeURIComponent(raw)}.ics`;
  }
}

function uidFromHref(href: string): string {
  const last = href.split('/').pop() ?? '';
  return decodeURIComponent(last.replace(/\.ics(?:#.*)?$/, '')) || randomUUID();
}

function displayDate(date: string | Date, timezone: string, allDay = false): string {
  if (allDay) return formatCalendarDate(date as string);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date as Date);
}

function displayCalendarValue(value: string, timezone: string, allDay = false): string {
  return allDay ? formatCalendarDate(value) : displayDate(new Date(value), timezone);
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function strictArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new CalendarCoreSetupError();
  return value;
}

function coreDurationMs(value: string): number {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value);
  if (!match) throw new CalendarCoreSetupError();
  return (
    ((Number(match[1] ?? 0) * 24 + Number(match[2] ?? 0)) * 3600 +
      Number(match[3] ?? 0) * 60 +
      Number(match[4] ?? 0)) *
    1000
  );
}

function coreLocalInstant(local: string, zone: string): string {
  const guess = Date.parse(`${local}Z`);
  if (Number.isNaN(guess)) throw new CalendarCoreSetupError();
  let candidate = guess;
  for (let attempt = 0; attempt < 3; attempt++) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(candidate));
    const part = (name: string) => parts.find((item) => item.type === name)?.value ?? '';
    const wall = Date.parse(
      `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}:${part('second')}Z`,
    );
    candidate += guess - wall;
    if (wall === guess) return new Date(candidate).toISOString();
  }
  throw new CalendarCoreSetupError();
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function coreIdempotencyKey(
  operation: string,
  workspaceId: string,
  requestId: string | undefined,
  eventId: string | undefined,
  payload: unknown,
): string {
  const normalizedRequestId = requestId?.trim();
  const stable = normalizedRequestId
    ? [operation, workspaceId, normalizedRequestId]
    : [operation, workspaceId, eventId ?? null, payload];
  return `calendar-${operation}-${createHash('sha256').update(JSON.stringify(stable)).digest('hex')}`;
}

function stableCoreUid(
  workspaceId: string,
  input: CalendarEventInput & { request_id?: string },
): string {
  const seed = JSON.stringify([workspaceId, input.request_id ?? null, input]);
  const hash = createHash('sha256').update(seed).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
