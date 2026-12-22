'use client';

/**
 * Mail-rail presentational pieces used by app/mail/page.tsx, extracted from
 * the page verbatim under EO-SWALLOWED-EMPTY-FIX-1 (E4): Next.js forbids named
 * exports from a route file, and the E4 component test renders AccountButton
 * (the '!' counts badge) and CustomFoldersSection (the "Couldn't load
 * folders" line) directly. Behaviour is unchanged from the page.
 */

import { useState, type ReactNode } from 'react';
import { cn } from '@/components/ui';
import { Tooltip } from '@/components/Tooltip';
import {
  CloseIcon,
  FolderIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
} from '@/components/mail/icons';
import type { MailFolderView } from '@/lib/mailApi';

type FolderActionResult = { ok: boolean; error?: string };

export function CustomFoldersSection({
  folders,
  loadError,
  activeId,
  onSelect,
  onCreate,
  onRename,
  onDelete,
}: {
  folders: MailFolderView[];
  /** EO-SWALLOWED-EMPTY-FIX-1 (F2): the last folder-list read FAILED. */
  loadError?: boolean;
  activeId: string | null;
  onSelect: (id: string) => void;
  onCreate: (name: string) => Promise<FolderActionResult>;
  onRename: (id: string, name: string) => Promise<FolderActionResult>;
  onDelete: (id: string) => Promise<FolderActionResult>;
}) {
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inputCls =
    'w-full rounded-md border border-subtle bg-surface-base px-2 py-1 text-[13px] text-primary outline-none transition-colors focus:border-accent disabled:opacity-60';

  const closeCreate = () => {
    setCreating(false);
    setDraft('');
    setError(null);
  };
  const submitCreate = async () => {
    const name = draft.trim();
    if (!name || busy) return;
    setBusy(true);
    setError(null);
    const res = await onCreate(name);
    setBusy(false);
    if (res.ok) closeCreate();
    else setError(res.error ?? 'Could not create the folder.');
  };
  const closeRename = () => {
    setRenamingId(null);
    setRenameDraft('');
  };
  const submitRename = async (id: string) => {
    const name = renameDraft.trim();
    if (!name || busy) return;
    setBusy(true);
    setError(null);
    const res = await onRename(id, name);
    setBusy(false);
    if (res.ok) closeRename();
    else setError(res.error ?? 'Could not rename the folder.');
  };
  const submitDelete = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await onDelete(id);
    setBusy(false);
    setConfirmDeleteId(null);
    if (!res.ok) setError(res.error ?? 'Could not delete the folder.');
  };

  return (
    <>
      <div className="mt-1 flex items-center justify-between px-3.5 pb-1 pt-2">
        <h3 className="text-[11px] font-semibold uppercase tracking-[0.09em] text-tertiary">
          Custom folders
        </h3>
        <Tooltip content={creating ? 'Cancel' : 'New folder — create a custom folder to file mail into'}>
          <button
            type="button"
            onClick={() => (creating ? closeCreate() : setCreating(true))}
            aria-label={creating ? 'Cancel new folder' : 'New folder'}
            className="grid h-[20px] w-[20px] place-items-center rounded-md text-tertiary transition-colors hover:bg-surface-overlay hover:text-secondary"
          >
            {creating ? <CloseIcon className="h-3.5 w-3.5" /> : <PlusIcon className="h-3.5 w-3.5" />}
          </button>
        </Tooltip>
      </div>

      {creating && (
        <div className="mx-2 mb-1">
          <input
            autoFocus
            value={draft}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submitCreate();
              if (e.key === 'Escape') closeCreate();
            }}
            placeholder="Folder name"
            aria-label="New folder name"
            className={inputCls}
          />
        </div>
      )}

      {folders.map((f) => {
        const active = f.id === activeId;
        if (renamingId === f.id) {
          return (
            <div key={f.id} className="mx-2 my-px">
              <input
                autoFocus
                value={renameDraft}
                disabled={busy}
                onChange={(e) => setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void submitRename(f.id);
                  if (e.key === 'Escape') closeRename();
                }}
                onBlur={closeRename}
                aria-label={`Rename ${f.name}`}
                className={inputCls}
              />
            </div>
          );
        }
        const confirming = confirmDeleteId === f.id;
        const unread = f.unread != null && f.unread > 0 ? f.unread : null;
        return (
          <div
            key={f.id}
            className={cn(
              'group mx-2 my-px flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 transition-colors',
              active
                ? 'bg-surface-elevated text-primary'
                : 'text-secondary hover:bg-surface-overlay',
            )}
          >
            <button
              type="button"
              onClick={() => onSelect(f.id)}
              aria-current={active}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
            >
              <FolderIcon
                className={cn('h-4 w-4 shrink-0', active ? 'text-accent' : 'text-tertiary')}
              />
              <span className="flex-1 truncate text-[13px]">{f.name}</span>
            </button>
            {confirming ? (
              <span className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => void submitDelete(f.id)}
                  disabled={busy}
                  className="rounded px-1 text-[11px] font-semibold text-danger hover:underline"
                >
                  Delete
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(null)}
                  className="rounded px-1 text-[11px] text-tertiary hover:text-secondary"
                >
                  Cancel
                </button>
              </span>
            ) : (
              <>
                {unread != null && (
                  <span className="shrink-0 rounded-full bg-accent/[0.14] px-1.5 py-px text-[11px] font-semibold text-accent mono group-hover:hidden group-focus-within:hidden">
                    {unread > 999 ? '999+' : unread}
                  </span>
                )}
                {/* focus-within parity so the actions are keyboard/SR reachable, not hover-only */}
                <span className="hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex">
                  <Tooltip content="Rename folder">
                    <button
                      type="button"
                      onClick={() => {
                        setRenamingId(f.id);
                        setRenameDraft(f.name);
                        setConfirmDeleteId(null);
                      }}
                      aria-label={`Rename ${f.name}`}
                      className="grid h-[22px] w-[22px] place-items-center rounded-md text-tertiary transition-colors hover:bg-surface-overlay hover:text-secondary"
                    >
                      <PencilIcon className="h-3.5 w-3.5" />
                    </button>
                  </Tooltip>
                  <Tooltip content="Delete folder — mail it already filed stays where it is">
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(f.id)}
                      aria-label={`Delete ${f.name}`}
                      className="grid h-[22px] w-[22px] place-items-center rounded-md text-tertiary transition-colors hover:bg-surface-overlay hover:text-danger"
                    >
                      <TrashIcon className="h-3.5 w-3.5" />
                    </button>
                  </Tooltip>
                </span>
              </>
            )}
          </div>
        );
      })}

      {!creating && folders.length === 0 && !loadError && (
        <p className="mx-3.5 my-1 text-[12px] leading-5 text-tertiary">
          No folders yet — create one to file mail.
        </p>
      )}
      {/* EO-SWALLOWED-EMPTY-FIX-1 (F2): a FAILED folder read says so; an empty
          rail is only "true" when the read completed. */}
      {loadError && (
        <p className="mx-3.5 my-1 text-[12px] leading-5 text-warning">
          Couldn&apos;t load folders - the mail engine is unreachable.
        </p>
      )}
      {error && <p className="mx-3.5 my-1 text-[11px] leading-4 text-danger">{error}</p>}
    </>
  );
}

