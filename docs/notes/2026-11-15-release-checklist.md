# Email-Ops release checklist, 2026-11-15

Read-only note. Facts are from this clone at `8d553f6` (`origin/main`). The range is `git log --first-parent --since '2026-11-15 00:00' --until '2026-11-16 00:00' origin/main`. That log has 13 merges, `#121` through `#133`. `#134` (lane 16-0) is not among them, and `git log --all --grep='#134'` is empty. Nothing here was deployed. Routes below use the default prefix `api/v1` (`backend/src/main.ts:64`). The UI uses the same prefix unless `NEXT_PUBLIC_API_URL` is set (`frontend/lib/api.ts:10`).

## Merges, oldest first

| PR | UTC | SHA | What |
|----|-----|-----|------|
| #122 | 06:04 | eae4560 | Docs: main vs prod `e86eaf9` |
| #123 | 08:54 | 711b0f3 | Docs: first-pass review of #121 |
| #121 | 09:02 | 247ef78 | App contract closure (provisioning, removal plan, suspended sign-in) |
| #125 | 09:29 | 1bc999f | Member removal clears the stored Keycloak refresh token |
| #124 | 09:37 | 21bfc5c | Calendar lane 15b: durable `calendar_backend` |
| #126 | 10:41 | 1add901 | Calendar lane 15a: person-token exchange |
| #127 | 11:14 | 2b862a0 | Calendar lane 15c: core service and six MCP wrappers |
| #128 | 11:53 | 0592cf1 | Calendar lane 15e: human approval of calendar NOTICE drafts |
| #130 | 13:19 | 4b938d0 | `approveAgentInboxItem` takes one options object |
| #129 | 14:20 | 4dfb55f | Calendar lane 15d-0: core devices without a mailbox |
| #131 | 14:37 | 2651c77 | Calendar lane 15d: account calendar view |
| #132 | 16:21 | 2bdad0b | Calendar lane 15x-fix: real core HTTP paths |
| #133 | 16:34 | 8d553f6 | Calendar lane 15x-guard: pinned OpenAPI contract spec |

#122, #123, #121, #125, and #130 are outside the calendar train. The rest are one train. Lane 16-0 is absent.

## Outside the calendar train

### #122 Notes: main vs prod

User or agent: no runtime change. The note classifies `#113` through `#120` against prod `e86eaf9` (`docs/notes/2026-11-15-main-vs-prod.md:1-9`). It stops before today's merges.

Env and flags: none.

Migrations: none.

Frontend vs backend: docs only (`docs/notes/2026-11-15-main-vs-prod.md`).

Smoke: no HTTP route. The file is present and names prod `e86eaf9` (`docs/notes/2026-11-15-main-vs-prod.md:7-9`).

### #123 Review of #121

User or agent: no runtime change. The review was written against PR head `f9c3cd0`, before #121's later commits (`docs/reviews/2026-11-15-pr121-contract-closure-review.md:3`). Those later commits are on main: unknown provisioning POST fields are ignored (`backend/src/provisioning/workspace-provisioning.controller.ts:200-219`), and a Davis 404 on a device key counts as already revoked (`backend/src/provisioning/member-removal.service.ts:294-307`). The review's process-local `jti` store is still the code (`backend/src/provisioning/workspace-provisioning.auth.ts:72-76`).

Env and flags: none.

Migrations: none.

Frontend vs backend: docs only.

Smoke: no HTTP route. The review file is present (`docs/reviews/2026-11-15-pr121-contract-closure-review.md:1`).

### #121 App contract closure

