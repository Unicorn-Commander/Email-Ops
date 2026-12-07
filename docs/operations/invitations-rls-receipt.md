# EO-RLS-1 invitation rollout receipt

## Base verification

On `main`, `backend/prisma/migrations/20260630000000_org_invitations/migration.sql:24-64`
creates `invitations` without RLS. The foundation policy list at
`backend/prisma/migrations/20260603230300_suite_tenancy_rls_roles/migration.sql:245-250`
predates the table. No later migration enables its RLS. Runtime
`email_ops_app` is NOBYPASSRLS, so this is defense in depth.

## Release order

1. Release EO-RLS-1a (PR #201): route invitation administration through
   `withWorkspace`, and context-free lookups through filtered `systemClient`.
   This release has no invitation RLS migration.
2. After #201 is live on every production instance, release EO-RLS-1b:
   `20261207193000_invitations_rls`. Its policy copies the newest sibling at
   `backend/prisma/migrations/20261124120000_inbound_processed_message/migration.sql:69-74`:
   ENABLE, FORCE, and `workspace_isolation` with USING and WITH CHECK on
   `"workspaceId" = current_workspace_id()` (`app.current_workspace`).

The prior application image cannot read token invitations under the policy:
`main:backend/src/workspaces/workspaces.service.ts:757-761` accepts via the
runtime transaction without a workspace GUC or system client. The old
invitation-aware sign-in query at `main:backend/src/auth/auth.service.ts:653-655`
has the same problem. Thus the migration must wait until #201 is live.

## Invitation query audit after #201

| Call site | Client and predicate |
| --- | --- |
| `backend/src/workspaces/workspaces.service.ts:546,574,588` | `withWorkspace`; create/lock/read by workspace and email or id + workspace. |
| `backend/src/common/workspace/membership-revocation.ts:452,459` | Issuing workspace transaction; UPDATE by id + workspace, INSERT carries workspace. |
| `backend/src/workspaces/workspaces.service.ts:640,664,667,684,701,704` | `withWorkspace`; list by workspace, rotate/revoke by id + workspace. |
| `backend/src/workspaces/workspaces.service.ts:720` | `systemClient`; invitee list by normalized email + PENDING. |
| `backend/src/workspaces/workspaces.service.ts:774,775,873,884` | One `systemClient` transaction; accept by token hash, then writes by id + workspace. |
| `backend/src/common/workspace/membership-revocation.ts:290,416` | Accept transaction on `systemClient`; invitation subqueries by id + workspace. |
| `backend/src/auth/auth.service.ts:653,658` | `systemClient`; identity gate by normalized email + PENDING, then active workspace and expiry. |
| `backend/src/common/workspace/membership-revocation.ts:382,384` | Member-removal workspace transaction; revoke by workspace and subject email. |
| `backend/src/common/workspace/bootstrap-membership-prune.ts:111-116` | CLI transaction sets bootstrap workspace GUC; accepted invitations filtered by workspace and accepted keys. |

No invitation expiry sweep or other production invitation query was found.
A P3 lint/test guard requiring workspaceId on every system-client by-id read
remains a follow-up outside this batch.

## Policy rollback

`backend/prisma/migrations/20261207193000_invitations_rls/down.sql` in
EO-RLS-1b contains exactly:

```sql
DROP POLICY IF EXISTS workspace_isolation ON "invitations";
ALTER TABLE "invitations" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "invitations" DISABLE ROW LEVEL SECURITY;
```

The #201 application continues to work after this rollback.
