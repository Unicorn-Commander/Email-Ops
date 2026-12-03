'use client';

/**
 * EO-SILENT-F1b: the live mail-engine read FAILED but saved (mirror) messages
 * still merged into the page, so the list status stays 'ok'. One plain line
 * above the inbox list so a stale page never reads as an up-to-date inbox.
 * No action button: the list refreshes on the next poll / folder change.
 */
export function LiveUnavailableNotice() {
  return (
    <p
      role="status"
      className="border-b border-subtle bg-surface-overlay px-4 py-2 text-[12px] leading-5 text-secondary"
    >
      The mail server could not be reached. Showing messages saved earlier; new mail may be missing.
    </p>
  );
}
