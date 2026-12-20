-- EO-WRITEGATE-FIX-1 (EW-1): a TEAM space flipped back to PERSONAL is CLAIMED
-- (ownerKey re-stamped to the caller). Any MEMBER could do that to any TEAM
-- space, silently privatizing a shared view. The claim becomes creator-or-admin
-- only, which needs the creator recorded: "createdByKey" is stamped on every
-- create (both visibilities) and NEVER rewritten by updateSpace.
--
-- Additive only: one nullable column, no default, no rewrite of other columns,
-- no constraint, no index.
ALTER TABLE "spaces" ADD COLUMN IF NOT EXISTS "createdByKey" TEXT;

-- BACKFILL: for PERSONAL rows the owner IS the creator (spaces were created
-- personal-by-default and only the owner could edit them). Legacy TEAM rows
-- keep NULL: no creator can be proven for them, so their TEAM->PERSONAL claim
-- is admin-only from now on.
UPDATE "spaces" SET "createdByKey" = "ownerKey"
WHERE "createdByKey" IS NULL AND "ownerKey" IS NOT NULL;
