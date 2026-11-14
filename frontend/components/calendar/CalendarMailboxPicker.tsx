"use client";

import { Select } from "@/components/ui";
import type { MailboxView } from "@/lib/mailboxApi";

export function CalendarMailboxPicker({
  mailboxes,
  value,
  onChange,
}: {
  mailboxes: MailboxView[];
  value: string;
  onChange: (mailboxId: string) => void;
}) {
  if (mailboxes.length < 2) return null;
  return (
    <Select
      aria-label="Mailbox"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className="max-w-[220px]"
    >
      <option value="">Mailbox</option>
      {mailboxes.map((mailbox) => (
        <option key={mailbox.id} value={mailbox.id}>
          {mailbox.email_address}
        </option>
      ))}
    </Select>
  );
}