User or agent: an Ops-Center caller can provision, read, patch, and remove a member only with a short-lived service JWT. A browser session does not pass that guard (`backend/src/provisioning/workspace-provisioning.auth.ts:111-114`). `GET /provisioning/workspaces` without `org_id` or `org_uuid` returns 404 (`backend/src/provisioning/workspace-provisioning.controller.ts:248-258`). `POST /provisioning/workspaces` checks known fields and drops unknown ones (`backend/src/provisioning/workspace-provisioning.controller.ts:205-219`). `DELETE /provisioning/workspaces/:workspaceId/members/:subject` returns 204 and revokes workspace-bound credentials even when the membership row is already gone (`backend/src/provisioning/workspace-provisioning.controller.ts:296-312`, `backend/src/provisioning/member-removal.service.ts:32-38`). An owner can preview that plan at `GET /workspaces/:workspaceId/members/:userKey/removal` (`backend/src/workspaces/workspaces.controller.ts:205-219`). Sign-in does not lift a SUSPENDED membership; a REVOKED membership can return to ACTIVE only from a fresh entitlement answer (`backend/src/workspaces/workspace-provisioning.service.ts:137-143`).

Env and flags: no new name. The surface reads existing flags.

- `PROVISIONING_ENABLED`: default false. Empty or any value other than `true`, `1`, `yes`, or `on` stays off (`backend/src/common/workspace/feature-flags.ts:13-16`, `backend/src/common/workspace/feature-flags.ts:69-70`). Off, or a secret shorter than 32 bytes, answers 404 on every provisioning route (`backend/src/provisioning/workspace-provisioning.auth.ts:46-67`).
- `PROVISIONING_SERVICE_JWT_SECRET`, else `OPS_CENTER_SERVICE_JWT_SECRET`, else `OPSCENTER_SERVICE_JWT_SECRET`: no default. Shorter than 32 bytes counts as unset (`backend/src/provisioning/workspace-provisioning.auth.ts:24-50`).
- `PROVISIONING_SERVICE_JWT_AUDIENCE`, else `OPS_CENTER_SERVICE_JWT_AUDIENCE`: default `email-ops` (`backend/src/provisioning/workspace-provisioning.auth.ts:140-144`).
- `PROVISIONING_SERVICE_JWT_ISSUER`, else `OPS_CENTER_SERVICE_JWT_ISSUER`: default `ops-center` (`backend/src/provisioning/workspace-provisioning.auth.ts:31`, `backend/src/provisioning/workspace-provisioning.auth.ts:145-149`).

Migrations: none.

Frontend vs backend: backend only. Files are under `backend/src/provisioning/` and `backend/src/workspaces/`.

Smoke: as a workspace owner, `GET /api/v1/workspaces/:workspaceId/members/:userKey/removal` returns 200 with `member`, `calendar_device_keys`, `approval_sessions`, and `personal_access_tokens` (`backend/src/workspaces/workspaces.controller.ts:207-210`). A non-owner receives 403 (`backend/src/workspaces/workspaces.controller.ts:212`). With `PROVISIONING_ENABLED` left at its default, `GET /api/v1/provisioning/workspaces` returns 404 (`backend/src/provisioning/workspace-provisioning.auth.ts:61-67`).

### #125 Refresh token cleared on member removal

User or agent: removing a person clears that person's stored Keycloak refresh token and then asks the realm to revoke it. The comment states this ends calendar and broker access from every workspace until the next sign-in (`backend/src/provisioning/member-removal.service.ts:67-68`). The clear is conditional inside the removal transaction (`backend/src/provisioning/member-removal.service.ts:196-219`). Realm revoke runs after commit; a realm failure leaves `revocation_pending` and does not undo the removal (`backend/src/provisioning/member-removal.service.ts:254-265`). The owner preview counts `refresh_token` as 0 or 1 (`backend/src/provisioning/member-removal.service.ts:111-121`). Logout still does not clear this token; that is #126.

Env and flags: none new. Revoke uses the existing Keycloak client settings listed in the calendar train. The revoke call itself times out at 5000 ms (`backend/src/auth/keycloak-broker.service.ts:504-511`).

Migrations: none.

Frontend vs backend: backend only (`backend/src/provisioning/member-removal.service.ts`, `backend/src/auth/keycloak-broker.service.ts`).

Smoke: `GET /api/v1/workspaces/:workspaceId/members/:userKey/removal` as owner includes `refresh_token` (`backend/src/provisioning/member-removal.service.ts:116-121`). `DELETE /api/v1/workspaces/:workspaceId/members/:userKey` by an admin, or by the member leaving, returns `{ removed: true }` (`backend/src/workspaces/workspaces.controller.ts:224-238`) and the service nulls `kcRefreshTokenEnc` before that return (`backend/src/provisioning/member-removal.service.ts:211-212`).

