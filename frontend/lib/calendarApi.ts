import { API_BASE, apiDelete, apiGet, apiPatch, apiPost, getToken } from '@/lib/api';

export type CalendarBackend = 'legacy' | 'core';
export function calendarBackend(workspaceId: string): Promise<{ calendar_backend: CalendarBackend }> {
  return apiGet(`/workspaces/${encodeURIComponent(workspaceId)}/settings`);
}

export class CalendarCoreError extends Error {
  constructor(public readonly status: number, public readonly code: string, public readonly retryAfter: string | null) {
    super(code);
  }
}

export async function coreRequest<T>(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const bearer = getToken();
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    credentials: 'include',
    cache: 'no-store',
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const code = typeof data?.error === 'string' ? data.error : typeof data?.error?.code === 'string' ? data.error.code : typeof data?.code === 'string' ? data.code : 'calendar_unavailable';
    throw new CalendarCoreError(response.status, code, response.headers.get('Retry-After'));
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function coreListCalendars(workspaceId: string): Promise<{ items: CalendarView[]; count: number }> {
  return coreRequest(`${base(workspaceId)}/calendars`);
}

export function coreListEvents(workspaceId: string, calendarId: string, start: string, end: string): Promise<{ items: CalendarEvent[]; count: number }> {
  return coreRequest(`${base(workspaceId)}/events?${query({ calendar_id: calendarId, start, end })}`);
}

export function coreWriteEvent(workspaceId: string, operation: 'create' | 'update' | 'delete', eventId: string | null, body: CalendarEventInput & { request_id: string; etag?: string | null }): Promise<CalendarEvent | { deleted: boolean }> {
  const path = `${base(workspaceId)}/events${eventId ? `/${encodeURIComponent(eventId)}` : ''}`;
  const headers = { 'Idempotency-Key': body.request_id };
  if (operation === 'delete') return coreRequest(`${path}?${query({ mailbox_id: body.mailbox_id, calendar_id: body.calendar_id, etag: body.etag, request_id: body.request_id })}`, 'DELETE', undefined, headers);
  return coreRequest(path, operation === 'create' ? 'POST' : 'PATCH', body, headers);
}

export interface CalendarView {
  id: string;
  mailbox_id: string;
  href: string;
  display_name: string;
  color: string | null;
  timezone: string;
  ctag: string | null;
  etag?: string | null;
}

export interface CalendarAttendee {
  address: string;
  name: string | null;
  role: string | null;
  status: string | null;
}

export interface CalendarEvent {
  id: string;
  uid: string;
  href?: string;
  etag?: string | null;
  mailbox_id: string;
  calendar_id: string;
  summary: string;
  description: string | null;
  location: string | null;
  start: string;
  end: string;
  display_start: string;
  display_end: string;
  timezone: string;
  all_day: boolean;
  recurrence_rule: string | null;
  attendees: CalendarAttendee[];
  organizer: string | null;
  status: string | null;
  url: string | null;
}

export interface CalendarEventInput {
  mailbox_id: string;
  calendar_id: string;
  uid?: string;
  summary: string;
  description?: string | null;
  location?: string | null;
  start: string;
  end: string;
  all_day?: boolean;
  timezone?: string | null;
  recurrence_rule?: string | null;
  attendees?: string[];
  organizer?: string | null;
  status?: string | null;
  url?: string | null;
}

export interface CalendarDevice {
  id: string;
  mailbox_id: string;
  label: string;
  davis_app_id: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  status: 'active' | 'expired' | 'revoked';
}

export interface CalendarDeviceSecret extends CalendarDevice {
  server_url: string;
  username: string;
  secret: string;
}

const base = (workspaceId: string) => `/workspaces/${encodeURIComponent(workspaceId)}/calendar`;

function query(values: Record<string, string | number | undefined | null>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  return params.toString();
}

export async function listCalendars(
  workspaceId: string,
  mailboxId: string,
): Promise<{ items: CalendarView[]; count: number }> {
  return apiGet(`${base(workspaceId)}/calendars?${query({ mailbox_id: mailboxId })}`);
}

export async function listEvents(
  workspaceId: string,
  args: { mailboxId: string; calendarId: string; start: string; end: string; timezone?: string },
): Promise<{ items: CalendarEvent[]; count: number }> {
  return apiGet(
    `${base(workspaceId)}/events?${query({
      mailbox_id: args.mailboxId,
      calendar_id: args.calendarId,
      start: args.start,
      end: args.end,
      timezone: args.timezone,
    })}`,
  );
}

export async function createEvent(
  workspaceId: string,
  body: CalendarEventInput,
): Promise<CalendarEvent> {
  return apiPost(`${base(workspaceId)}/events`, body);
}

export async function updateEvent(
  workspaceId: string,
  eventId: string,
  body: CalendarEventInput & { etag?: string | null },
): Promise<CalendarEvent> {
  return apiPatch(`${base(workspaceId)}/events/${encodeURIComponent(eventId)}`, body);
}

export async function deleteEvent(
  workspaceId: string,
  event: { eventId: string; mailboxId: string; calendarId: string; etag?: string | null },
): Promise<{ deleted: boolean }> {
  return apiDelete(
    `${base(workspaceId)}/events/${encodeURIComponent(event.eventId)}?${query({
      mailbox_id: event.mailboxId,
      calendar_id: event.calendarId,
      etag: event.etag,
    })}`,
  );
}

export async function listCalendarDevices(
  workspaceId: string,
  mailboxId?: string,
): Promise<{ items: CalendarDevice[]; count: number }> {
  if (mailboxId === undefined) {
    const rows = await allPages<CoreDevice>(`${base(workspaceId)}/devices`);
    const items = rows.map(coreDevice);
    return { items, count: items.length };
  }
  const result = await apiGet<{ items?: CalendarDevice[]; devices?: CalendarDevice[]; count?: number }>(`${base(workspaceId)}/devices?${query({ mailboxId })}`);
  const items = result.items ?? result.devices ?? [];
  return { items, count: result.count ?? items.length };
}

type CoreDevice = { id: string; app_id: string; label: string; created_at?: string; expires_at: string; revoked_at: string | null; login?: string; secret?: string; dav_url?: string };
function coreDevice(row: CoreDevice): CalendarDevice {
  return { id: row.id, mailbox_id: '', label: row.label, davis_app_id: row.app_id, created_at: row.created_at ?? '', expires_at: row.expires_at, revoked_at: row.revoked_at, status: row.revoked_at ? 'revoked' : Date.parse(row.expires_at) <= Date.now() ? 'expired' : 'active' };
}

export async function createCalendarDevice(
  workspaceId: string,
  body: { mailboxId?: string; label: string },
): Promise<CalendarDeviceSecret> {
  const idempotencyKey = `calendar-device-${randomId()}`;
  const created = await apiPost<CalendarDeviceSecret | CoreDevice>(`${base(workspaceId)}/devices`, body, undefined, { 'Idempotency-Key': idempotencyKey });
  if (body.mailboxId !== undefined) return created as CalendarDeviceSecret;
  const row = created as CoreDevice;
  return { ...coreDevice(row), server_url: row.dav_url ?? '', username: row.login ?? '', secret: row.secret ?? '' };
}

export async function revokeCalendarDevice(
  workspaceId: string,
  id: string,
): Promise<{ device?: CalendarDevice; confirmed: boolean }> {
  return apiDelete(`${base(workspaceId)}/devices/${encodeURIComponent(id)}`);
}

function randomId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}


