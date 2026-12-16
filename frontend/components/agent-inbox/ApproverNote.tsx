import type { ReactElement } from 'react';

/**
 * EO-APPROVAL-NOTE-1: "Note for the approver (not sent)" — the note an agent
 * attached to a staged draft with compose_email (`approval_note`).
 *
 * The note is agent-authored text the HUMAN approver should read before
 * deciding. It is rendered as a plain-text node (React escapes text nodes), so
 * an HTML payload in the note displays literally and is never parsed as markup.
 * It is metadata on the agent-inbox item only: it is never part of the message
 * and is never sent to the recipient.
 */
export function ApproverNoteBlock({ note }: { note: string }): ReactElement {
  return (
    <section
      aria-label="Note for the approver (not sent)"
      className="space-y-1 rounded-token border border-accent/30 bg-accent/10 p-3"
    >
      <p className="text-[11px] font-semibold uppercase tracking-wide text-tertiary">
        Note for the approver (not sent)
      </p>
      <p className="whitespace-pre-wrap break-words text-sm leading-6 text-secondary">{note}</p>
    </section>
  );
}
