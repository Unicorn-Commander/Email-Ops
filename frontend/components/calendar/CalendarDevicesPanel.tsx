"use client";

import { useEffect, useState } from "react";
import { Badge, Button, Card, Dialog, Input } from "@/components/ui";
import { ApiError } from "@/lib/api";
import {
  createCalendarDevice,
  coreEnrollmentSessions, coreCreateEnrollment, coreApproveEnrollment, coreRevokeEnrollment,
  coreFeedLinks, coreIssueFeed, coreRotateFeed, coreRevokeFeed,
  type EnrollmentSession, type EnrollmentOneTime, type FeedLink, type FeedOneTime, type CalendarView,
  listCalendarDevices,
  revokeCalendarDevice,
  type CalendarDevice,
  type CalendarDeviceSecret,
} from "@/lib/calendarApi";
import type { MailboxView } from "@/lib/mailboxApi";

interface CalendarDevicesPanelProps {
  workspaceId: string | null;
  mailboxes: MailboxView[];
  mailboxId: string;
  unavailable?: boolean;
  core?: boolean;
  readOnly?: boolean;
  calendars?: CalendarView[];
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "The calendar device-key operation failed.";
}

function expiryLabel(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "expiry unavailable"
    : `expires ${new Intl.DateTimeFormat("en-US", { dateStyle: "medium" }).format(date)}`;
}

function statusBadge(device: CalendarDevice) {
  if (device.status === "revoked")
    return <Badge variant="neutral">Revoked</Badge>;
  if (device.status === "expired")
    return <Badge variant="warning">Expired</Badge>;
  return <Badge variant="protected">Active</Badge>;
}

