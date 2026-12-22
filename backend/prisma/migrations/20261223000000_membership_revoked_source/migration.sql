-- EO-MEMBER-ADD-1: the app records WHO removed a person.
--
-- memberships."revokedSource" says who set REVOKED: CONTROL_PLANE (Ops-Center's
-- own member removal route) or WORKSPACE (anything else: removal in the app,
-- operator tools, erasure of a person). A later control-plane member ADD may
-- open only a row marked CONTROL_PLANE, so it can never undo a removal that the
-- workspace's own admin made.
--
-- Additive only: one new enum, one nullable column, no default, NO BACKFILL.
-- Every row that is REVOKED today keeps NULL. NULL stays CLOSED on purpose: for
-- an old row nobody can say who removed the person, and the safe reading is
-- "the workspace did". The way out for such a person is the one that exists
-- today: an in-app invitation or an admin re-add, which opens any row.
--
-- THE INVARIANT LIVES IN THE DATABASE: a row that is not REVOKED carries no
-- mark. A BEFORE INSERT OR UPDATE trigger on memberships sets "revokedSource"
-- to NULL whenever the new status is not REVOKED, so the previous image (which
-- does not know the column) can reopen a CONTROL_PLANE row and the mark still
-- cannot survive on an ACTIVE row. The application also clears the mark
-- itself; the trigger only closes the gap a forgotten step could leave.
--
-- The way back is safe in both directions:
--   * the previous image on this schema works: it never names the column, so
--     its inserts and updates leave it alone, and the trigger clears the mark
--     whenever such a statement leaves the row not REVOKED. One case is
--     ACCEPTED: the old image removes again a row that is ALREADY REVOKED and
--     CONTROL_PLANE; the row stays REVOKED with CONTROL_PLANE, so a later
--     control-plane add could open it. The new code writes the mark on its
--     next removal;
--   * dropping by hand is safe, in this order (nothing else depends on them):
--       DROP TRIGGER "memberships_clear_revoked_source" ON "memberships";
--       DROP FUNCTION "memberships_clear_revoked_source"();
--       ALTER TABLE "memberships" DROP COLUMN "revokedSource";
--       DROP TYPE "MembershipRevokedSource";
--     The table membership_control_plane_audits and the row in _prisma_migrations
--     stay after the drop by hand, so a later migrate deploy does not apply this
--     migration again.
--
-- Also here: a small audit table, one row per control-plane member add or
-- removal (result code, actor, workspace, subject; never an address or token).
-- It is new and unreferenced by the previous image.

CREATE TYPE "MembershipRevokedSource" AS ENUM ('CONTROL_PLANE', 'WORKSPACE');

ALTER TABLE "memberships" ADD COLUMN "revokedSource" "MembershipRevokedSource";

-- Nothing but the one assignment: no lookup, no other column, no exception.
-- It runs with the privileges of the caller and needs no grant.
CREATE FUNCTION "memberships_clear_revoked_source"() RETURNS trigger AS $fn$
BEGIN
  IF NEW."status" IS DISTINCT FROM 'REVOKED' THEN
    NEW."revokedSource" := NULL;
  END IF;
  RETURN NEW;
END
$fn$ LANGUAGE plpgsql;

CREATE TRIGGER "memberships_clear_revoked_source"
  BEFORE INSERT OR UPDATE ON "memberships"
  FOR EACH ROW EXECUTE FUNCTION "memberships_clear_revoked_source"();

CREATE TABLE "membership_control_plane_audits" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "result" TEXT NOT NULL,
  "actor" TEXT NOT NULL DEFAULT 'control plane',
  "subject" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "membership_control_plane_audits_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "membership_control_plane_audits_workspaceId_createdAt_idx"
  ON "membership_control_plane_audits"("workspaceId", "createdAt");

ALTER TABLE "membership_control_plane_audits"
  ADD CONSTRAINT "membership_control_plane_audits_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Grants are guarded so local/dev databases without the runtime roles migrate.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'email_ops_app') THEN
    GRANT USAGE ON TYPE "MembershipRevokedSource" TO email_ops_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "membership_control_plane_audits" TO email_ops_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'email_ops_ro') THEN
    GRANT SELECT ON "membership_control_plane_audits" TO email_ops_ro;
  END IF;
END
$$;

ALTER TABLE "membership_control_plane_audits" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "membership_control_plane_audits" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS workspace_isolation ON "membership_control_plane_audits";
CREATE POLICY workspace_isolation ON "membership_control_plane_audits"
  USING ("workspaceId" = current_workspace_id())
  WITH CHECK ("workspaceId" = current_workspace_id());
