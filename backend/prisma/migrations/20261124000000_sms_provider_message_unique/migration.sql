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
-- `prisma migrate resolve --rolled-back 20261124000000_sms_provider_message_unique`.
-- Pre-deploy check (read only):
--   SELECT "providerMessageId", direction, count(*) FROM sms_messages
--   WHERE "providerMessageId" IS NOT NULL
--   GROUP BY 1, 2 HAVING count(*) > 1;
--
-- Way back: DROP INDEX "sms_messages_providerMessageId_direction_key"; the
-- plain "sms_messages_providerMessageId_idx" index is kept, so the previous
-- backend runs unchanged against either state.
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
