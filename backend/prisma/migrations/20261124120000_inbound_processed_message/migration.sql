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
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "inbound_processed_messages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "inbound_processed_messages_mailboxId_messageKey_key"
    ON "inbound_processed_messages" ("mailboxId", "messageKey");

CREATE INDEX IF NOT EXISTS "inbound_processed_messages_workspaceId_idx"
    ON "inbound_processed_messages" ("workspaceId");
