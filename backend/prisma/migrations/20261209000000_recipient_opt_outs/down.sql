-- Reverts 20261209000000_recipient_opt_outs (run by hand in a maintenance
-- window; Prisma does not apply down.sql). A manual down leaves the
-- _prisma_migrations row behind: delete it before `prisma migrate deploy`
-- re-applies this migration.
--
-- No caller writes recipient_opt_outs before S3, so the table holds no
-- consent state to lose in a dogfood or CI scratch database. On a live
-- deployment the opt-out rows are consent state: copy them out first.
-- Dropping the three category columns loses every per-send category label:
-- after it, no stored send can be told product from service.

ALTER TABLE "unsubscribe_tokens" DROP COLUMN IF EXISTS "category";
ALTER TABLE "agent_send_kits" DROP COLUMN IF EXISTS "category";
ALTER TABLE "email_messages" DROP COLUMN IF EXISTS "categorySource";
ALTER TABLE "email_messages" DROP COLUMN IF EXISTS "category";

DROP POLICY IF EXISTS workspace_isolation ON "recipient_opt_outs";
DROP TABLE IF EXISTS "recipient_opt_outs";
DROP TYPE IF EXISTS "EmailMessageCategory";
DROP TYPE IF EXISTS "OptOutCategory";
