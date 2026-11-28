-- EO-TOK-2: a personal access token binds ONE workspace at mint.
--
-- Before this a PAT carried no workspace: X-Workspace-Id (or the path) was
-- authorized against the token OWNER's memberships, so one token reached every
-- workspace its owner belonged to. New tokens record the workspace they were
-- minted for; any other workspace is a 403. Existing rows stay NULL (unbound)
-- and are refused at authentication (EO-TOK-3): rotate them.
--
-- personal_access_tokens is an identity table (no RLS), like users.
ALTER TABLE "personal_access_tokens" ADD COLUMN IF NOT EXISTS "workspaceId" TEXT;
