-- Persist the per-workspace calendar backend selection.
-- Existing and new workspaces stay on the legacy backend until an operator
-- explicitly changes this setting.

ALTER TABLE "workspaces"
  ADD COLUMN "calendarBackend" TEXT NOT NULL DEFAULT 'legacy';

ALTER TABLE "workspaces"
  ADD CONSTRAINT "workspaces_calendarBackend_check"
  CHECK ("calendarBackend" IN ('legacy', 'core'));