export function AccountButton({
  active,
  onClick,
  tag,
  name,
  sub,
  count,
  countError,
  action,
}: {
  active: boolean;
  onClick: () => void;
  /** 'gradient' for All inboxes, else an hsl/color string. */
  tag: string;
  name: string;
  sub: string;
  count: number | null;
  /** EO-SWALLOWED-EMPTY-FIX-1 (F1): this mailbox's counts read FAILED. */
  countError?: boolean;
  action?: ReactNode;
}) {
  const unread = !countError && count != null && count > 0;
  return (
    <div className="mx-2 my-px flex items-start gap-1">
      <button
        type="button"
        onClick={onClick}
        aria-current={active}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-2.5 rounded-[9px] px-2.5 py-2 text-left transition-colors',
          active ? 'bg-accent/[0.13] text-primary' : 'text-secondary hover:bg-surface-overlay',
        )}
      >
        <span
          className={cn('h-2 w-2 shrink-0 rounded-[3px]', active && 'ring-2 ring-accent/40')}
          style={{
            background:
              tag === 'gradient'
                ? 'linear-gradient(135deg,rgb(var(--accent)),rgb(var(--accent-2)))'
                : tag,
          }}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium">{name}</span>
          <span className="block truncate text-[11px] text-tertiary mono">{sub}</span>
        </span>
        <span
          className={cn(
            'shrink-0 text-[11px] font-semibold mono',
            countError ? 'text-warning' : unread ? 'text-accent' : 'text-tertiary',
          )}
          title={countError ? 'Unread count could not load - the mail engine is unreachable' : undefined}
        >
          {countError ? '!' : count == null ? '-' : count > 999 ? '999+' : count}
        </span>
      </button>
      {action && <div className="shrink-0 pt-1">{action}</div>}
    </div>
  );
}
