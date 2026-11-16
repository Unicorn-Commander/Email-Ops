-- WITHDRAWN: the application that staged an agent-inbox draft took it back
-- before a person decided. Additive only: three enum values and one nullable
-- column.
--
-- agent_inbox_items.stagedByCredential names the authenticated CREDENTIAL that
-- staged the draft (`pat:<token row id>` or `client:<client id>`, never a token
-- value), so a withdrawal is allowed to that credential alone, not to the user:
-- a second application's token or a reviewer's token of the same person cannot
-- withdraw it. Rows from before this column stay NULL and can only be rejected
-- by a reviewer.

--
-- Apply BEFORE the backend that writes these values. A backend built from the
-- previous schema fails to read any row carrying a value it does not know, so
-- the way back is not "drop the migration" (Postgres cannot remove an enum
-- value in place) but the row rewrite in
-- docs/ops/migration-20261116-agent-inbox-withdrawn.md (WITHDRAWN -> REJECTED
-- with a note), after which the previous backend reads every row again.
ALTER TYPE "AgentInboxState" ADD VALUE IF NOT EXISTS 'WITHDRAWN';
ALTER TYPE "EmailMessageStatus" ADD VALUE IF NOT EXISTS 'WITHDRAWN';
ALTER TYPE "AgentActionKind" ADD VALUE IF NOT EXISTS 'WITHDRAWN';
ALTER TABLE "agent_inbox_items" ADD COLUMN IF NOT EXISTS "stagedByCredential" TEXT;