### #130 approveAgentInboxItem options object

User or agent: the public approve body is unchanged. Callers inside the process now pass one object (`note`, `trustRecipients`, `agentPrincipal`, `reviewerRole`, `factualCorrection`, `approvedBody`, `sendAt`, `confirmUnknownOutcome`, `calendarIncoming`) instead of positional arguments (`backend/src/email/email.service.ts:456-467`). Omitted `agentPrincipal` and `confirmUnknownOutcome` default to false (`backend/src/email/email.service.ts:3958-3976`). REST approve still posts the same route and fills that object (`backend/src/agent-inbox/agent-inbox.controller.ts:566-591`). MCP `approve_agent_inbox_item` still takes `item_id`, `note`, `body`, `trust_recipients`, and `factual_correction` (`backend/src/mcp/mcp.service.ts:893-916`).

Env and flags: none.

Migrations: none.

Frontend vs backend: backend only. No frontend file is in the merge.

Smoke: `POST /api/v1/workspaces/:workspaceId/agent-inbox/:id/approve` on a pending email still returns the updated inbox item and message (`backend/src/agent-inbox/agent-inbox.controller.ts:510-516`, `backend/src/agent-inbox/agent-inbox.controller.ts:587-596`).

## Calendar train

Lanes 15a (`#126`), 15b (`#124`), 15c (`#127`), 15d-0 (`#129`), 15d (`#131`), 15e (`#128`), 15x-fix (`#132`), and 15x-guard (`#133`) ship together. Lane 16-0 (`#134`) did not merge.

No workspace may be switched to `calendar_backend=core` until Calendar-Ops core is deployed for that ring and the contract spec (`backend/test/calendar-core-contract.spec.ts`) passes against its pinned `openapi.json`.

The pin is Calendar-Ops `core/openapi.json` at `dc4799c`, stored as `backend/test/fixtures/calendar-core-openapi.json` (`backend/test/calendar-core-contract.spec.ts:1`, `backend/test/calendar-core-contract.spec.ts:9-10`). The fixture names itself Calendar-Ops core version `0.1.0` (`backend/test/fixtures/calendar-core-openapi.json:2-5`). The spec never fetches the network (`backend/test/calendar-core-contract.spec.ts:9`).

The process will still accept a switch when the operator flag is the exact string `enabled` and the caller is the workspace owner (`backend/src/workspaces/workspaces.service.ts:164-166`, `backend/src/workspaces/workspaces.service.ts:550-551`). That code check is not a check that core is deployed. Leave `CALENDAR_BACKEND_OPERATOR_SWITCH` unset until the sentence above is true. Unset is off.

Until a switch, every workspace stays on `legacy`, which is the column default (`backend/prisma/schema.prisma:430-432`, `backend/prisma/migrations/20261115000000_calendar_backend/migration.sql:1-6`). Legacy calendar reads and writes keep using Davis CalDAV.

### Migration for the whole train

One migration, from #124 (15b): `backend/prisma/migrations/20261115000000_calendar_backend/migration.sql`.

It adds `workspaces.calendarBackend TEXT NOT NULL DEFAULT 'legacy'` and a check that the value is `legacy` or `core` (`backend/prisma/migrations/20261115000000_calendar_backend/migration.sql:5-10`).

Apply it before the new backend serves traffic. The calendar page reads the column through settings (`frontend/app/calendar/page.tsx:287-295`, `backend/src/workspaces/workspaces.service.ts:149-154`). Calendar list, event, and device routes read it before choosing Davis or core (`backend/src/calendar/calendar.service.ts:163-176`, `backend/src/calendar/calendar-devices.controller.ts:71-75`).

Every other PR on 2026-11-15, including the rest of this train: migrations none.

### Env vars and flags, name and default

New on this train:

