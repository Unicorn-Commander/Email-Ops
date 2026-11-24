-- Per-message inbound processing record (Kit F92, periodic-jobs sweep).
--
-- The inbound watcher advanced its high-water cursor only AFTER the whole
-- batch, with no per-message dedupe: a crash mid-batch re-drafted replies and
-- re-applied rules on the next sweep (the delta poll re-delivers every message
-- newer than the old cursor). One row per (mailbox, message) with a UNIQUE
-- constraint makes the first writer win; every later sweep sees the row and
-- skips the message. The cursor still advances (per message) so the poll
-- window stays small; this table is the durable no-duplicate record.
--
-- A claim is not a completion: processedAt is stamped only after every side
-- effect of the message ran, and rulesAppliedAt after the rules engine ran (so a
-- retry after a failed reply draft does not apply the rules twice). A claim with
-- no processedAt whose claimedAt is older than the watcher's claim TTL belongs
-- to a crashed sweep and is taken over (EO167-F-5).
--
-- messageKey is the engine message id when the poll provides one, else the
-- RFC Message-ID, else a synthetic <receivedAt>@<threadId> key (a message
-- without either still dedupes within the mailbox).

CREATE TABLE IF NOT EXISTS "inbound_processed_messages" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "mailboxId" TEXT NOT NULL,
    "messageKey" TEXT NOT NULL,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rulesAppliedAt" TIMESTAMP(3),
    "processedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "failedAt" TIMESTAMP(3),
    "draftStatus" TEXT,
    "draftAttempts" INTEGER NOT NULL DEFAULT 0,
    "draftRetryAt" TIMESTAMP(3),
    "draftMessage" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "inbound_processed_messages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "inbound_processed_messages_mailboxId_messageKey_key"
    ON "inbound_processed_messages" ("mailboxId", "messageKey");

CREATE INDEX IF NOT EXISTS "inbound_processed_messages_workspaceId_idx"
    ON "inbound_processed_messages" ("workspaceId");

-- EO168-R3-P2-1: bounded retries. "attempts" counts the claims taken for a
-- message; past the watcher's cap it is finished as failed ("failedAt") and
-- the cursor moves on. A failing agent reply draft no longer holds the
-- message at all: the message finishes (triage and rules ran), the draft is
-- parked as "draftStatus" = 'pending' with "draftMessage" (the inbound ref it
-- answers) and retried after "draftRetryAt" with backoff, up to the cap.
CREATE INDEX IF NOT EXISTS "inbound_processed_messages_mailboxId_draftStatus_draftRetryAt_idx"
    ON "inbound_processed_messages" ("mailboxId", "draftStatus", "draftRetryAt");

-- EO168-R2-P2-1: a tenant table like every other scoped mail table. The
-- watcher reads and writes it only through withWorkspace, so the runtime
-- role needs DML and the policy fences each row to its workspace. Grants are
-- guarded so local/dev databases without the runtime roles still migrate.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'email_ops_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "inbound_processed_messages" TO email_ops_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'email_ops_ro') THEN
    GRANT SELECT ON "inbound_processed_messages" TO email_ops_ro;
  END IF;
END
$$;

ALTER TABLE "inbound_processed_messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "inbound_processed_messages" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS workspace_isolation ON "inbound_processed_messages";
CREATE POLICY workspace_isolation ON "inbound_processed_messages"
  USING ("workspaceId" = current_workspace_id())
  WITH CHECK ("workspaceId" = current_workspace_id());

-- EO168-R2-P2-2: the snooze wake claim timestamp. The worker stamps it on the
-- ACTIVE to SURFACED claim and clears it once the thread move is confirmed.
-- A SURFACED row whose surfacingAt is older than the claim TTL lost its move
-- (crash between claim and move) and is re-claimed. Nullable: existing
-- SURFACED rows (NULL) count as confirmed; the previous backend ignores it.
ALTER TABLE "snoozed_threads" ADD COLUMN IF NOT EXISTS "surfacingAt" TIMESTAMP(3);
