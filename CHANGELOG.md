# Changelog

All notable changes to Email-Ops. Dates are the deploy date to the internal line
of record (`email-ops.example.com`).

## Unreleased

### Fixed
- Broker token 4xx log level (EO-BROKER-WARN-1): an account with no linked Google or Microsoft provider made Keycloak answer the broker token endpoint (GET {issuer}/broker/{alias}/token) with HTTP 400 on every page load, and the service logged that at WARN. A 4xx there is Keycloak's ordinary "not linked" answer, not a fault, so `KeycloakBrokerService.fetchBrokerTokenOutcome` now logs it at DEBUG (same message, status code kept, no user data). The 5xx branch (outcome `unavailable`) and the thrown/timeout branch keep WARN. No outcome, status mapping, caller or EO-ERRMASK-FIX-1c 503 behaviour changed; the spec asserts debug-not-warn on 400 and warn on 503 and on a thrown fetch.
- Manage-spaces dialog (EO-SPACE-CLAIM-UI-2, P3 follow-up from PR #256): a space save no longer shows "Only the space creator or a workspace admin can make a team space personal." for EVERY 403. The claim sentence now renders only for the claim case: a 403 on a save that flips a TEAM space's visibility to personal (the caller passes the space's current and requested visibility to `spaceSaveErrorMessage`, no extra request). Any other 403 (for example the not-the-owner refusal from `assertCanModify` on a rename, or a human-session-only refusal) shows the server's own message from the response body, trimmed, or the plain line "You do not have permission to change this space." when the body carries none. Non-403 errors are unchanged. Copy only: no backend, permission or endpoint change; the #255 rule and the disabled-toggle hint are untouched.
- Manage-spaces dialog (EO-SPACE-CLAIM-UI-1, P3 follow-up from PR #255): the Personal | Team picker no longer offers the "make personal" flip on a TEAM space to someone who may not do it. `SpaceView` gains one boolean `can_make_personal` (additive wire field, no migration): true for a personal space and for a team space only when the caller created it or holds the ADMIN workspace role — exactly the rule the PATCH 403 enforces, factored into one helper in `SpacesService` used by both the check and the view, so the two cannot drift apart; the creator id (`createdByKey`) itself is never sent. The dialog disables the picker with the line "Only the space creator or a workspace admin can make a team space personal." when the flag is false, and a late PATCH 403 shows the same sentence instead of the raw error. Who may do what is unchanged: the #255 rule and its message are untouched.
- Viewer write gate (EO-WRITEGATE-FIX-1, EO-WRITEGATE-SWEEP-1 follow-up): a workspace VIEWER can no longer write shared data on the surfaces the mail routes already refuse. REST: the three calendar feed-link writes (POST `calendar/feed-links`, POST `feed-links/:feedId/rotate`, DELETE `feed-links/:feedId` — externally readable feed URLs) and the two mailbox-connect writes (POST `mailboxes/connected`, whose comment claimed member-level with nothing enforcing it, and POST `external-imap/connect`, which binds IMAP/SMTP credentials and mints a mailbox row) now carry the same `@RequireWorkspaceRole(MEMBER)` floor the mailbox writes use; a VIEWER gets the fixed 403. MCP: `create_event` / `update_event` / `cancel_event` joined `MCP_MAIL_MUTATING_TOOLS`, so a VIEWER human or PAT gets the same fixed 403 over MCP instead of writing the calendar backend directly with `approved=true` (agent-originated principals keep the NOTICE-draft staging path). Spaces: PATCH `spaces/:id` with `visibility=personal` used to CLAIM any TEAM space for the caller (ownerKey re-stamped, the space gone from everyone else's switcher) — the claim is now creator-or-admin only: `spaces` gains `createdByKey` (additive migration `20261220000000_space_created_by`, PERSONAL rows backfilled from `ownerKey`, legacy TEAM rows NULL = admin-only), stamped on create and never rewritten. The five spaces and six calendar/event REST floors from EO-VIEWER-WRITE-FIX-1 (F-2) were already on main and are covered by tests.
- Frontend avatar resolver (EO-AVATAR-FE-HOSTS-1): `frontend/components/AgentAvatar.tsx` no longer renders an absolute `avatarUrl` on ANY HTTPS host; it now applies the same allow-list as the backend (app-relative path, or HTTPS without credentials on `magicunicorn.dev`, `magicunicorn.tech` or `unicorncommander.ai` and their subdomains), so a third-party URL stored by any path falls back to the per-key placeholder in the cockpit chips too, and a backend spec asserts the two host lists stay in sync.
- Agent avatarUrl allow-list (EO-AVATAR-DEV-HOST-1): the dogfood origin `magicunicorn.dev` (and its subdomains, HTTPS only — the same exact-host-or-subdomain rule as `magicunicorn.tech` and `unicorncommander.ai`) is now an allowed host for an agent's absolute `avatarUrl`. Since PR #236 four dogfood agents rendered the placeholder and re-saving their existing URL answered 400. No rule was loosened: `http://magicunicorn.dev/...` and look-alikes like `magicunicorn.dev.evil.example` stay refused. Production had no affected agents.

### Changed
- Tests (EO-AVATAR-DOOR-TESTS-1): door-level and resolver-level coverage for the `magicunicorn.dev` avatar host added by PR #244 (EO-AVATAR-DEV-HOST-1) — POST create and PATCH now have accept cases for an `https://email-ops.example.com/...` `avatarUrl` (create had none), the foreign-host 400 is asserted on create as well as update, and `agentAvatarPath` is asserted to resolve a stored `https://cdn.example.com/...` URL and to ignore the `magicunicorn.dev.evil.com` look-alike (per-key placeholder, default.svg for an unknown key). Tests only; no production change.
- Brigade human tokens are read-only (EO-BRIGADE-NOCLAIM-2, CLFT-1217A-335, mirrors Project-Ops #287 and Customer-Ops #167): a HUMAN token from a Brigade issuer (`BRIGADE_TRUSTED_ISSUERS`, not a federation actor) now resolves an EXISTING ACTIVE user read-only - by `keycloakId` = the token `sub`, or by the token's exact `email` only when that row is already linked to the same `sub` - and writes NOTHING: no user create, link or rebind, no `lastLoginAt`, avatar or username sync, no bootstrap-workspace seeding. No matching user is 403 `no_workspace_access` with zero rows written, whatever `EMAIL_OPS_ACCESS_LIST` or `EMAIL_OPS_BOOTSTRAP_DOMAINS` say. A Brigade-bound human is membership-checked in its bound workspace whatever `EMAIL_OPS_TENANCY_ENABLED` says - including when the bound id equals the bootstrap workspace id, where the flag-off path used to return the bootstrap workspace with no membership check at all. Keycloak realm sessions (login write, allow-list seeding) and the Customer-Ops federation actor (synthetic principal, declared into the claimed workspace) are unchanged.
- No-workspace page copy (EO-NOACCESS-SIGNOUT-1): the /auth/no-workspace page no longer tells a signed-in, not-yet-invited account to sign out and try a different account, because Sign out clears only the app session (local storage and the server session cookie) and the Keycloak SSO session signs the same person back into the same page on the next sign-in, so a different account is not reachable from that page. The page now says the account is signed in but is not a member of a workspace yet, and asks a workspace administrator to invite the account. The Sign out button and what it does are unchanged; ending the Keycloak SSO session (id_token_hint / post_logout_redirect_uri on the realm) is not part of this change.
- No-workspace sign-in (EO-NOACCESS-PAGE-1): a signed-in account that is a member of no Email-Ops workspace now gets a 302 to a new /auth/no-workspace page after the SSO callback (FRONTEND_URL + /auth/no-workspace, with no token, cookie or user id in the URL) instead of the raw JSON 403 `{"error":"no_workspace_access"}`. The page says the account is signed in but is not a member of a workspace, points to a workspace administrator for an invite, and offers Sign out (clears the local session and the server session cookie, then back to /auth/login). Every other 403 with the same no_workspace_access body (the workspace-membership and JWT guards on API routes, MCP included) is unchanged: the redirect filter is scoped to the SSO callback route only, so no session is ever established for that account.
- MCP (EO-MCP-INSTRUCTIONS-1): the initialize instructions the MCP server (`/api/v1/mcp`) returns are now the customer-facing launch-seat copy verbatim — a new customer's own AI reads them on connect, with no internal engine names or entitlement jargon — and every 401 the endpoint returns (missing, malformed or rejected credential) now carries one extra line in its JSON body, `token_hint`: "Create a token in Email-Ops > Settings > Agent tokens, or sign in through your AI client's connector." (the app's real menu path; the audit draft said "API tokens"). Status codes and the WWW-Authenticate / RFC 9728 challenge headers are unchanged; non-MCP 401s and MCP 403s are byte-identical.
- Tests (EO-OWNDEFAULT-WRAPPER-1): the own-default guard spec now exercises the guard's real path — `MembershipService.ownDefaultWorkspace`, reading `workspaceId` off its result — and the spec-only `ownDefaultWorkspaceId` wrapper is removed from `membership.service.ts`. The guard has called `ownDefaultWorkspace` since EO-GUARD-P3-2, so the wrapper had no production caller; no behavior change.
- First-run copy pass for a new paying buyer (EO-FIRST-RUN-BATCH-1, PR #239), six surfaces: /mailboxes and /domains show one plain sentence when the workspace has no bound and verified mail domain (ask us to connect the domain; connecting Gmail or Microsoft 365 needs no domain step), the New mailbox button is disabled in that state, and the raw backend 403 in the create dialog maps to the same sentence; /calendar with zero mailboxes renders "Connect a mailbox to use the calendar." linking to /accounts instead of the internal-codename error with a useless Try again; /accounts shows plain connection status, no Keycloak or broker wording and no signed-in profile address on the provider cards (provider name only, until the backend returns the linked account's own email); the left rail says "Gmail connected" and "Read-only access on" instead of token and fence jargon; the dashboard claims "Last sweep freed..." only when a COMPLETED cleanup batch exists (pending, rejected, failed, undone and canceled batches count as none); the mailbox-hosting capacity refusal no longer points at a nonexistent Billing surface.
- API note (EO-FIRST-RUN-BATCH-1 E6): the 403 reason string from `backend/src/connected-accounts/entitlement.ts` (mailbox-hosting capacity) changed from "not entitled: ... add more in Billing" to "Your plan includes N hosted mailboxes, and this workspace has reached that limit." A client that matched on the old string must stop matching it; the status code and machine-facing fields are unchanged.
- Licence: Apache-2.0 (was AGPL-3.0-or-later).
- Mailbox and agent visibility by grant (PR #171, EO-VIS-1). A member sees only their own HUMAN mailboxes, the SHARED/AGENT mailboxes granted to them and the agents granted to them; OWNER/ADMIN manage grants and never read a coworker's HUMAN mailbox. OWNER/ADMIN see every SHARED and AGENT mailbox and every agent of the workspace dynamically, including ones created after deploy, with no grant row (EO171-R3-8; Kit's recommendation, Aaron deciding). Migration `20261124180000_member_grants` turns a NON-ADMIN ALL-scope member's access into grant rows ONCE: each such ACTIVE member is granted each SHARED and AGENT mailbox and each agent that exists at deploy time. For them it is a snapshot, not a standing rule: a SHARED mailbox or agent created afterwards is granted to its creator only, and every other non-admin needs an explicit grant from an OWNER/ADMIN. This is deliberate: the ALL scope no longer means "every mailbox", and a standing ALL rule would hand new mailboxes to people nobody chose. An AGENT mailbox bound later to an agent a member was granted follows that agent grant with no new row. An admin may grant themselves; the grant row records who granted it and the service logs a `member self-grant` line. Pre-flight: run the migration as a superuser or a BYPASSRLS role (the compose files do); as any role row level security would filter, the backfill now FAILS (`query would be affected by row-level security policy`) instead of succeeding with zero grants. Only ACTIVE memberships are backfilled.
- Personal access tokens on REST (PR #171, EO-TOK-1..4): a token must hold the route's scope; the path is normalised (case, `//`, trailing slash, percent-encoding) before the scope lookup, and a route the scope map does not know refuses a token. A token is bound to one workspace at mint and lists only that workspace. Tokens with no expiry or no workspace are refused (401 `legacy-token`): mint a new one and revoke the old. A mint must name its workspace (`workspace_id` or `X-Workspace-Id`; 400 otherwise, no fallback to the default workspace); the API tokens card sends the selected workspace. With `EMAIL_OPS_TENANCY_ENABLED` off a caller's role is its membership's (no longer OWNER for everyone): a caller with no membership in the bootstrap workspace is a VIEWER there, and any other workspace needs an ACTIVE membership (403 otherwise). REST scopes come from ONE map (`backend/src/auth/pat-rest-scopes.ts`), matched on the route pattern Express matched, not the raw URL, so case variants and encoded separators cannot change the scope. A route the map does not name refuses every PAT (403 `PAT_ROUTE_NOT_SCOPED`), and a route marked human-session-only refuses every PAT whatever its scopes (403 `PAT_HUMAN_SESSION_REQUIRED`). Most routes cost the scope of their MCP twin (for example `admin:provision` to create or edit a mailbox, `cleaner:run` for cleanup, `agent-inbox:approve` to schedule a send or approve a draft). REST is stricter than MCP on these: pausing, resuming or creating an agent, deleting a mailbox, returning a send kit and posting a UI command are refused for any PAT over REST (use a signed-in session, or the MCP tool where one exists), and `POST .../mail/:mailboxId/compose` costs `agent-inbox:approve` because it can send. Member grants (`GET` and `PUT .../workspaces/:workspaceId/members/:userKey/grants`) are human-session-only: a PAT of any scope gets 403. Resetting a mailbox app-password is human-session-only too.
- A member keeps every agent they created, whatever their mailbox scope (PR #171, EO171-R3-7; Kit's recommendation, Aaron deciding). Deploy-day change for OWNED non-admin members: on main they saw every agent; after deploy they see the agents they created (migration `20261124200000_agent_creator_grants` grants them from the `AGENT_CREATED` audit event) plus any agent an OWNER/ADMIN grants them, and no other agent, agent-composed draft or agent notice. An agent with no `AGENT_CREATED` event gets no creator grant. Same pre-flight as the grants migration (superuser or BYPASSRLS).
- OWNER/ADMIN manage every mailbox ACCOUNT of the workspace, a coworker's HUMAN mailbox included (PR #171, EO171-R3-3, EO171-R4-1, EO171-R4-2, EO171-R5-1..R5-4; Kit's recommendation, Aaron deciding): the mailbox settings page lists them (`GET .../mailboxes?manage=true`). On a mailbox an OWNER/ADMIN manages but does not use, `PATCH .../mailboxes/:id` accepts ONLY `active` (deactivate or reactivate) and `owner_key` (reassign); every other field, `owner_kind` included (no HUMAN to SHARED), is a 403. The new `owner_key` is trimmed and must name an ACTIVE member of the workspace (matched exactly, no case folding); null, empty, unknown, case-variant or suspended keys are a 400, and a key of the caller is a 403 (no self-take-over). The same rule holds when `humanMailboxEditMode = APPROVAL`: it is checked when the request is FILED (a refused edit files no request) and again at approval, judged against the REQUESTER's use of the mailbox, with "own keys" covering both the requester and the approver, so neither can take it over; a member's approved edit of their OWN mailbox (display name, default, Postmark lane) applies as before. The approval request summary lists the patch (`owner_key -> <name> <email>`), so an approver sees who gets the mailbox. Every ownership change writes an audit event naming the OLD and NEW owner (`<address> owner HUMAN:<old> -> HUMAN:<new>`). Only an OWNER may delete a mailbox (an empty one). Reassigning a mailbox to another person gives that person its mail, by definition; "an admin never reads a coworker's HUMAN mailbox" rests on the self-assign refusal (direct and approval paths) plus that audit trail. Known gap, outside this change and tracked as its own task: `POST .../mailboxes/connected` can still claim an existing address. Managing the account opens no mail, thread or draft of it to the admin, and the plain mailbox list (the mail UI, MCP `list_mail_accounts`) is unchanged.

- A removed member stays removed (EOREM-1..7). Removal no longer deletes the membership row: it keeps it as REVOKED and stamps the moment (`memberships.revokedAt`, migration `20261128000000_membership_revoked_at`, from the database clock). Nothing issued before that moment brings the person back. Sign-in never does: the web callback, an MCP bearer, the connector userinfo path, the allow-list seed and the self-host local sign-in create a membership only when the person has NO row in that workspace and never change the status of a REVOKED or SUSPENDED one, however fresh the entitlement answer is (the person gets the usual 403 for that workspace; their other workspaces are unaffected). A removal by the control plane of a subject this app has never seen leaves a REVOKED row too, so their first sign-in cannot create the membership. The ways back are deliberate: (a) an invitation created AFTER the removal, accepted, at the invitation's role (a removed person can be invited again; an invitation older than the removal is refused with 403 and left revoked); (b) an admin re-add, `PATCH .../members/:userKey {"status":"active"}`, refused with 409 `stale_membership_event` when the removal on record is not older than the request. Email-Ops has no control-plane member ADD route. `DELETE /provisioning/workspaces/:workspaceId/members/:subject` accepts an optional JSON body `{"eventAt": "<ISO 8601 with Z or an offset>"}` (when the control plane decided; malformed, or more than 5 seconds ahead of the DATABASE clock, is a 400 and removes nobody; unknown fields are ignored): the row is stamped with the later of it and the database clock, and a repeat always moves the moment forward. Removal also deletes the member's mailbox and agent grants (they used to go with the row), revokes the pending invitations to that person in the same transaction (email compared lowercase on both sides) and revokes the personal access tokens minted for that workspace, so an old token does not start working again when the person is added back. `PATCH .../members/:userKey` is conditional on the status it read (a change that lands in between is a 409 `membership_status_changed`); `{"status":"revoked"}` runs the same removal as the DELETE and takes no other field. A REVOKED row is not a member anywhere: not on the roster, no grants, no removal plan, an empty mailbox scope. Re-issuing an invitation counts as issuing it (its creation moment moves to now), so it now needs the issuer's rank: an ADMIN can no longer re-issue an OWNER invitation. One person may be known by two membership keys (the local user id and the Keycloak subject): a removal revokes the row under every key, and sign-in, the seed, the bootstrap admin, an accepted invitation and the admin re-add all read every key, so a REVOKED row under either one wins; linking a local account to Keycloak (the email-link at first sign-in) runs in one transaction that carries a removal on record to the person's other rows. A scheduled send whose creator is no longer an ACTIVE member of the workspace when it comes due is CANCELLED and no mail leaves (an agent's or service's send, whose creator has no membership row, is judged by its own grant as before). The operator runbook `docs/ops/customer-data-export-and-deletion.md` now revokes with the database-clock stamp under every key and deletes a membership row only when the workspace or the user itself goes. Known open item (EOREM-9): a removed person's mail engine password and app passwords keep working until their mailbox is deactivated.

### Added
- Gateway member JIT (EO-GATEWAY-MEMBER-JIT-1, CLFT-1217A-382): a valid Brigade gateway PERSON token (trusted issuer, `act.client_id` `brigade`, no `act.sub` starting `agent:`, non-email `sub`) naming a workspace this app provisioned for an Ops-Center org (the workspace exists with `opsCenterOrgId` set, the column control-plane provisioning writes; per CLFT-1217A-383 item 4 the token's `ops_center_org_id` claim must also be a canonical UUID equal case-insensitively to that record's `opsCenterOrgId`: a missing, unparsable or different org claim means JIT does not apply, today's behaviour with nothing written and one WARNING, reason code `gateway_member_org_claim_missing` or `gateway_member_org_claim_mismatch`) now creates its own user row (`keycloakId` = `sub`, the email claim for display only, a name claim else the email local part) and a plain MEMBER membership at the first accepted call, so a person Brigade already confirmed ACTIVE in the owning org reaches the app before ever opening it. Gated by `EMAIL_OPS_GATEWAY_MEMBER_JIT_ENABLED` (DEFAULT OFF: until it is on the call keeps today's 403 with zero rows written, and every other token type is untouched). Never links or merges by email: an existing row on the same email with an empty or different `keycloakId` refuses the whole creation (one WARNING, reason code only, no email, no token). A membership row in ANY state (ACTIVE, SUSPENDED, REVOKED) is left exactly as written: never reactivated, never re-roled, never duplicated; a non-ACTIVE one keeps today's refusal. User + membership are written in ONE transaction; a unique violation means a concurrent first call won and is read back once, and any failure rolls both back and refuses as today. One INFO line per creation (app user id + workspace id only). No migration, no mailbox, no Stalwart account, no folder, no audit-table change, no change to provisioning endpoints or to what a MEMBER may do. Specs: `backend/src/auth/gateway-member-jit.spec.ts`.
- Docs (`docs/brigade-federation.md`, EO-BRIGADE-DOCS-1): how Email-Ops resolves a Brigade token after PR #247/#249, with a file:line reference per rule and the known transitional email-`sub` gap (BR-GATEWAY-OPAQUE-SUB-1).
- Mail rules support NOTICE and FORWARD_COPY actions. NOTICE items are acknowledged in the agent inbox, and sovereign forwards use James with loop and duplicate-delivery guards.
- An application can withdraw a draft it staged: MCP tools `withdraw_agent_inbox_draft` and `get_agent_inbox_draft` (scope `mail:write`, bound to the authenticated credential that staged the draft: a PAT by its token id, a service account by its client id, never the user; reviewer credentials reject instead), a `WITHDRAWN` state on agent-inbox items and messages so a withdrawal is never mistaken for a person's rejection, and `state=withdrawn` on the inbox listing. Migration `20261116120000_agent_inbox_withdrawn` (enum values plus the nullable `agent_inbox_items.stagedByCredential`; way-back SQL in `docs/ops/migration-20261116-agent-inbox-withdrawn.md`). Drafts staged before the column cannot be withdrawn by API.
- Inbound watcher: each message is claimed in `inbound_processed_messages` (new tenant table, RLS-fenced; migration `20261124120000_inbound_processed_message`, rollback in its `down.sql`) so a crash mid-batch never re-drafts a reply or re-applies rules. Known limit: if a backend process dies between claiming a message and finishing it, that mailbox's new mail waits up to the claim TTL (15 minutes) before another sweep takes the claim over; nothing is lost or duplicated. A failed reply draft or rules apply releases its claim at once and does not wait.
- Inbound watcher: a reply draft that fails no longer holds its mailbox. Triage and rules finish, the cursor moves on, and the draft is retried with backoff (1, 2, 4, 8 minutes) up to 5 attempts, then given up with a WARN. A suppressed sender, or a compose refusal a retry cannot change (forbidden, not found, validation), settles the draft as skipped with no retry; suppression is checked before the LLM turn, so it costs no LLM call. A message whose processing keeps failing (for example a rules apply that throws) is finished as failed after 5 claims.
- Snooze wake: the worker stamps `snoozed_threads.surfacingAt` on its claim; a wake whose thread move was never confirmed (a crash between claim and move) is re-claimed after 5 minutes and moved again.


### Release note: deploy-day PAT break (PR #171, EO-TOK-2/3)
- Every personal access token minted before migration `20261124190000_pat_workspace` has `workspaceId` NULL, and every token with no expiry, is refused with 401 `legacy-token` on every route, REST and MCP, from the moment the new backend runs. Nothing is deleted; the rows stay so you can see which integrations broke.
- Token owners must mint a new token from a signed-in session (it names one workspace and an expiry) and revoke the old one.
- Before deploy, count the tokens that will stop working (read-only):

  ```sql
  SELECT count(*) FROM personal_access_tokens
  WHERE ("workspaceId" IS NULL OR "expiresAt" IS NULL) AND "revokedAt" IS NULL;
  ```

  Run it after `20261124190000_pat_workspace` is applied, or drop the `"workspaceId" IS NULL OR` term on a database where the column does not exist yet (there every live token is affected). Production on 2026-11-24 had 0 rows in `personal_access_tokens`.

### Release note: removed members stay removed (EOREM, migration `20261128000000_membership_revoked_at`)
- What changes for people: someone removed from a workspace, by an owner or by Ops-Center, no longer comes back at their next sign-in. If Ops-Center removes a person and later adds them to the organization again, they stay out of Email-Ops until a workspace owner or admin invites them again or re-adds them (Email-Ops has no control-plane member ADD route). Removed people no longer appear on the member list.
- The migration is additive: one nullable column, backfilled to now for rows that were already REVOKED. No flag and no new environment variable.
- Way back: the previous backend runs unchanged against the new column (it ignores it), so rolling the application back needs no database change. While it runs, the old behaviour is back: an entitled sign-in returns a REVOKED row to ACTIVE, and a removal deletes the row. People brought back that way stay ACTIVE after rolling forward; remove them again.
- After a roll back and roll forward, run both statements once (the previous backend writes REVOKED without a moment, and can leave an old moment on a row it revoked again; a REVOKED row with no moment is closed to every way back until this runs or the person is removed again):

  ```sql
  UPDATE "memberships" SET "revokedAt" = (now() AT TIME ZONE 'UTC') WHERE "status" = 'REVOKED';
  UPDATE "memberships" SET "revokedAt" = NULL WHERE "status" <> 'REVOKED' AND "revokedAt" IS NOT NULL;
  ```

  Invitations issued to those people before that moment stop working; issue them again.
- The bootstrap prune undo (`scripts/prune-bootstrap-memberships.ts --revert`) restores every row of its record that is still REVOKED. A removal no longer deletes the row, so a person who was removed again after the prune is restored too: check the record against the member list before an undo long after the prune.

## [0.6.0] — 2026-07-17

Wave 1 - Truth & safety: copy-truth documentation sweep + login copy updates.

### Added
- **Real triage moves mail.** Triage now moves threads in James (not overlay-only) and no longer reappears on refetch.
- **JMAP send lane.** Sets required `mailboxIds` and saves a copy to Sent.
- **Autonomy fail-safe.** Blocks unregistered/untrusted senders from auto-sending; stages a draft instead.
- **Five new MCP read tools.** `list_threads`, `get_thread`, `search_mail`, `set_read`, `bulk_disposition`.
- **New-mail poll + Refresh.** Added a Refresh button and unread count in the tab title.
- **Self-hosted fonts and favicon.**
- **Frontend security headers.** CSP, HSTS, X-Frame-Options.
- **Hermetic test split + CI.** Unit/integration test split and a Forgejo Actions CI pipeline.

## [0.5.0] — 2026-07-12

Production readiness + operational hardening: a **gated production line** on
`email-ops.unicorncommander.ai`, **off-device backups**, proven **archive-and-purge
durability**, and the **connected-account cleaning** path diagnosed and fixed.

### Added
- **Production stack (gated).** `email-ops.unicorncommander.ai` stood up as project
  `email-ops-prod` (own Postgres, engine, backend, frontend; own Garage prod bucket
  + scoped key; dedicated `uc-customers` Keycloak realm). Launch is gated —
  `UC_ENTITLEMENT_MODE=enforce` + empty access list — so nobody is in without an
  out-of-band grant. RLS verified enforcing (21 FORCE tables, app role reads 0
  tenant rows). Flip steps in `infrastructure/PROD-FLIP-RUNBOOK.md`.
- **Off-device backups.** `scripts/backup.sh <internal|prod>` (logical `pg_dump` as
  the owner role, `pg_restore --list`-verified, 14-day rotation) and
  `scripts/james-backup.sh` (the James mail store) now rsync nightly to **your-prod-host**
  over Tailscale — a genuinely different machine (the Garage "off-box" target runs
  on your-host itself). Cron 02:45 / 02:50 / 02:55.
- **Cleanup empty-state CTA.** The Cleanup page now shows an actionable **Connect**
  button routing to Accounts when no provider is linked (was dead text).

### Fixed
- **Brigade tokens must name a workspace (EO-BRIGADE-NOCLAIM-1, CLFT-1217A-326 item 2, proof GW-NOWS-PROOF-F419).** A token from a Brigade issuer (`BRIGADE_TRUSTED_ISSUERS`) that carries no workspace claim (`workspace_id`, else `tenant_id`) is now refused 403 with body error `brigade_token_missing_workspace` before any user lookup, user creation or workspace resolution, on every route (REST and `/mcp`), whatever `EMAIL_OPS_TENANCY_ENABLED` says: with the flag OFF such a token used to land in `DEFAULT_WORKSPACE_ID` with no membership check. A Brigade token WITH a claim acts only in the claimed workspace: a different requested workspace (REST path/header/query or the MCP tool argument `workspace_id`) is refused 403 even when the user is a member there, and a request that names none uses the claim, never `DEFAULT_WORKSPACE_ID` and never the caller's own default; membership in the claimed workspace is still checked. Keycloak user sessions (non-Brigade issuers) behave exactly as before, tenancy-off fallback included.
- **Archive verify fails cleanly.** `verify_archive` left the S3 download outside its
  try/except, so a missing/unreadable object raised a 500 instead of returning
  `{success:false}`. Backend already fails closed (purge needs `verified===true`), so
  never data-loss — but the engine now returns a clean result. Proven end-to-end
  against live Garage: create → verify → restore (byte-identical) → purge → gone.
- **Gmail connected-account token no longer dies after ~1 hour.** Connected-account
  cleaning uses **Keycloak-brokered** provider tokens; the `uchub` Google IdP was
  missing offline access, so its token expired hourly with no refresh (Microsoft had
  `offline_access` + `prompt=consent` and worked). Google IdP now carries
  `offlineAccess=true` + `prompt=consent`. **Google + Microsoft IdPs mirrored into
  the `uc-customers` realm** for prod parity (mail scopes + offline + store-token).

### Operator notes
- To activate Gmail cleaning: re-link Google at `/accounts` (Reconnect Google) to
  mint the durable token. Microsoft already works.
- Prod cleaning additionally needs the broker redirect URIs added to the Google
  (project `69011395859`) and Azure (app `77d288a0`) OAuth apps:
  `…/realms/uc-customers/broker/{google,microsoft}/endpoint`.
- Known gaps (not built): no first-class Help section; the in-app AgentChat cannot
  drive the UI (the `ui_*` command bus is MCP-only); no James/JMAP cleaning provider
  (only Gmail/M365 mailboxes are cleanable today).

## [0.4.0] — 2026-07-07

The **Agent Email Command Center** release: the `/mail` surface becomes a
streaming, chat-driven cockpit over the sovereign **Apache James** mailbox, with
a full command-center chrome and a world-class UI polish pass.

### Added
- **Streaming assistant chat** in the mail rail — engine SSE → backend proxy →
  browser, with live token streaming (`POST …/assistant/chat/stream`).
- **Chat can take actions, not just talk.** The assistant stages work into the
  agent-inbox approval queue straight from chat:
  - **Drafts** — `draft_reply` threads a reply onto the right conversation.
  - **Cleanup (native)** — "archive/trash these threads" stages a real JMAP move
    against your **own James inbox**, executed only on human approval
    (`Approve & run`). Trash/Delete cards are styled red; Archive is accent.
  - **Cleanup (external)** — the same flow for a connected Gmail / Microsoft
    account, or a graceful "connect an account" card when none is linked.
- **Command-center chrome across every page** — a far-left section icon-rail
  (Overview · Mail · Approvals · Agents · Mailboxes · Insights · Cleanup ·
  Accounts) that **expands to show titles** (`‹ MENU` toggle, persisted).
- **Slim folders rail** — collapsing the accounts+folders pane now leaves a
  56px avatar rail (one avatar per mailbox with an unread pip, the folder
  glyphs, and the approvals queue) instead of hiding the webmail entirely.

### Changed / polished (UI/UX pass)
- **HTML email bodies follow the app theme, not the OS.** The reader iframe's
  `color-scheme` is now pinned to the resolved app theme and re-renders on
  toggle — fixes white-on-black email bodies for OS-dark users who set the app
  to light, and stale token colours after a theme switch.
- **Consistent attention colour** — the pending-approvals badge is now warning
  (amber) everywhere, including the section rail (was accent/violet there).
- **Consistent keycaps** — one keycap style (5px radius, tabular `mono`) across
  the search hint, command palette, shortcuts help, and composer send hints.
- **Reader destructive tools** (Trash, Report spam) now show a danger hover.
- **A read mailbox shows `0`, not `—`** — `—` is reserved for an unknown count.
- Tabular figures on reader timestamps; lighter segment-control shadow;
  hover affordance on the expanded-message header; larger `?` help glyph;
  the search `⌘K` chip is now a real button that opens the palette; the
  Compose button carries an accessible name below `sm`; standardized
  disabled-button opacity.

### Notes
- Native cleanup reuses the `CLEANUP` agent-inbox kind with a `payload.native`
  discriminator — **no schema migration**.
- The autonomous inbound triage classifier stays **overlay-only**; only
  human-approved chat cleanup ever moves mail in James.

## [0.2.0] — 2026-06-06

Initial internal/dogfood release: SSO → session, external Gmail/M365 cleaner
(analyze/trash/archive/restore/organize), Garage archive vault with restore
round-trip, the EmailOpsPort MCP contract, and the your-host deploy bundle.
See `STATUS.md`.