- `CALENDAR_BACKEND_OPERATOR_SWITCH`: no default and not in `backend/.env.example`. The switch is on only when the value is exactly `enabled` (`backend/src/workspaces/workspaces.service.ts:550-551`). Introduced by #124.
- `CALENDAR_CORE_URL`: no default and not in `backend/.env.example`. Core HTTP runs only when the value is an `https://` URL. Otherwise the client answers 503 `calendar_identity_unavailable` (`backend/src/calendar/core.client.ts:65-77`). Introduced by #126. The core HTTP abort timeout is 5000 ms in code, not an env var (`backend/src/calendar/core.client.ts:135`).

Workspace setting, not an env var:

- `calendar_backend`: stored column default `legacy`. Wire values are `legacy` and `core` (`backend/src/workspaces/workspaces.service.ts:62-63`, `backend/prisma/schema.prisma:432`).

Calendar settings already in the tree, still read by the legacy path:

- `DAVIS_CALDAV_URL`: default `https://calendar.unicorncommander.ai/dav` (`backend/src/calendar/caldav.client.ts:10`, `backend/src/calendar/caldav.client.ts:115`). Example value matches (`backend/.env.example:122`).
- `DAVIS_CALDAV_TIMEOUT_MS`: default `10000`, clamped to 1000..30000 (`backend/src/calendar/caldav.client.ts:116-118`).
- `CALENDAR_SERVER_URL`: falls through to `DAVIS_CALDAV_URL`, then to `https://calendar.unicorncommander.ai/dav` (`backend/src/calendar/calendar-devices.service.ts:16-17`, `backend/src/calendar/calendar-devices.service.ts:53-61`). Example sets the same URL (`backend/.env.example:123`).
- `CALENDAR_BRIDGE_URL`: default empty. Empty URL or empty token leaves the bridge disconnected (`backend/src/calendar/calendar-bridge.client.ts:44-54`). Example is empty (`backend/.env.example:124`).
- `CALENDAR_BRIDGE_TOKEN`: default empty, same fail-closed pair (`backend/src/calendar/calendar-bridge.client.ts:45-54`). Example is empty (`backend/.env.example:125`).
- `CALENDAR_BRIDGE_TIMEOUT_MS`: default `5000`, clamped to 500..10000 (`backend/src/calendar/calendar-bridge.client.ts:47-49`). Example is `5000` (`backend/.env.example:127`).

Display zone, not an env var: `DEFAULT_CALENDAR_TIMEZONE` is `America/New_York` (`backend/src/calendar/calendar.types.ts:1`).

Identity settings the core path reads. These names predate the train. `calendarConfiguration()` returns null unless issuer, client id, and client secret are all set and the issuer is `https` with a `/realms/` path (`backend/src/auth/keycloak-broker.service.ts:217-236`). A null configuration makes a core call 503 (`backend/src/calendar/core.client.ts:64-77`).

- `KEYCLOAK_URL`: no code default. Example `https://auth.unicorncommander.ai` (`backend/src/auth/keycloak-broker.service.ts:407-413`, `backend/.env.example:55`).
- `KEYCLOAK_REALM`: default `uchub` (`backend/src/auth/keycloak-broker.service.ts:409`, `backend/.env.example:56`).
- `KEYCLOAK_CLIENT_ID`: no code default. Example `email-ops` (`backend/src/auth/keycloak-broker.service.ts:416-418`, `backend/.env.example:57`).
- `KEYCLOAK_CLIENT_SECRET`: no code default (`backend/src/auth/keycloak-broker.service.ts:421-423`).
- `KEYCLOAK_TIMEOUT_MS`: default 10000 when unset or not a positive number (`backend/src/auth/keycloak-broker.service.ts:426-429`). Calendar refresh and token exchange use a separate 5000 ms limit (`backend/src/auth/keycloak-broker.service.ts:245`, `backend/src/auth/keycloak-broker.service.ts:355`).

Check-script input only, not read by the server: `CALENDAR_MIGRATION_DATABASE_URL` and `TEST_DATABASE_URL` must be set before `scripts/check-calendar-core.sh` will run integration specs (`scripts/check-calendar-core.sh:40-47`).

### #126 lane 15a, person-token exchange

