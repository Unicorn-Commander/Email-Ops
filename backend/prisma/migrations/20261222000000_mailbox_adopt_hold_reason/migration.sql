-- EO-ADOPT-ENGINE-ACCOUNT-1 (L3): an adopted engine login whose delegation
-- grant failed stays REGISTERED (and inactive, so it is not polled). This
-- column records WHY, as a fixed code, so the owner can be told what to do.
--
-- Additive only: one nullable column, no default, no constraint, no index.
ALTER TABLE "mailbox_accounts" ADD COLUMN IF NOT EXISTS "adoptHoldReason" TEXT;