export type CalendarAccount = { id: string; etag: string; default_calendar_id: string | null };
export type EnrollmentSession = { id: string; label: string; platform: 'apple' | 'android' | 'other'; status: string; expires_at: string; etag: string };
export type EnrollmentOneTime = EnrollmentSession & { url?: string; qr?: string; profile_url?: string };
export type FeedLink = { id: string; label: string; calendar_ids: string[]; mode: 'full' | 'busy'; status: string; expires_at: string | null; etag: string };
export type FeedOneTime = FeedLink & { url?: string };
type CorePage<T> = { data: T[]; next_cursor: string | null };

async function allPages<T>(path: string): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const page: CorePage<T> = await coreRequest(`${path}${cursor ? `?${query({ cursor })}` : ''}`);
    if (!Array.isArray(page?.data) || (page.next_cursor !== null && typeof page.next_cursor !== 'string')) throw new CalendarCoreError(503, 'calendar_unavailable', null);
    items.push(...page.data);
    cursor = page.next_cursor;
    if (cursor && seen.has(cursor)) throw new CalendarCoreError(503, 'calendar_unavailable', null);
    if (cursor) seen.add(cursor);
  } while (cursor);
  return items;
}

const mutation = () => ({ 'Idempotency-Key': crypto.randomUUID() });
export const coreAccount = (workspaceId: string) => coreRequest<CalendarAccount>(`${base(workspaceId)}/account`);
export const coreDefaultCalendar = (workspaceId: string, calendarId: string) => coreRequest<CalendarAccount>(`${base(workspaceId)}/account/default-calendar`, 'PUT', { calendar_id: calendarId }, mutation());
export const coreEnrollmentSessions = (workspaceId: string) => allPages<EnrollmentSession>(`${base(workspaceId)}/enrollment-sessions`);
export const coreCreateEnrollment = (workspaceId: string, label: string, platform: EnrollmentSession['platform']) => coreRequest<EnrollmentOneTime>(`${base(workspaceId)}/enrollment-sessions`, 'POST', { label, platform }, mutation());
export const coreApproveEnrollment = (workspaceId: string, session: EnrollmentSession) => coreRequest<EnrollmentOneTime>(`${base(workspaceId)}/enrollment-sessions/${encodeURIComponent(session.id)}/approve`, 'POST', undefined, { ...mutation(), 'If-Match': session.etag });
export const coreRevokeEnrollment = (workspaceId: string, session: EnrollmentSession) => coreRequest<void>(`${base(workspaceId)}/enrollment-sessions/${encodeURIComponent(session.id)}`, 'DELETE', undefined, { ...mutation(), 'If-Match': session.etag });
export const coreFeedLinks = (workspaceId: string) => allPages<FeedLink>(`${base(workspaceId)}/feed-links`);
export const coreIssueFeed = (workspaceId: string, input: Pick<FeedLink, 'label' | 'calendar_ids' | 'mode'>) => coreRequest<FeedOneTime>(`${base(workspaceId)}/feed-links`, 'POST', input, mutation());
export const coreRotateFeed = (workspaceId: string, feed: FeedLink) => coreRequest<FeedOneTime>(`${base(workspaceId)}/feed-links/${encodeURIComponent(feed.id)}/rotate`, 'POST', undefined, { ...mutation(), 'If-Match': feed.etag });
export const coreRevokeFeed = (workspaceId: string, feed: FeedLink) => coreRequest<void>(`${base(workspaceId)}/feed-links/${encodeURIComponent(feed.id)}`, 'DELETE', undefined, { ...mutation(), 'If-Match': feed.etag });
export const coreCreateCalendar = (workspaceId: string, input: { display_name: string; timezone: string }) => coreRequest<CalendarView>(`${base(workspaceId)}/calendars`, 'POST', input, mutation());
export const coreUpdateCalendar = (workspaceId: string, calendar: CalendarView, display_name: string) => coreRequest<CalendarView>(`${base(workspaceId)}/calendars/${encodeURIComponent(calendar.id)}`, 'PATCH', { display_name }, { ...mutation(), 'If-Match': calendar.etag ?? calendar.ctag ?? '' });
export const coreDeleteCalendar = (workspaceId: string, calendar: CalendarView) => coreRequest<void>(`${base(workspaceId)}/calendars/${encodeURIComponent(calendar.id)}`, 'DELETE', undefined, { ...mutation(), 'If-Match': calendar.etag ?? calendar.ctag ?? '' });
