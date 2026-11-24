-- Rollback for 20261124120000_inbound_processed_message (run by hand in a
-- maintenance window; Prisma does not apply down.sql).
--
-- inbound_processed_messages (with its R3 attempt and draft-retry columns) is
-- the inbound watcher's per-message claim
-- record: dropping it loses the no-duplicate history, so the previous backend
-- (which never reads it) may re-draft replies for messages newer than each
-- mailbox's cursor. snoozed_threads."surfacingAt" is read only by the new
-- worker; the previous backend ignores it.
BEGIN;

DROP TABLE IF EXISTS "inbound_processed_messages";
ALTER TABLE "snoozed_threads" DROP COLUMN IF EXISTS "surfacingAt";

COMMIT;
