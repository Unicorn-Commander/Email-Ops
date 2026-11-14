'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui';
import { Tooltip } from '@/components/Tooltip';
import {
  formatScheduleWhen,
  schedulePresets,
  scheduleTimeError,
  toDatetimeLocalValue,
  userTimeZone,
} from '@/lib/scheduleTime';

export function SchedulePicker({
  disabled,
  onPick,
  triggerLabel = 'Send later',
}: {
  disabled?: boolean;
  onPick: (at: Date) => void;
  triggerLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState('');
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const presets = useMemo(() => (open ? schedulePresets() : []), [open]);
  const minLocal = useMemo(
    () => toDatetimeLocalValue(new Date(Date.now() + 60 * 1000)),
    [open],
  );

  useEffect(() => {
    if (!open) return;
    const onDoc = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        ref.current?.querySelector<HTMLButtonElement>('button')?.focus();
      }
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  function choose(at: Date) {
    const message = scheduleTimeError(at);
    if (message) {
      setError(message);
      return;
    }
    setError(null);
    setOpen(false);
    onPick(at);
  }

  function pickCustom() {
    if (!custom) return;
    choose(new Date(custom));
  }

  return (
    <div ref={ref} className="relative">
      <Tooltip content="Queue this message to leave at a time you pick">
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled}
          onClick={() => {
            setError(null);
            setOpen((value) => !value);
          }}
        >
          {triggerLabel}
        </Button>
      </Tooltip>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={triggerLabel}
          className="absolute bottom-full right-0 z-30 mb-1 w-72 rounded-lg border border-subtle bg-surface-overlay p-1 shadow-xl"
        >
          <p className="px-2 py-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-tertiary">
            {triggerLabel}
          </p>
          <p className="px-2 pb-1 text-[11px] text-muted">Times shown in {userTimeZone()}</p>
          {presets.map((preset) => (
            <button
              key={preset.label}
              type="button"
              role="menuitem"
              onClick={() => choose(preset.at)}
              className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-secondary transition-colors hover:bg-surface-elevated hover:text-primary focus:bg-surface-elevated focus:text-primary focus:outline-none"
            >
              <span>{preset.label}</span>
              <span className="mono text-[11px] text-muted">{formatScheduleWhen(preset.at)}</span>
            </button>
          ))}
          <div className="mt-1 border-t border-subtle px-2 pb-1 pt-2">
            <label className="mb-1 block text-[11px] font-medium text-tertiary" htmlFor="schedule-picker-custom">
              Pick a time
            </label>
            <div className="flex items-center gap-1.5">
              <input
                id="schedule-picker-custom"
                type="datetime-local"
                value={custom}
                min={minLocal}
                onChange={(event) => {
                  setCustom(event.target.value);
                  setError(null);
                }}
                className="min-w-0 flex-1 rounded-token border border-border bg-surface-base px-2 py-1 text-[12px] text-primary focus:border-accent focus:outline-none"
              />
              <Button size="sm" disabled={!custom} onClick={pickCustom}>
                Set
              </Button>
            </div>
            {error && <p role="alert" className="mt-1 text-[11px] text-danger">{error}</p>}
          </div>
        </div>
      )}
    </div>
  );
}
