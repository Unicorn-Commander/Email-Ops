-- EO-ADOPT-ENGINE-ACCOUNT-1 (L3): an adopted engine login whose delegation
-- grant failed stays REGISTERED (and inactive, so it is not polled). This
-- column records WHY, as a fixed code, so the owner can be told what to do.
--
-- Additive only: one nullable column, no default, no constraint, no index.
ALTER TABLE "mailbox_accounts" ADD COLUMN IF NOT EXISTS "adoptHoldReason" TEXT;
--
-- One run at a time: every adoption run (first and resume) claims the row
-- under the address lock with a fresh random run id and the DATABASE clock;
-- every later write of that run is guarded by the id. Cleared when the run
-- ends (held or PROVISIONED). Still additive: two nullable columns.
ALTER TABLE "mailbox_accounts" ADD COLUMN IF NOT EXISTS "adoptRunId" TEXT;
ALTER TABLE "mailbox_accounts" ADD COLUMN IF NOT EXISTS "adoptClaimedAt" TIMESTAMP(3);
--
-- The FACT that a confirmed setPassword happened: set by exactly one guarded
-- write, directly after that call; no claim, failure path or resume clears it.
-- A resume needs a fresh proof of the old credential exactly when this is NULL.
ALTER TABLE "mailbox_accounts" ADD COLUMN IF NOT EXISTS "adoptRotatedAt" TIMESTAMP(3);
