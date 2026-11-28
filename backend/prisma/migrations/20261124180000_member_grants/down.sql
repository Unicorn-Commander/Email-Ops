-- Reverts 20261124180000_member_grants. Dropping the grants restores nothing
-- by itself: the resolver of the previous backend ignores these tables.
DROP TABLE IF EXISTS "agent_grants";
DROP TABLE IF EXISTS "mailbox_grants";