User or agent: no new screen. A later core call refreshes the stored person token and exchanges it for an access token whose audience is `calendar-ops` and whose scope is `calendar:read`, `calendar:write`, or `calendar:devices` (`backend/src/auth/keycloak-broker.service.ts:320-351`). The bearer is kept on the incoming request and dropped when the response finishes (`backend/src/calendar/core.client.ts:50-51`, `backend/src/calendar/core.client.ts:88-92`). `POST /auth/logout` clears the `access_token` cookie and the approval-session cookie and leaves the stored refresh token in place (`backend/src/auth/auth.controller.ts:87-98`). That stored token is what #125 clears on removal.

Env and flags: adds `CALENDAR_CORE_URL` (see the table). No other new name.

Migrations: none.

Frontend vs backend: backend only, plus `scripts/check-calendar-core.sh`.

Smoke: `POST /api/v1/auth/logout` returns `{ ok: true }` and the handler only clears cookies (`backend/src/auth/auth.controller.ts:87-98`).

### #124 lane 15b, durable workspace backend

User or agent: any active member can read `calendar_backend` (`backend/src/workspaces/workspaces.service.ts:143-154`). Changing it returns 403 with "The calendar backend is changed by the operator during cutover." unless the operator switch is `enabled` and the caller is OWNER (`backend/src/workspaces/workspaces.service.ts:157-166`, `backend/src/workspaces/workspaces.controller.ts:162`). A value other than `legacy` or `core` is 400 (`backend/src/workspaces/workspaces.service.ts:543-547`).

Env and flags: adds `CALENDAR_BACKEND_OPERATOR_SWITCH` (see the table).

Migrations: `backend/prisma/migrations/20261115000000_calendar_backend/migration.sql`.

Frontend vs backend: backend only.

Smoke: `GET /api/v1/workspaces/:workspaceId/settings` as a member returns `{ "calendar_backend": "legacy" }` on a workspace that has not been switched (`backend/src/workspaces/workspaces.controller.ts:148-154`, `backend/prisma/schema.prisma:432`). `PATCH /api/v1/workspaces/:workspaceId/settings` with `{ "calendar_backend": "core" }` returns 403 while the operator switch is unset (`backend/src/workspaces/workspaces.controller.ts:157-170`, `backend/src/workspaces/workspaces.service.ts:550-551`).

### #127 lane 15c, core service and six MCP wrappers

User or agent: on `legacy`, the six MCP tools still talk to Davis. The tools are `list_calendars`, `list_events`, `find_free_time`, `create_event`, `update_event`, and `cancel_event` (`backend/src/mcp/mcp.service.ts:1687-1806`). On `core`, an agent principal (PAT or federation actor, `backend/src/approvals/human-approval.ts:19-23`) is refused for those reads with 403 `calendar_core_person_only` (`backend/src/calendar/calendar.tools.ts:217-228`, `backend/src/calendar/calendar.service.ts:132-139`). On `core`, `create_event`, `update_event`, and `cancel_event` stage a NOTICE draft. `approved=true` from an agent is 403 `calendar_core_approval_required` and does not write (`backend/src/calendar/calendar.tools.ts:100-133`). On `legacy`, `approved=true` still writes when the caller has `agent-inbox:approve` (`backend/src/calendar/calendar.tools.ts:121-126`).

Env and flags: none new. Uses `CALENDAR_CORE_URL` and `calendar_backend` from the table.

Migrations: none.

Frontend vs backend: backend only (`backend/src/calendar/calendar.service.ts`, `backend/src/calendar/calendar.tools.ts`, `backend/src/calendar/core.client.ts`, `backend/src/mcp/mcp.service.ts`).

Smoke: with settings still `legacy`, `GET /api/v1/workspaces/:workspaceId/calendar/calendars?mailbox_id=:mailboxId` returns `{ items, count }` from the Davis mailbox (`backend/src/calendar/calendar.controller.ts:92-105`, `backend/src/calendar/calendar.service.ts:303-315`).

### #129 lane 15d-0, devices on core without a mailbox

