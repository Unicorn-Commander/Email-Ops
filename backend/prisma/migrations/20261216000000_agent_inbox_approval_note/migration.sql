-- EO-APPROVAL-NOTE-1: compose_email gains an optional approval_note that an
-- agent attaches to a draft for the human approver. It is stored on the
-- agent-inbox item (the approval surface), never on the message: the approve
-- send path builds its request from the message row alone, so the note cannot
-- reach the mail provider or the recipient.
--
-- Additive only: one nullable column, no default, no rewrite, no constraint,
-- no index. Every pre-existing row stays NULL. The approve/reject views and
-- serializers return approval_note as null for those rows.
ALTER TABLE "agent_inbox_items" ADD COLUMN IF NOT EXISTS "approvalNote" TEXT;
