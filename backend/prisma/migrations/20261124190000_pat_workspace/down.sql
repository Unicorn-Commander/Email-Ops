-- Reverts 20261124190000_pat_workspace. The previous backend ignores the column.
ALTER TABLE "personal_access_tokens" DROP COLUMN IF EXISTS "workspaceId";