User or agent: a PAT or federation actor receives 403 "A human login is required to manage calendar device keys." before the backend is chosen (`backend/src/calendar/calendar-devices.controller.ts:42-48`, `backend/src/calendar/calendar-devices.controller.ts:69`). On `legacy`, list and create still require `mailboxId` and return 400 when it is missing (`backend/src/calendar/calendar-devices.controller.ts:37-39`, `backend/src/calendar/calendar-devices.controller.ts:71-75`). On `core`, list and enroll call core with no mailbox (`backend/src/calendar/calendar-devices.controller.ts:71-96`). Typed upstream errors are `maintenance` and `feed_busy` (503, `maintenance` may set `Retry-After`) and `request_in_progress` (409) (`backend/src/calendar/core.client.ts:31-37`, `backend/src/calendar/core.client.ts:165-174`). `CalendarService.calendarFeed` and `setDefaultCalendar` exist (`backend/src/calendar/calendar.service.ts:199-217`). No Email-Ops controller route calls them.

Env and flags: none new.

Migrations: none.

Frontend vs backend: backend only.

Smoke: as a human on a `legacy` workspace, `GET /api/v1/workspaces/:workspaceId/calendar/devices` without `mailboxId` returns 400 "mailboxId is required." (`backend/src/calendar/calendar-devices.controller.ts:37-38`, `backend/src/calendar/calendar-devices.controller.ts:71-75`). The same GET with a PAT returns 403 (`backend/src/calendar/calendar-devices.controller.ts:42-48`).

### #131 lane 15d, account calendar view

User or agent: `/calendar` reads settings and, while the value is `legacy`, keeps the mailbox calendar (`frontend/app/calendar/page.tsx:287-295`). When the value is `core`, it renders `CalendarCoreView`, which lists calendars and events through the Email-Ops calendar routes with no mailbox picker (`frontend/components/calendar/CalendarCoreView.tsx:68-111`, `frontend/lib/calendarApi.ts:33-38`). A 503 `maintenance` shows a read-only banner and may include `Retry-After`. A 503 `feed_busy` keeps the last loaded events. A 409 `request_in_progress` on save retries twice, then asks the person to refresh (`frontend/components/calendar/CalendarCoreView.tsx:51-57`, `frontend/components/calendar/CalendarCoreView.tsx:134-151`, `frontend/components/calendar/CalendarCoreView.tsx:195-196`). The devices panel on that view omits `mailboxId` (`frontend/components/calendar/CalendarDevicesPanel.tsx:61-69`, `frontend/components/calendar/CalendarCoreView.tsx:210`).

Env and flags: none new. The page only branches on the settings value.

Migrations: none.

Frontend vs backend: both. Frontend is `frontend/app/calendar/page.tsx`, `frontend/components/calendar/CalendarCoreView.tsx`, `frontend/components/calendar/CalendarDevicesPanel.tsx`, and `frontend/lib/calendarApi.ts`. Backend passes the HTTP request into the core service (`backend/src/calendar/calendar.controller.ts:92-105`). `scripts/check-calendar-view.sh` runs the frontend component tests offline (`scripts/check-calendar-view.sh:4-14`).

Smoke: open `/calendar` on a workspace whose `GET /api/v1/workspaces/:workspaceId/settings` is `legacy`. The page stays on the mailbox calendar (`frontend/app/calendar/page.tsx:295`). It does not show the core heading "Your signed-in calendar account" (`frontend/components/calendar/CalendarCoreView.tsx:192`).

### #128 lane 15e, human approval of calendar NOTICE drafts

User or agent: approving a calendar NOTICE draft from an agent principal (PAT or federation) throws 403 "Only a fresh verified human session may approve a calendar notice." The draft stays pending because the throw happens before the APPROVED write (`backend/src/email/email.service.ts:4532-4536`, `backend/src/approvals/human-approval.ts:19-23`). A human browser session on `legacy` still applies the draft through Davis (`backend/src/email/email.service.ts:4689-4690`). A human browser session on `core` applies create, update, or cancel through core, using that request's `access_token` cookie (`backend/src/agent-inbox/agent-inbox.controller.ts:569-586`, `backend/src/email/email.service.ts:4694-4735`). A non-calendar NOTICE is still acknowledged in place (`backend/src/email/email.service.ts:4054-4071`). The merge also committed an agent report at `REPORT.md`. That file is not a product surface.

