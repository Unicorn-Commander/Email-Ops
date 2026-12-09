-- EO-UNSUB-S1: product opt-out state, separate from the block-everything list.
-- Additive only (design EO-UNSUB-CATEGORY-1, 3.2 items 1 to 4): a new
-- recipient_opt_outs table plus category columns on email_messages,
-- agent_send_kits and unsubscribe_tokens. No existing column, index or
-- constraint changes. SERVICE is deliberately NOT an OptOutCategory value, so
-- a service opt-out cannot be stored by accident.

CREATE TYPE "OptOutCategory" AS ENUM (
  'PRODUCT'
);

CREATE TYPE "EmailMessageCategory" AS ENUM (
  'SERVICE',
  'PRODUCT',
  'UNSPECIFIED'
);

CREATE TABLE "recipient_opt_outs" (
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "category" "OptOutCategory" NOT NULL,
  "source" TEXT NOT NULL,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "recipient_opt_outs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "recipient_opt_outs_email_normalized_check" CHECK ("email" = lower(btrim("email")))
);

CREATE UNIQUE INDEX "recipient_opt_outs_workspaceId_email_category_key"
  ON "recipient_opt_outs"("workspaceId", "email", "category");
CREATE INDEX "recipient_opt_outs_workspaceId_idx"
  ON "recipient_opt_outs"("workspaceId");

ALTER TABLE "recipient_opt_outs"
  ADD CONSTRAINT "recipient_opt_outs_workspaceId_fkey"
  FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A message category is stored so scheduled sends and agent-inbox approvals
-- replay the stored value, never a recomputed one. Every pre-existing row
-- becomes UNSPECIFIED, which the opt-out check treats as PRODUCT.
ALTER TABLE "email_messages"
  ADD COLUMN "category" "EmailMessageCategory" NOT NULL DEFAULT 'UNSPECIFIED',
  ADD COLUMN "categorySource" TEXT;

ALTER TABLE "agent_send_kits"
  ADD COLUMN "category" "EmailMessageCategory" NOT NULL DEFAULT 'PRODUCT';

ALTER TABLE "unsubscribe_tokens"
  ADD COLUMN "category" "EmailMessageCategory" NOT NULL DEFAULT 'PRODUCT';

-- Grants are guarded so local/dev databases without the runtime roles migrate.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'email_ops_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "recipient_opt_outs" TO email_ops_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'email_ops_ro') THEN
    GRANT SELECT ON "recipient_opt_outs" TO email_ops_ro;
  END IF;
END
$$;

ALTER TABLE "recipient_opt_outs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "recipient_opt_outs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS workspace_isolation ON "recipient_opt_outs";
CREATE POLICY workspace_isolation ON "recipient_opt_outs"
  USING ("workspaceId" = current_workspace_id())
  WITH CHECK ("workspaceId" = current_workspace_id());
