-- EO-REFRESH-RECONNECT-1: an external (gmail/microsoft) mailbox whose owner's
-- Keycloak session is gone was re-attempted on EVERY inbound sweep (once a
-- minute) with no backoff and no surfacing. The sweep now stamps the row
-- (needsReconnectAt + needsReconnectReason) exactly once. The stamped row is
-- skipped while the stamp is younger than 60 minutes, polled once more after
-- that, and the stamp is cleared by a good poll or when the owner signs in
-- again (storeKcRefreshToken).
--
-- Additive only: two nullable columns, no default, no constraint, no index,
-- no rewrite of other columns. Sovereign (stalwart) rows are never touched.
ALTER TABLE "mailbox_accounts" ADD COLUMN IF NOT EXISTS "needsReconnectAt" TIMESTAMP(3);
ALTER TABLE "mailbox_accounts" ADD COLUMN IF NOT EXISTS "needsReconnectReason" TEXT;
