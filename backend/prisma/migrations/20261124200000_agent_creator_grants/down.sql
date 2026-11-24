-- Reverts 20261124200000_agent_creator_grants: removes only the creator grants
-- this migration wrote. Grants an admin made later are kept. Run as a
-- superuser or BYPASSRLS role (agent_grants FORCE row level security), then
-- delete the migration's row from "_prisma_migrations".
SET row_security = off;
DELETE FROM "agent_grants" WHERE "grantedByKey" = 'migration:20261124200000';
RESET row_security;
