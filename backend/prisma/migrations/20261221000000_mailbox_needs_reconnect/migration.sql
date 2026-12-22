-- EO-REFRESH-RECONNECT-1: an external (gmail/microsoft) mailbox whose owner's
-- Keycloak session is gone was re-attempted on EVERY inbound sweep (once a
-- minute) with no backoff and no surfacing. The sweep now stamps the row
-- (needsReconnectAt + needsReconnectReason) exactly once and skips it until
-- the owner signs in again, at which point storeKcRefreshToken clears both.
--
-- Additive only: two nullable columns, no default, no constraint, no index,
-- no rewrite of other columns. Sovereign (stalwart) rows are never touched.
ALTER TABLE "mailbox_accounts" ADD COLUMN IF NOT EXISTS "needsReconnectAt" TIMESTAMP(3);
ALTER TABLE "mailbox_accounts" ADD COLUMN IF NOT EXISTS "needsReconnectReason" TEXT;
