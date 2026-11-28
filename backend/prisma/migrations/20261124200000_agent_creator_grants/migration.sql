-- EO171-R3-7 (Kit recommendation, Aaron deciding): a member keeps every agent
-- they CREATED, whatever their mailbox scope; other agents come by grant.
--
-- 20261124180000_member_grants granted agents only to OWNER/ADMIN and ALL-scope
-- members, so an OWNED non-admin member lost the agents they had registered
-- themselves. Since that migration, AgentsService.createAgent grants the agent
-- to its creator; this backfills the same creator grant for agents created
-- before it, from the AGENT_CREATED audit event (agent_action_events.actorUcUid).
-- An actor is matched to the membership by either of its keys (keycloakId or
-- the legacy User.id). Only ACTIVE memberships are granted. An agent with no
-- AGENT_CREATED event (seeded, or created before the audit log) gets no
-- creator grant here.
--
-- PRE-FLIGHT: as for 20261124180000_member_grants, run as a superuser or a
-- BYPASSRLS role. agents and agent_action_events FORCE row level security; the
-- backfill runs with row_security = off so a role RLS would filter FAILS
-- instead of succeeding with zero grants.
-- BACKFILL:BEGIN
SET row_security = off;

INSERT INTO "agent_grants" ("id", "workspaceId", "memberKey", "agentId", "grantedByKey")
SELECT DISTINCT ON (m."workspaceId", m."userKey", a."id")
       gen_random_uuid()::text, m."workspaceId", m."userKey", a."id",
       'migration:20261124200000'
FROM "agent_action_events" e
JOIN "agents" a
  ON a."workspaceId" = e."workspaceId" AND a."key" = e."agentKey"
LEFT JOIN "users" u
  ON e."actorUcUid" IN (u."id", u."keycloakId")
JOIN "memberships" m
  ON m."workspaceId" = e."workspaceId"
 AND (m."userKey" = e."actorUcUid" OR m."userKey" = u."id" OR m."userKey" = u."keycloakId")
WHERE e."kind" = 'AGENT_CREATED'
  AND e."actorUcUid" IS NOT NULL
  AND m."status" = 'ACTIVE'
ON CONFLICT DO NOTHING;

RESET row_security;
-- BACKFILL:END
