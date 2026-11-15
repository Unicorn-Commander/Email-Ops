'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Badge, Button, Card, Dialog, Input, Select } from '@/components/ui';
import { CalendarDevicesPanel } from './CalendarDevicesPanel';
import {
  CalendarCoreError,
  coreListCalendars,
  coreListEvents,
  coreWriteEvent,
  coreAccount, coreDefaultCalendar, coreCreateCalendar, coreUpdateCalendar, coreDeleteCalendar,
  type CalendarAccount,
  type CalendarEvent,
  type CalendarEventInput,
  type CalendarView,
} from '@/lib/calendarApi';

type Draft = {
  id?: string;
  etag?: string | null;
  summary: string;
  start: string;
  end: string;
  all_day: boolean;
};

type ViewMode = 'month' | 'week' | 'day' | 'agenda';
type Notice = { kind: 'maintenance' | 'feed_busy' | 'unavailable'; retryAfter?: string | null };

function dateInput(value: string, allDay: boolean): string {
  if (allDay) return value.slice(0, 10);
  const date = new Date(value);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function newDraft(): Draft {
  const start = new Date();
  const end = new Date(start.getTime() + 3_600_000);
  return { summary: '', start: dateInput(start.toISOString(), false), end: dateInput(end.toISOString(), false), all_day: false };
}

function toDraft(event: CalendarEvent): Draft {
  return {
    id: event.id,
    etag: event.etag,
    summary: event.summary,
    start: dateInput(event.start, event.all_day),
    end: dateInput(event.end, event.all_day),
    all_day: event.all_day,
  };
}

function noticeFor(error: unknown): Notice {
  if (error instanceof CalendarCoreError) {
    if (error.status === 503 && error.code === 'maintenance') return { kind: 'maintenance', retryAfter: error.retryAfter };
    if (error.status === 503 && error.code === 'feed_busy') return { kind: 'feed_busy' };
  }
  return { kind: 'unavailable' };
}

function retryLabel(value: string | null | undefined): string {
  if (!value) return '';
  if (/^\d+$/.test(value)) return ` Try again in ${value} seconds.`;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : ` Try again after ${date.toLocaleString()}.`;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function CalendarCoreView({ workspaceId }: { workspaceId: string }) {
  const [calendars, setCalendars] = useState<CalendarView[]>([]);
  const [calendarId, setCalendarId] = useState('');
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [cursor, setCursor] = useState(() => new Date());
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [account, setAccount] = useState<CalendarAccount | null>(null);
  const [mode, setMode] = useState<ViewMode>('month');
  const [name, setName] = useState('');
  const [calendarBusy, setCalendarBusy] = useState(false);

  const selected = calendars.find((item) => item.id === calendarId) ?? null;
  const rangeStart = mode === 'day' ? new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate()) : mode === 'week' ? new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() - ((cursor.getDay() + 6) % 7)) : new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const rangeEnd = mode === 'day' ? new Date(rangeStart.getFullYear(), rangeStart.getMonth(), rangeStart.getDate() + 1) : mode === 'week' ? new Date(rangeStart.getFullYear(), rangeStart.getMonth(), rangeStart.getDate() + 7) : new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);

  const reloadCalendars = useCallback(async () => {
    setLoading(true);
    try {
      const [response, currentAccount] = await Promise.all([coreListCalendars(workspaceId), coreAccount(workspaceId)]);
      setAccount(currentAccount);
      setCalendars(response.items);
      setCalendarId((current) => response.items.some((item) => item.id === current) ? current : response.items[0]?.id ?? '');
      setNotice(null);
    } catch (error) {
      setNotice(noticeFor(error));
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => { void reloadCalendars(); }, [reloadCalendars]);

  const reloadEvents = useCallback(async () => {
    if (!calendarId) return;
    setLoading(true);
    try {
      const response = await coreListEvents(workspaceId, calendarId, rangeStart.toISOString(), rangeEnd.toISOString());
      setEvents(response.items);
      setNotice(null);
    } catch (error) {
      setNotice(noticeFor(error));
    } finally {
      setLoading(false);
    }
  }, [workspaceId, calendarId, cursor.getFullYear(), cursor.getMonth(), cursor.getDate(), mode]);

  useEffect(() => { void reloadEvents(); }, [reloadEvents]);

  const save = async (formEvent: FormEvent<HTMLFormElement>) => {
    formEvent.preventDefault();
    if (!draft || !selected || saving || notice?.kind === 'maintenance') return;
    const snapshot = { ...draft };
    const operation = snapshot.id ? 'update' : 'create';
    const input: CalendarEventInput & { request_id: string; etag?: string | null } = {
      mailbox_id: selected.mailbox_id,
      calendar_id: selected.id,
      summary: snapshot.summary.trim(),
      start: snapshot.all_day ? snapshot.start : new Date(snapshot.start).toISOString(),
      end: snapshot.all_day ? snapshot.end : new Date(snapshot.end).toISOString(),
      all_day: snapshot.all_day,
      timezone: selected.timezone,
      request_id: crypto.randomUUID(),
      etag: snapshot.etag,
    };
    setSaving(true);
    setWriteError(null);
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = await coreWriteEvent(workspaceId, operation, snapshot.id ?? null, input) as CalendarEvent;
          setEvents((current) => snapshot.id ? current.map((item) => item.id === snapshot.id ? result : item) : [...current, result]);
          setDraft(null);
          setNotice(null);
          return;
        } catch (error) {
          if (error instanceof CalendarCoreError && error.code === 'request_in_progress' && attempt < 2) {
            await pause(250 * (attempt + 1));
            continue;
          }
          if (error instanceof CalendarCoreError && error.code === 'request_in_progress') {
            setWriteError('The request is still in progress. Refresh before trying another change.');
          } else {
            setNotice(noticeFor(error));
            setWriteError(error instanceof CalendarCoreError && error.status === 412 ? 'This event changed elsewhere. Refresh before saving your edits.' : 'The event could not be saved. Your edits are still here.');
          }
          return;
        }
      }
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!draft?.id || !selected || saving || notice?.kind === 'maintenance') return;
    const snapshot = { ...draft };
    const input: CalendarEventInput & { request_id: string; etag?: string | null } = {
      mailbox_id: selected.mailbox_id, calendar_id: selected.id, summary: snapshot.summary,
      start: snapshot.start, end: snapshot.end, request_id: crypto.randomUUID(), etag: snapshot.etag,
    };
    setSaving(true);
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await coreWriteEvent(workspaceId, 'delete', snapshot.id!, input);
          setEvents((current) => current.filter((item) => item.id !== snapshot.id));
          setDraft(null);
          return;
        } catch (error) {
          if (error instanceof CalendarCoreError && error.code === 'request_in_progress' && attempt < 2) {
            await pause(250 * (attempt + 1));
            continue;
          }
          setNotice(noticeFor(error));
          setWriteError('The event could not be cancelled.');
          return;
        }
      }
    } finally { setSaving(false); }
  };

  const manage = async (work: () => Promise<void>) => {
    if (calendarBusy || notice?.kind === 'maintenance') return;
    setCalendarBusy(true); setWriteError(null);
    try { await work(); await reloadCalendars(); }
    catch (error) { setWriteError(error instanceof CalendarCoreError && error.status === 412 ? 'Calendar changed elsewhere. Refresh and try again.' : 'Calendar change could not be saved.'); }
    finally { setCalendarBusy(false); }
  };
  const readOnly = notice?.kind === 'maintenance';
  const month = mode === 'day' ? cursor.toLocaleDateString('en-US', { dateStyle: 'full' }) : mode === 'week' ? `Week of ${rangeStart.toLocaleDateString('en-US', { dateStyle: 'medium' })}` : cursor.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  return <div className="space-y-5 pb-8">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><Badge variant="accent" dot>Calendar</Badge><h1 className="mt-2 text-3xl font-semibold text-primary">Your calendar</h1><p className="text-sm text-tertiary">Your signed-in calendar account</p></div>
      <div className="flex gap-2"><Button variant="secondary" onClick={() => { void reloadCalendars(); void reloadEvents(); }}>Refresh</Button><Button onClick={() => setDraft(newDraft())} disabled={readOnly || !selected}>New event</Button></div>
    </header>
    {notice && <p role="alert" className="rounded-token border border-warning/30 bg-warning/10 p-3 text-sm text-warning">
      {notice.kind === 'maintenance' ? `Calendar maintenance is in progress. Your calendar is read-only.${retryLabel(notice.retryAfter)}` : notice.kind === 'feed_busy' ? 'Calendar feed is temporarily unavailable. Showing the last loaded events.' : 'Calendar unavailable. Showing the last loaded events, if any.'}
    </p>}
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-subtle p-4">
        <div className="flex items-center gap-2"><Button variant="secondary" size="sm" onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() - (mode === 'month' || mode === 'agenda' ? 1 : 0), cursor.getDate() - (mode === 'week' ? 7 : mode === 'day' ? 1 : 0)))}>Previous</Button><h2 className="font-semibold">{month}</h2><Button variant="secondary" size="sm" onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() + (mode === 'month' || mode === 'agenda' ? 1 : 0), cursor.getDate() + (mode === 'week' ? 7 : mode === 'day' ? 1 : 0)))}>Next</Button></div>
        <div role="group" aria-label="Calendar view" className="flex gap-1">{(['month', 'week', 'day', 'agenda'] as ViewMode[]).map((view) => <Button key={view} variant={mode === view ? 'primary' : 'secondary'} size="sm" aria-pressed={mode === view} onClick={() => setMode(view)}>{view[0].toUpperCase() + view.slice(1)}</Button>)}</div>
        {calendars.length > 1 && <Select aria-label="Calendar" value={calendarId} onChange={(event) => { setCalendarId(event.target.value); setEvents([]); }}>{calendars.map((item) => <option key={item.id} value={item.id}>{item.display_name}</option>)}</Select>}
      </div>
      <div className="p-4">
        {loading && events.length === 0 && <p role="status">Loading calendar…</p>}
        {!loading && !notice && calendars.length === 0 && <p role="status">No calendars are connected to this account.</p>}
        {!loading && !notice && selected && events.length === 0 && <p role="status">No events in this range.</p>}
        <div className={mode === 'agenda' ? 'divide-y divide-subtle' : 'grid grid-cols-1 gap-2 sm:grid-cols-7'}>{events.map((event) => <button key={`${event.id}-${event.start}`} type="button" onClick={() => setDraft(toDraft(event))} className="block w-full py-3 text-left"><span className="font-medium">{event.summary}</span><span className="ml-3 text-sm text-tertiary">{event.all_day ? `${event.start.slice(0, 10)} · All day` : new Date(event.start).toLocaleString()}</span></button>)}</div>
      </div>
    </Card>
    <Card className="space-y-3 p-4"><h2 className="font-semibold">Manage calendars</h2>
      <p className="text-sm">Default: {calendars.find((item) => item.id === account?.default_calendar_id)?.display_name ?? 'None'}</p>
      <div className="flex flex-wrap gap-2"><Input aria-label="Calendar name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Calendar name" /><Button disabled={readOnly || calendarBusy || !name.trim()} onClick={() => void manage(async () => { await coreCreateCalendar(workspaceId, { display_name: name.trim(), timezone: selected?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone }); setName(''); })}>Create calendar</Button></div>
      {selected && <div className="flex flex-wrap gap-2"><Button disabled={readOnly || calendarBusy || account?.default_calendar_id === selected.id} onClick={() => void manage(async () => { setAccount(await coreDefaultCalendar(workspaceId, selected.id)); })}>Make default</Button><Button disabled={readOnly || calendarBusy || !name.trim()} onClick={() => void manage(async () => { await coreUpdateCalendar(workspaceId, selected, name.trim()); setName(''); })}>Rename selected</Button><Button variant="danger" disabled={readOnly || calendarBusy} onClick={() => { if (window.confirm(`Delete ${selected.display_name}?`)) void manage(async () => { await coreDeleteCalendar(workspaceId, selected); setEvents([]); }); }}>Delete selected</Button></div>}
      {writeError && <p role="alert">{writeError}</p>}
    </Card>
    <CalendarDevicesPanel workspaceId={workspaceId} mailboxes={[]} mailboxId="" core readOnly={readOnly} calendars={calendars} />
    <Dialog open={draft !== null} onOpenChange={(open) => { if (!open && !saving) setDraft(null); }} title={draft?.id ? 'Edit event' : 'Create event'}>
      {draft && <form onSubmit={(event) => void save(event)} className="space-y-3">
        {writeError && <p role="alert">{writeError}</p>}
        <label className="block">Title<Input required value={draft.summary} disabled={saving || readOnly} onChange={(event) => setDraft({ ...draft, summary: event.target.value })} /></label>
        <label className="block">Starts<Input required type={draft.all_day ? 'date' : 'datetime-local'} value={draft.start} disabled={saving || readOnly} onChange={(event) => setDraft({ ...draft, start: event.target.value })} /></label>
        <label className="block">Ends<Input required type={draft.all_day ? 'date' : 'datetime-local'} value={draft.end} disabled={saving || readOnly} onChange={(event) => setDraft({ ...draft, end: event.target.value })} /></label>
        <label className="block"><input type="checkbox" checked={draft.all_day} disabled={saving || readOnly} onChange={(event) => setDraft({ ...draft, all_day: event.target.checked, start: event.target.checked ? draft.start.slice(0, 10) : `${draft.start.slice(0, 10)}T09:00`, end: event.target.checked ? draft.end.slice(0, 10) : `${draft.end.slice(0, 10)}T10:00` })} /> All-day event</label>
        <div className="flex gap-2"><Button type="submit" disabled={saving || readOnly}>{saving ? 'Saving…' : 'Save event'}</Button>{draft.id && <Button type="button" variant="danger" onClick={() => void remove()} disabled={saving || readOnly}>Cancel event</Button>}</div>
      </form>}
    </Dialog>
  </div>;
}
