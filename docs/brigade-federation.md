# How Email-Ops resolves a Brigade token

Brigade federation tokens (`iss` in `BRIGADE_TRUSTED_ISSUERS`, `aud=email-ops`)
are covered by EO-BRIGADE-NOCLAIM-1 (PR #247) and EO-BRIGADE-NOCLAIM-2 (PR
#249). Lines cited at main (1d70b7cf). After the signature, issuer and audience
checks (`backend/src/auth/strategies/jwt.strategy.ts:354-360`):

1. No workspace claim, no entry. A Brigade-issuer token carrying neither
   `workspace_id` nor `tenant_id` is refused with 403
   `brigade_token_missing_workspace` before any user lookup, creation or
   workspace resolution, on every route, whatever `EMAIL_OPS_TENANCY_ENABLED`
   says (`backend/src/auth/auth.service.ts:983-986`, claim read at
   `auth.service.ts:1192-1194`, exception
   `backend/src/auth/brigade-token-workspace.exception.ts:16`).
2. Federation actors. A token with `act.client_id` and no human identity that
   is listed in `EMAIL_OPS_FEDERATION_ACTORS` resolves to the synthetic
   `federation:<actor>` principal (`auth.service.ts:998-1006, 1229-1245`;
   allow-list `auth.service.ts:1252-1259`). An actor not in the list falls
   through to rule 3 and in practice gets 403 `no_workspace_access`
   (`auth.service.ts:1008-1011, 686-691`).
3. Everyone else is a HUMAN token, resolved READ-ONLY (`auth.service.ts:1013-1020`).
   It matches an existing ACTIVE `users` row whose `keycloakId` equals the token
   `sub` (or the exact `email` only when that row is already linked to the same
   `sub`) and writes nothing: no create, link, rebind, `lastLoginAt`
   (`auth.service.ts:674-696`). No row: 403 `no_workspace_access`
   (`backend/src/auth/no-workspace-access.exception.ts:9`). Inactive: 401
   (`auth.service.ts:692-694`).
4. Workspace. The token acts only in its claimed workspace; a different
   explicit target (path, header, MCP argument) is 403
   (`backend/src/common/workspace/membership.service.ts:249-266`). A
   Brigade-bound human is membership-checked whatever the tenancy flag
   (`membership.service.ts:124-134, 268-288`) and is never JIT-seeded or
   declared in (`membership.service.ts:251-254`).

Known gap (email sub). The Brigade MCP gateway currently mints `sub` as the
caller's email, marked transitional (`auth.service.ts:988-992`), while an
SSO-linked row holds the Keycloak uuid in `keycloakId`. A gateway call for an
ordinary SSO user therefore does not match rule 3's `keycloakId` lookup; it is
expected not to resolve (403, nothing written) until Brigade mints the opaque
Keycloak sub. Being measured. Design lane: BR-GATEWAY-OPAQUE-SUB-1.

| Case | Result | Code |
| --- | --- | --- |
| Brigade token, no workspace claim | refused before any lookup | 403 |
| `act.client_id` in federation actors | synthetic principal | 200 |
| `act.client_id` not in list, no human identity | falls through, no row matches | 403 |
| Human token, ACTIVE linked row | read-only resolve, no writes | 200 |
| Human token, no row | no_workspace_access | 403 |
| Human token, inactive row | account inactive | 401 |
| Any target other than the claimed workspace | token bound elsewhere | 403 |
| Gateway email-sub for an SSO user | expected not to resolve; being measured | 403 |
