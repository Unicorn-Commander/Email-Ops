-- EOREM-1: a removed member stays removed.
--
-- Removal used to DELETE the membership row, and the next entitled sign-in
-- created a fresh ACTIVE one. Removal now keeps the row as REVOKED and stamps
-- the moment in "revokedAt". Nothing issued BEFORE that moment may bring the
-- person back: sign-in never does, an invitation does only when it was created
-- after it, and an admin re-add only as a deliberate act after it.
--
-- Additive only: one nullable column, no rewrite, no constraint, no index.
-- memberships is a control table (no row level security), and the runtime
-- role's table grant covers the new column.
--
-- The column is TIMESTAMP(3) without a zone, like "createdAt", and holds UTC.
-- Every writer uses (clock_timestamp() AT TIME ZONE 'UTC') in the statement
-- that sets REVOKED: the DATABASE clock, in a form that does not depend on the
-- session TimeZone.
ALTER TABLE "memberships" ADD COLUMN IF NOT EXISTS "revokedAt" TIMESTAMP(3);

-- BACKFILL: rows revoked before this release get "now". A REVOKED row with a
-- NULL "revokedAt" is CLOSED to every way back, so skipping this would not
-- open anything; it would only leave those people unreachable by invitation
-- or admin re-add until they are removed again.
--
-- RE-RUN AFTER A ROLL BACK AND ROLL FORWARD. The previous backend does not
-- know the column: it writes REVOKED with a NULL here (PATCH status, the
-- bootstrap prune script) and can leave an older stamp on a row it brought
-- back and revoked again. After rolling forward again, stamp EVERY REVOKED
-- row with now (not only the NULL ones) and clear the stamp everywhere else:
--
--   UPDATE "memberships" SET "revokedAt" = (now() AT TIME ZONE 'UTC')
--   WHERE "status" = 'REVOKED';
--   UPDATE "memberships" SET "revokedAt" = NULL
--   WHERE "status" <> 'REVOKED' AND "revokedAt" IS NOT NULL;
--
-- (The same two statements are in the CHANGELOG release note.)
UPDATE "memberships"
SET "revokedAt" = (now() AT TIME ZONE 'UTC')
WHERE "status" = 'REVOKED' AND "revokedAt" IS NULL;
