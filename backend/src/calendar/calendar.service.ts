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
import { CalendarCoreClient, CalendarCoreIncomingRequest } from './core.client';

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
  ): Promise<T> {
    await this.requireCore(workspaceId, ucUid);
    return this.core!.calendarFeed<T>(incoming, workspaceId);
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
      path: `/v1/devices/${encodeURIComponent(deviceId)}`,
      workspaceId,
      scope: 'calendar:devices',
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
      const raw = await this.coreRequest(incoming, {
        method: 'GET',
        path: '/v1/calendars',
        workspaceId,
        scope: 'calendar:read',
      });
      return this.coreCalendars(raw, mailboxId);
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
      const raw = await this.coreRequest(incoming, {
        method: 'GET',
        path: `/v1/events?calendar_id=${encodeURIComponent(input.calendar_id)}&start=${encodeURIComponent(input.start)}&end=${encodeURIComponent(input.end)}`,
        workspaceId,
        scope: 'calendar:read',
      });
      return this.coreEvents(raw, input);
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
        method: 'GET',
        path: `/v1/free-busy?calendar_id=${encodeURIComponent(input.calendar_id)}&start=${encodeURIComponent(input.start)}&end=${encodeURIComponent(input.end)}`,
        workspaceId,
        scope: 'calendar:read',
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
        method: 'GET',
        path: this.coreFreeTimePath(input),
        workspaceId,
        scope: 'calendar:read',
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
    const normalized = calendarEventPayload({ ...input, uid: input.uid ?? randomUUID() });
    if (backend === 'core') {
      const raw = await this.coreRequest(incoming, {
        method: 'POST',
        path: '/v1/events',
        workspaceId,
        scope: 'calendar:write',
        operationKey: coreIdempotencyKey('create', workspaceId, input.request_id, undefined, {
          ...normalized,
          uid: input.uid ?? null,
        }),
        body: {
          account_id: input.mailbox_id,
          calendar_id: input.calendar_id,
          ...coreEvent(normalized),
        },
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
        path: `/v1/events/${encodeURIComponent(input.event_id)}`,
        workspaceId,
        scope: 'calendar:write',
        operationKey: coreIdempotencyKey('update', workspaceId, input.request_id, input.event_id, {
          event: normalized,
          etag: input.etag ?? null,
        }),
        headers: input.etag ? { 'If-Match': input.etag } : undefined,
        body: {
          account_id: input.mailbox_id,
          calendar_id: input.calendar_id,
          ...coreEvent(normalized),
        },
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
        path: `/v1/events/${encodeURIComponent(input.event_id)}`,
        workspaceId,
        scope: 'calendar:write',
        operationKey: coreIdempotencyKey('cancel', workspaceId, input.request_id, input.event_id, {
          mailbox_id: input.mailbox_id,
          calendar_id: input.calendar_id,
          etag: input.etag ?? null,
        }),
        headers: input.etag ? { 'If-Match': input.etag } : undefined,
        body: { account_id: input.mailbox_id, calendar_id: input.calendar_id },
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

  private coreCalendars(raw: unknown, fallbackAccountId: string): CalendarView[] {
    const values = arrayFrom(raw, ['calendars', 'items', 'accounts']);
    return values.map((value) => {
      const row = record(value);
      const id = stringValue(row.id ?? row.calendar_id ?? row.account_id);
      if (!id) throw new CalendarCoreSetupError();
      const accountId = stringValue(row.account_id ?? row.accountId) ?? fallbackAccountId;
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
    return arrayFrom(raw, ['events', 'items', 'results']).map((value) =>
      this.coreEventView(value, input.mailbox_id, input.calendar_id),
    );
  }

  private coreEventView(
    raw: unknown,
    mailboxId: string,
    calendarId: string,
    fallback?: CalendarEventInput,
  ): CalendarEventView {
    const row = record(raw);
    const allDay = row.all_day === true || row.allDay === true;
    const source =
      row.event && typeof row.event === 'object' && !Array.isArray(row.event)
        ? (row.event as Record<string, unknown>)
        : row;
    const start =
      stringValue(source.start ?? source.start_at ?? source.startAt) ?? fallback?.start ?? '';
    const end = stringValue(source.end ?? source.end_at ?? source.endAt) ?? fallback?.end ?? '';
    const timezone =
      stringValue(source.timezone ?? source.time_zone) ??
      fallback?.timezone ??
      DEFAULT_CALENDAR_TIMEZONE;
    const summary = stringValue(source.summary ?? source.title) ?? fallback?.summary ?? '';
    const uid =
      stringValue(source.uid ?? source.event_id ?? source.id) ?? fallback?.uid ?? randomUUID();
    const id = stringValue(row.id ?? row.event_id ?? source.id ?? source.uid) ?? uid;
    return {
      id,
      uid,
      href: stringValue(row.href ?? row.url) ?? undefined,
      etag: stringValue(row.etag ?? row.e_tag),
      mailbox_id: stringValue(row.account_id ?? row.accountId) ?? mailboxId,
      calendar_id: stringValue(row.calendar_id ?? row.calendarId) ?? calendarId,
      summary,
      description: stringValue(source.description),
      location: stringValue(source.location),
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
      recurrence_rule: stringValue(source.recurrence_rule ?? source.recurrenceRule),
      attendees: attendeesOf(source.attendees),
      organizer: stringValue(source.organizer),
      status: stringValue(source.status),
      url: stringValue(source.url),
    };
  }

  private coreBusy(raw: unknown, start: Date, end: Date): CalendarBusyInterval[] {
    const values = arrayFrom(raw, ['busy', 'intervals', 'items']);
    return mergeBusy(
      values.flatMap((value) => {
        const row = record(value);
        const begin = stringValue(row.start ?? row.start_at ?? row.startAt);
        const finish = stringValue(row.end ?? row.end_at ?? row.endAt);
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
      slots: arrayFrom(raw, ['slots', 'items']).flatMap((value) => {
        const row = record(value);
        const start = stringValue(row.start ?? row.start_at ?? row.startAt);
        const end = stringValue(row.end ?? row.end_at ?? row.endAt);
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

  private coreFreeTimePath(input: CalendarFindFreeTimeInput): string {
    const values: Record<string, string | number | undefined> = {
      account_id: input.mailbox_id,
      calendar_id: input.calendar_id,
      start: input.start,
      end: input.end,
      duration_minutes: input.duration_minutes,
      timezone: input.timezone ?? undefined,
      workday_start: input.workday_start,
      workday_end: input.workday_end,
      limit: input.limit,
    };
    const query = Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
      .join('&');
    return `/v1/free-time?${query}`;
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

function arrayFrom(value: unknown, keys: string[]): unknown[] {
  if (Array.isArray(value)) return value;
  const row = record(value);
  for (const key of keys) if (Array.isArray(row[key])) return row[key] as unknown[];
  return [];
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function attendeesOf(value: unknown): CalendarEventView['attendees'] {
  return (Array.isArray(value) ? value : []).flatMap((item) => {
    if (typeof item === 'string') return [{ address: item, name: null, role: null, status: null }];
    const row = record(item);
    const address = stringValue(row.address ?? row.email);
    return address
      ? [
          {
            address,
            name: stringValue(row.name),
            role: stringValue(row.role),
            status: stringValue(row.status),
          },
        ]
      : [];
  });
}

function coreEvent(input: CalendarEventInput): Record<string, unknown> {
  return {
    uid: input.uid,
    summary: input.summary,
    description: input.description ?? null,
    location: input.location ?? null,
    start: input.start,
    end: input.end,
    all_day: input.all_day === true,
    timezone: input.timezone ?? DEFAULT_CALENDAR_TIMEZONE,
    recurrence_rule: input.recurrence_rule ?? null,
    attendees: input.attendees ?? [],
    organizer: input.organizer ?? null,
    status: input.status ?? null,
    url: input.url ?? null,
  };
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
