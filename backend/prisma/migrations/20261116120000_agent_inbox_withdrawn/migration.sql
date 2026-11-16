-- WITHDRAWN: the application that staged an agent-inbox draft took it back
-- before a person decided. Additive enum values only; no column changes.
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
