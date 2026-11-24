-- Batch B, the one migration of this batch. Two additive changes:
--   1. EO-WH-1  unique index sms_messages ("providerMessageId", direction)
--   2. EO-SW2-1 nullable column mail_vacation_settings."syncError"
-- The duplicate check for (1) runs first; if it stops the migration, nothing
-- from (2) is applied either (one transaction).
--
-- EO-WH-1: make the Twilio inbound idempotency real.
--
-- recordInboundSms was find-then-create under READ COMMITTED with only a plain
-- index on sms_messages."providerMessageId", so two racing deliveries of the
-- same MessageSid (Twilio is at-least-once) both passed the find and both
-- inserted. A unique index on ("providerMessageId", direction) lets the
-- database refuse the second insert; the service maps that to "duplicate".
-- Rows with a NULL provider id (drafts, unsent) are unaffected: NULLs are
-- distinct in a unique index.
--
-- Existing duplicates are REPORTED, never deleted. If any exist, this
-- migration stops with their count and a sample of the ids and changes
-- nothing; a person then decides which rows to keep, and reruns it after
-- `prisma migrate resolve --rolled-back 20261124000000_sms_unique_and_vacation_sync_error`.
-- Pre-deploy check (read only). sms_messages has FORCE ROW LEVEL SECURITY, so
-- run as the BYPASSRLS admin role (ADMIN_DATABASE_URL / email_ops_owner) or a
-- superuser; as email_ops_app or email_ops_ro it shows nothing, which is NOT
-- an all-clear:
--   SELECT "providerMessageId", direction, count(*) FROM sms_messages
--   WHERE "providerMessageId" IS NOT NULL
--   GROUP BY 1, 2 HAVING count(*) > 1;
--
-- Way back: DROP INDEX "sms_messages_providerMessageId_direction_key"; the
-- plain "sms_messages_providerMessageId_idx" index is kept, so the previous
-- backend runs unchanged against either state. The "syncError" column is
-- nullable and unread by the previous backend, so it can simply stay (or
-- ALTER TABLE "mail_vacation_settings" DROP COLUMN "syncError").
DO $$
DECLARE
  dup_groups integer;
  dup_sample text;
BEGIN
  SELECT count(*), string_agg(sample, ', ')
    INTO dup_groups, dup_sample
  FROM (
    SELECT "providerMessageId" || '/' || direction || ' x' || count(*) AS sample
    FROM sms_messages
    WHERE "providerMessageId" IS NOT NULL
    GROUP BY "providerMessageId", direction
    HAVING count(*) > 1
    ORDER BY count(*) DESC, "providerMessageId"
    LIMIT 20
  ) d;
  IF dup_groups > 0 THEN
    RAISE EXCEPTION
      'sms_messages has duplicate (providerMessageId, direction) rows; nothing was changed or deleted. First % group(s): %',
      dup_groups, dup_sample;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "sms_messages_providerMessageId_direction_key"
  ON "sms_messages" ("providerMessageId", "direction");

-- EO-SW2-1: why the last engine sync of the out-of-office reply failed. NULL
-- means the stored settings ARE what the mail engine runs. The row itself is
-- the desired state; this column says whether it took effect.
ALTER TABLE "mail_vacation_settings" ADD COLUMN IF NOT EXISTS "syncError" TEXT;
