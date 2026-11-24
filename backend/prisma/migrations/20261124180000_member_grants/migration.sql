-- EO-VIS-1: mailbox visibility by grant.
--
-- A member sees and acts through ONLY (a) the HUMAN mailboxes they own,
-- (b) the SHARED/AGENT mailboxes granted to them in mailbox_grants, and
-- (c) the AGENT mailboxes and agent-inbox drafts of the agents granted to them
-- in agent_grants. Never a coworker's HUMAN mailbox, whatever the role.
--
-- Why new tables and not TEAM-space membership: a Space is a UI view (a picker
-- filter). TEAM spaces have no per-person member list (ownerKey is NULL and
-- every member sees them), so modelling access through them would turn a view
-- into an authorization boundary and change what every TEAM space means.
--
-- Grants reference the Membership row (userKey, workspaceId) with ON DELETE
-- CASCADE, so removing a member removes their grants.
--
-- PRE-FLIGHT (EO171-R3-5): run this migration as a superuser or a role with
-- BYPASSRLS (the compose files run it as POSTGRES_USER, a superuser).
-- mailbox_accounts and agents FORCE row level security, so a
-- plain table owner, or a role that is only a MEMBER of a BYPASSRLS role
-- (BYPASSRLS is not inherited), would see zero rows and the backfill would
-- succeed EMPTY, silently taking every SHARED/AGENT mailbox and agent away.
-- The backfill therefore runs with row_security = off: for a role that RLS
-- would filter, PostgreSQL raises "query would be affected by row-level
-- security policy" and the migration FAILS instead of succeeding empty.

CREATE TABLE IF NOT EXISTS "mailbox_grants" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "memberKey" TEXT NOT NULL,
    "mailboxAccountId" TEXT NOT NULL,
    "grantedByKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "mailbox_grants_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "agent_grants" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "memberKey" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "grantedByKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "agent_grants_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "mailbox_grants_mailboxAccountId_idx" ON "mailbox_grants"("mailboxAccountId");
CREATE UNIQUE INDEX IF NOT EXISTS "mailbox_grants_workspaceId_memberKey_mailboxAccountId_key"
    ON "mailbox_grants"("workspaceId", "memberKey", "mailboxAccountId");
CREATE INDEX IF NOT EXISTS "agent_grants_agentId_idx" ON "agent_grants"("agentId");
CREATE UNIQUE INDEX IF NOT EXISTS "agent_grants_workspaceId_memberKey_agentId_key"
    ON "agent_grants"("workspaceId", "memberKey", "agentId");

ALTER TABLE "mailbox_grants" ADD CONSTRAINT "mailbox_grants_workspaceId_fkey"
    FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mailbox_grants" ADD CONSTRAINT "mailbox_grants_memberKey_workspaceId_fkey"
    FOREIGN KEY ("memberKey", "workspaceId") REFERENCES "memberships"("userKey", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mailbox_grants" ADD CONSTRAINT "mailbox_grants_mailboxAccountId_fkey"
    FOREIGN KEY ("mailboxAccountId") REFERENCES "mailbox_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "agent_grants" ADD CONSTRAINT "agent_grants_workspaceId_fkey"
    FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "agent_grants" ADD CONSTRAINT "agent_grants_memberKey_workspaceId_fkey"
    FOREIGN KEY ("memberKey", "workspaceId") REFERENCES "memberships"("userKey", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "agent_grants" ADD CONSTRAINT "agent_grants_agentId_fkey"
    FOREIGN KEY ("agentId") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: keep today's access. Before this migration a member with role
-- OWNER/ADMIN or mailboxScope ALL (the legacy default) saw every mailbox in the
-- workspace, and the per-user fence then dropped coworkers' HUMAN mailboxes.
-- EO171-R3-8: an OWNER/ADMIN now sees every SHARED/AGENT mailbox and agent
-- dynamically (no row needed), so the one-time snapshot is for NON-ADMIN
-- members with ALL scope: each is granted every SHARED and AGENT mailbox and
-- every agent of their workspace that exists at deploy time. HUMAN mailboxes are NEVER granted: an owner keeps their
-- own through ownership, a coworker's was never readable and stays that way.
-- OWNED members saw only their own HUMAN mailboxes and get no grant.
-- Only ACTIVE memberships are granted: a suspended or revoked member had no
-- access, and a later re-activation must not bring back grants nobody chose.
-- BACKFILL:BEGIN
SET row_security = off;

INSERT INTO "mailbox_grants" ("id", "workspaceId", "memberKey", "mailboxAccountId", "grantedByKey")
SELECT gen_random_uuid()::text, m."workspaceId", m."userKey", mb."id", 'migration:20261124180000'
FROM "memberships" m
JOIN "mailbox_accounts" mb ON mb."workspaceId" = m."workspaceId"
WHERE m."role" NOT IN ('OWNER', 'ADMIN') AND m."mailboxScope" = 'ALL'
  AND m."status" = 'ACTIVE'
  AND mb."ownerKind" IN ('SHARED', 'AGENT')
ON CONFLICT DO NOTHING;

INSERT INTO "agent_grants" ("id", "workspaceId", "memberKey", "agentId", "grantedByKey")
SELECT gen_random_uuid()::text, m."workspaceId", m."userKey", a."id", 'migration:20261124180000'
FROM "memberships" m
JOIN "agents" a ON a."workspaceId" = m."workspaceId"
WHERE m."role" NOT IN ('OWNER', 'ADMIN') AND m."mailboxScope" = 'ALL'
  AND m."status" = 'ACTIVE'
ON CONFLICT DO NOTHING;

RESET row_security;
-- BACKFILL:END

-- Tenant tables like every other scoped table. Grants are guarded so local/dev
-- databases without the runtime roles still migrate.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'email_ops_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "mailbox_grants" TO email_ops_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "agent_grants" TO email_ops_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'email_ops_ro') THEN
    GRANT SELECT ON "mailbox_grants" TO email_ops_ro;
    GRANT SELECT ON "agent_grants" TO email_ops_ro;
  END IF;
END
$$;

ALTER TABLE "mailbox_grants" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "mailbox_grants" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS workspace_isolation ON "mailbox_grants";
CREATE POLICY workspace_isolation ON "mailbox_grants"
  USING ("workspaceId" = current_workspace_id())
  WITH CHECK ("workspaceId" = current_workspace_id());

ALTER TABLE "agent_grants" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "agent_grants" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS workspace_isolation ON "agent_grants";
CREATE POLICY workspace_isolation ON "agent_grants"
  USING ("workspaceId" = current_workspace_id())
  WITH CHECK ("workspaceId" = current_workspace_id());