export function CalendarDevicesPanel({
  workspaceId,
  mailboxes,
  mailboxId,
  unavailable = false,
  core = false,
  readOnly = false,
  calendars = [],
}: CalendarDevicesPanelProps) {
  const [label, setLabel] = useState("");
  const [devices, setDevices] = useState<CalendarDevice[]>([]);
  const [oneTime, setOneTime] = useState<CalendarDeviceSecret | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!workspaceId || (!core && !mailboxId) || unavailable) {
      setDevices([]);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    void listCalendarDevices(workspaceId, core ? undefined : mailboxId)
      .then((result) => {
        if (alive) setDevices(result.items);
      })
      .catch((loadError: unknown) => {
        if (alive) setError(errorMessage(loadError));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [workspaceId, mailboxId, unavailable, core]);

  const addDevice = async () => {
    if (!workspaceId || (!core && !mailboxId) || !label.trim() || readOnly) return;
    setSaving(true);
    setError(null);
    try {
      const created = await createCalendarDevice(workspaceId, {
        ...(core ? {} : { mailboxId }),
        label: label.trim(),
      });
      const metadata: CalendarDevice = {
        id: created.id,
        mailbox_id: created.mailbox_id,
        label: created.label,
        davis_app_id: created.davis_app_id,
        created_at: created.created_at,
        expires_at: created.expires_at,
        revoked_at: created.revoked_at,
        status: created.status,
      };
      setDevices((current) => [metadata, ...current]);
      setLabel("");
      // The secret lives only in this in-memory dialog state. onOpenChange
      // clears it on Done, Escape, or an outside click.
      setOneTime(created);
    } catch (createError) {
      setError(errorMessage(createError));
    } finally {
      setSaving(false);
    }
  };

  const revoke = async (device: CalendarDevice) => {
    if (!workspaceId || device.status === "revoked" || readOnly) return;
    if (
      typeof window !== "undefined" &&
      !window.confirm(`Revoke the “${device.label}” calendar key?`)
    )
      return;
    setRevokingId(device.id);
    setError(null);
    try {
      const result = await revokeCalendarDevice(workspaceId, device.id);
      setDevices((current) => result.device ? current.map((item) => item.id === device.id ? result.device! : item) : current.filter((item) => item.id !== device.id));
    } catch (revokeError) {
      // Keep the row unchanged and visible when Davis did not confirm.
      setError(errorMessage(revokeError));
    } finally {
      setRevokingId(null);
    }
  };

  const closeOneTime = (open: boolean) => {
    if (!open) setOneTime(null);
  };

  return (
    <>
      {core && workspaceId && <CoreConnections workspaceId={workspaceId} calendars={calendars} readOnly={readOnly} />}
      <Card className="overflow-hidden">
        <div className="border-b border-subtle p-4 sm:p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="accent" dot>
                  Devices
                </Badge>
                <span className="text-xs text-muted">
                  Per-device CalDAV access
                </span>
              </div>
              <h2 className="mt-2 text-lg font-semibold text-primary">
                Calendar devices
              </h2>
              <p className="mt-1 max-w-2xl text-sm leading-6 text-tertiary">
                Create a separate revocable key for each phone or desktop
                calendar client. Davis shows each secret once.
              </p>
            </div>
          </div>
        </div>

        <div className="space-y-4 p-4 sm:p-5">
          {error && (
            <p
              role="alert"
              className="rounded-token border border-danger/30 bg-danger-subtle px-3 py-2 text-sm text-danger"
            >
              {error}
            </p>
          )}
          {unavailable ? (
            <p className="text-sm text-tertiary">
              Device keys are unavailable while the calendar is in fictional
              demo mode.
            </p>
          ) : !core && mailboxes.length === 0 ? (
            <p className="text-sm text-tertiary">
              Add an active Davis-backed mailbox before creating a device key.
            </p>
          ) : (
            <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] lg:items-end">
              {!core && <div>
                <p className="mb-1.5 block text-xs font-semibold text-tertiary">
                  Mailbox
                </p>
                <p className="truncate text-sm text-primary">
                  {mailboxes.find((mailbox) => mailbox.id === mailboxId)?.email_address ?? "Choose a mailbox above"}
                </p>
                <p className="mt-1 text-xs text-muted">Uses the mailbox selected above.</p>
              </div>}
              <div>
                <label
                  htmlFor="calendar-device-label"
                  className="mb-1.5 block text-xs font-semibold text-tertiary"
                >
                  Device label
                </label>
                <Input
                  id="calendar-device-label"
                  value={label}
                  maxLength={64}
                  onChange={(event) => setLabel(event.target.value)}
                  placeholder="iPhone · Aaron"
                  autoComplete="off"
                />
              </div>
              <Button
                onClick={() => void addDevice()}
                disabled={saving || readOnly || (!core && !mailboxId) || !label.trim()}
              >
                {saving ? "Creating…" : "Create key"}
              </Button>
            </div>
          )}

          {!unavailable &&
            (core || mailboxId) &&
            (loading ? (
              <p className="text-sm text-muted" role="status">
                Loading device keys…
              </p>
            ) : devices.length === 0 ? (
              <div className="rounded-token border border-dashed border-border p-5 text-center text-sm text-muted">
                {core ? 'No device keys for this calendar account.' : 'No device keys for this mailbox.'}
              </div>
            ) : (
              <div className="divide-y divide-subtle rounded-token border border-border">
                {devices.map((device) => {
                  const mailbox = mailboxes.find(
                    (item) => item.id === device.mailbox_id,
                  );
                  return (
                    <div
                      key={device.id}
                      className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="truncate text-sm font-semibold text-primary">
                            {device.label}
                          </p>
                          {statusBadge(device)}
                        </div>
                        <p className="mt-1 truncate text-xs text-tertiary">
                          {core ? "Calendar account" : mailbox?.email_address ?? "Mailbox"} ·{" "}
                          {expiryLabel(device.expires_at)}
                        </p>
                      </div>
                      {device.status !== "revoked" && (
                        <Button
                          variant="danger"
                          size="sm"
                          onClick={() => void revoke(device)}
                          disabled={readOnly || revokingId === device.id}
                        >
                          {revokingId === device.id ? "Revoking…" : "Revoke"}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
        </div>
      </Card>

      <Dialog
        open={oneTime !== null}
        onOpenChange={closeOneTime}
        title="Save this calendar key now"
        description="The secret is shown once and disappears when this dialog closes. It is not stored in the browser."
        className="max-w-xl"
        footer={
          <Button onClick={() => setOneTime(null)}>Done — I saved it</Button>
        }
      >
        {oneTime && <OneTimeKeyDetails device={oneTime} />}
      </Dialog>
    </>
  );
}

function OneTimeKeyDetails({ device }: { device: CalendarDeviceSecret }) {
  return (
    <div className="space-y-4">
      <div className="space-y-3 rounded-token border border-accent/30 bg-accent/5 p-4">
        <CredentialField label="Server" value={device.server_url} />
        <CredentialField label="Username" value={device.username} />
        <CredentialField label="Secret" value={device.secret} secret />
      </div>
      <div className="space-y-3 text-sm text-secondary">
        <div>
          <p className="font-semibold text-primary">iPhone or iPad</p>
          <p className="mt-1 leading-6">
            Settings → Apps → Calendar → Calendar Accounts → Add Account → Other
            → Add CalDAV Account. Enter the server, username, and secret, then
            confirm the calendar appears.
          </p>
        </div>
        <div>
          <p className="font-semibold text-primary">Android with DAVx5</p>
          <p className="mt-1 leading-6">
            Choose + → Login with URL and user name. Enter the server URL,
            username, and secret, enable the calendar collection, and confirm a
            harmless test event syncs.
          </p>
        </div>
      </div>
      <p className="text-xs leading-5 text-muted">
        If the secret is lost, revoke this key and create a replacement. Never
        paste it into chat, tickets, or screenshots.
      </p>
    </div>
  );
}

function CredentialField({
  label,
  value,
  secret = false,
}: {
  label: string;
  value: string;
  secret?: boolean;
}) {
  return (
    <div>
      <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-tertiary">
        {label}
      </p>
      <code
        aria-label={`${label} value`}
        className="block select-all break-all rounded-token border border-border bg-surface-base px-3 py-2 font-mono text-xs text-primary"
      >
        {secret ? value : value}
      </code>
    </div>
  );
}


function CoreConnections({ workspaceId, calendars, readOnly }: { workspaceId: string; calendars: CalendarView[]; readOnly: boolean }) {
  const [sessions, setSessions] = useState<EnrollmentSession[]>([]);
  const [feeds, setFeeds] = useState<FeedLink[]>([]);
  const [oneTime, setOneTime] = useState<{ kind: 'enrollment' | 'feed'; value: EnrollmentOneTime | FeedOneTime } | null>(null);
  const [label, setLabel] = useState('');
  const [platform, setPlatform] = useState<EnrollmentSession['platform']>('apple');
  const [feedLabel, setFeedLabel] = useState('');
  const [mode, setMode] = useState<FeedLink['mode']>('full');
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    try {
      const [nextSessions, nextFeeds] = await Promise.all([coreEnrollmentSessions(workspaceId), coreFeedLinks(workspaceId)]);
      setSessions(nextSessions);
      setFeeds(nextFeeds);
      setError(null);
    } catch (failure) { setError(errorMessage(failure)); }
  };
  useEffect(() => { void refresh(); }, [workspaceId]);
  useEffect(() => {
    if (!oneTime || oneTime.kind !== 'enrollment') return;
    const expiry = Date.parse((oneTime.value as EnrollmentOneTime).expires_at);
    const delay = expiry - Date.now();
    if (!Number.isFinite(delay) || delay <= 0) { setOneTime(null); return; }
    const timer = setInterval(() => { if (Date.now() >= expiry) setOneTime(null); }, 1000);
    return () => clearInterval(timer);
  }, [oneTime]);
  useEffect(() => () => setOneTime(null), [workspaceId]);

  const action = async (run: () => Promise<void>) => {
    if (busy || readOnly) return;
    setBusy(true); setError(null);
    try { await run(); await refresh(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  };
  const createSession = () => void action(async () => {
    const result = await coreCreateEnrollment(workspaceId, label.trim(), platform);
    setLabel('');
    if (result.url && result.status === 'active') setOneTime({ kind: 'enrollment', value: result });
  });
  const approve = (session: EnrollmentSession) => void action(async () => {
    const result = await coreApproveEnrollment(workspaceId, session);
    if (result.url) setOneTime({ kind: 'enrollment', value: result });
  });
  const issue = () => void action(async () => {
    const result = await coreIssueFeed(workspaceId, { label: feedLabel.trim(), calendar_ids: chosen, mode });
    setFeedLabel('');
    if (result.url) setOneTime({ kind: 'feed', value: result });
  });
  const rotate = (feed: FeedLink) => void action(async () => {
    const result = await coreRotateFeed(workspaceId, feed);
    if (result.url) setOneTime({ kind: 'feed', value: result });
  });
  return <div className="space-y-5">
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    <Card className="space-y-4 p-4">
      <h2 className="text-lg font-semibold">Enroll a device</h2>
      <p className="text-sm text-tertiary">Choose a platform. An approval request from an agent stays pending until you approve it.</p>
      <div className="flex flex-wrap gap-2"><Input aria-label="Enrollment label" value={label} onChange={(event) => setLabel(event.target.value)} placeholder="My phone" /><select aria-label="Platform" value={platform} onChange={(event) => setPlatform(event.target.value as EnrollmentSession['platform'])}><option value="apple">Apple</option><option value="android">Android</option><option value="other">Other</option></select><Button disabled={busy || readOnly || !label.trim()} onClick={createSession}>Create enrollment</Button></div>
      {sessions.length === 0 && <p className="text-sm">No enrollment sessions.</p>}
      {sessions.map((session) => <div key={session.id} className="flex flex-wrap items-center gap-2 border-t border-subtle py-2"><span>{session.label} · {session.platform} · {session.status} · {expiryLabel(session.expires_at)}</span>{session.status === 'pending' && <Button disabled={busy || readOnly} onClick={() => approve(session)}>Approve request</Button>}{session.status !== 'revoked' && <Button variant="danger" disabled={busy || readOnly} onClick={() => void action(async () => { await coreRevokeEnrollment(workspaceId, session); })}>Revoke</Button>}</div>)}
      <p className="text-xs text-tertiary">If setup fails or the link expires, create a new session. Manual setup is available from the one-time enrollment page.</p>
    </Card>
    <Card className="space-y-4 p-4">
      <h2 className="text-lg font-semibold">Calendar feeds</h2>
      <p className="text-sm text-tertiary">Subscriptions are read-only. Full includes event details; busy shares availability only.</p>
      <div className="flex flex-wrap gap-2"><Input aria-label="Feed label" value={feedLabel} onChange={(event) => setFeedLabel(event.target.value)} placeholder="Family calendar" /><select aria-label="Feed mode" value={mode} onChange={(event) => setMode(event.target.value as FeedLink['mode'])}><option value="full">Full details</option><option value="busy">Busy only</option></select></div>
      <fieldset><legend className="text-sm">Calendars to include</legend>{calendars.map((calendar) => <label key={calendar.id} className="mr-4 inline-flex items-center gap-1 text-sm"><input type="checkbox" checked={chosen.includes(calendar.id)} onChange={(event) => setChosen((current) => event.target.checked ? [...current, calendar.id] : current.filter((id) => id !== calendar.id))} />{calendar.display_name}</label>)}</fieldset>
      <Button disabled={busy || readOnly || !feedLabel.trim() || chosen.length === 0} onClick={issue}>Create feed</Button>
      {feeds.length === 0 && <p className="text-sm">No feed links.</p>}
      {feeds.map((feed) => <div key={feed.id} className="flex flex-wrap items-center gap-2 border-t border-subtle py-2"><span>{feed.label} · {feed.mode === 'full' ? 'Full details' : 'Busy only'} · {feed.status}</span><Button disabled={busy || readOnly} onClick={() => rotate(feed)}>Rotate URL</Button><Button variant="danger" disabled={busy || readOnly} onClick={() => void action(async () => { await coreRevokeFeed(workspaceId, feed); })}>Revoke</Button></div>)}
    </Card>
    <Dialog open={oneTime !== null} onOpenChange={(open) => { if (!open) setOneTime(null); }} title={oneTime?.kind === 'feed' ? 'Save this feed URL now' : 'Enroll your device now'}>
      {oneTime && <div className="space-y-3">
        <p className="text-sm">This link is shown once. It disappears when you close this dialog{oneTime.kind === 'enrollment' ? ' or when the session expires' : ''}.</p>
        {oneTime.kind === 'enrollment' && (oneTime.value as EnrollmentOneTime).qr?.startsWith('data:image/png;base64,') && <img alt="Enrollment QR code" src={(oneTime.value as EnrollmentOneTime).qr} className="h-48 w-48" />}
        <code aria-label="One-time URL" className="block break-all select-all text-xs">{oneTime.value.url}</code>
        {oneTime.kind === 'enrollment' && <p className="text-sm">Scan the QR code or open the link on your device. If scanning is unavailable, copy the URL into that device’s browser for manual setup.</p>}
        <Button onClick={() => setOneTime(null)}>Done</Button>
      </div>}
    </Dialog>
  </div>;
}