Env and flags: none new.

Migrations: none.

Frontend vs backend: backend only, plus `REPORT.md`.

Smoke: `POST /api/v1/workspaces/:workspaceId/agent-inbox/:id/approve` on a calendar NOTICE, with a PAT or federation credential, returns 403 (`backend/src/email/email.service.ts:4532-4536`, `backend/src/agent-inbox/agent-inbox.controller.ts:567-568`).

### #132 lane 15x-fix, real core HTTP contract

User or agent: no new Email-Ops route. When a workspace is `core`, Email-Ops calls Calendar-Ops at these paths on `CALENDAR_CORE_URL`: `GET /v1/calendars`, `GET /v1/calendars/{id}/events`, `GET /v1/calendars/{id}/occurrences`, `POST /v1/free-slots`, `POST /v1/busy-query`, `POST /v1/calendars/{id}/events`, `PATCH` and `DELETE /v1/calendars/{id}/events/{eventId}` (occurrence ids add `recurrence_key`), `GET` and `POST /v1/device-passwords`, `DELETE /v1/device-passwords/{id}`, `GET /v1/feed-links`, `GET /v1/me`, `PUT /v1/me/default-calendar` (`backend/src/calendar/core.client.ts:221-424`, `backend/src/calendar/calendar.service.ts:228-231`, `backend/src/calendar/calendar.service.ts:393-403`, `backend/src/calendar/core.client.ts:579-586`). Requests send `Authorization`, `X-Workspace-Id`, and `Idempotency-Key` on writes (`backend/src/calendar/core.client.ts:140-151`). A `legacy` workspace does not call these paths (`backend/src/calendar/calendar.service.ts:309-315`).

Env and flags: none new. Still requires `CALENDAR_CORE_URL` before any of those calls succeed.

Migrations: none.

Frontend vs backend: backend only.

Smoke: on a `legacy` workspace, `GET /api/v1/workspaces/:workspaceId/calendar/events?mailbox_id=:mailboxId&calendar_id=:calendarId&start=:iso&end=:iso` returns `{ items, count }` from Davis (`backend/src/calendar/calendar.controller.ts:108-121`, `backend/src/calendar/calendar.service.ts:318-325`).

### #133 lane 15x-guard, contract spec

User or agent: no runtime change. The spec asserts the client paths above against the pinned fixture, including `GET /v1/calendars` and `POST /v1/busy-query` (`backend/test/calendar-core-contract.spec.ts:171`, `backend/test/calendar-core-contract.spec.ts:408-426`). It is part of the hermetic unit project (`backend/jest.config.js:69-73`).

Env and flags: none.

Migrations: none.

Frontend vs backend: tests only (`backend/test/calendar-core-contract.spec.ts`, `backend/test/fixtures/calendar-core-openapi.json`).

Smoke: no new HTTP route. `npm --prefix backend run test:unit -- --runTestsByPath test/calendar-core-contract.spec.ts` is the check, and it must pass against `backend/test/fixtures/calendar-core-openapi.json` with no network (`backend/test/calendar-core-contract.spec.ts:9-10`).

### #134 lane 16-0

Not merged. No user change, no flag, no migration, no route.

## Release order

1. Apply `backend/prisma/migrations/20261115000000_calendar_backend/migration.sql` before the new backend process.
2. Leave `CALENDAR_BACKEND_OPERATOR_SWITCH` unset and `CALENDAR_CORE_URL` unset.
3. Confirm `GET /api/v1/workspaces/:workspaceId/settings` is `legacy`, then open `/calendar` and confirm the mailbox calendar.
4. Do not PATCH `calendar_backend` to `core` until Calendar-Ops core is deployed for that ring and `backend/test/calendar-core-contract.spec.ts` passes against the pinned `backend/test/fixtures/calendar-core-openapi.json`.
