# EO-REBIND-1 receipt — bb93abc3

Inspected dispatcher main `13c27db0c84bfa4427a07c34f516a20e866f1494` before changes.
R1–R3 are implemented; the full batch is **blocked on R4 and the Claude read**.
`EMAIL_OPS_ALLOW_KEYCLOAK_REBIND` remains off unless explicitly enabled
(`backend/src/auth/auth.service.ts:1114`). Do not enable it on this receipt alone.

For the file:line references below, `MR` means
`backend/src/common/workspace/membership-revocation.ts`, and `Prune` means
`backend/src/common/workspace/bootstrap-membership-prune.ts`.
“Before” refers to dispatcher main; “after” refers to these commits.

| Item / commit | Before | After / outcome |
| --- | --- | --- |
| R1 `ac08dda` | `backend/src/auth/auth.service.ts:418` updated identity and propagated existing tombstones; rebind at `:472` lost the old key. MR`:230` only updated existing rows. | Auth`:418–435` re-keys every old-subject membership inside the link transaction, including REVOKED rows. A destination collision rolls back the link and all membership changes. |
| R2 `81df681` | Prune`:32` had no issue time; `:219–237` used the undo clock without person keys. | Prune`:168–191` records database issue time under locks before writing; `:238–263` restores only its exact stamp and checks all current keys. MR`:376–392` enforces this in SQL. Records without valid issue times are refused (`Prune:221`). |
| R2 millisecond boundary | MR`:190` and `docs/ops/customer-data-export-and-deletion.md:411` could preserve the same timestamp for a later removal. | MR`:193–195` and runbook`:413` advance an elapsed fence by at least 1 ms; future eventAt fences retain their value. This prevents undo from confusing a later removal with the prune. |
| R3 `461a1e9` | MR`:277–290` / `:315–349` already enforced strict temporal checks, but successful revives retained grants. | MR`:283–294`, `:305–324`, `:393` delete only the successfully revived membership's mailbox/agent grants in the same transaction. Workspace RLS context is set in `backend/src/workspaces/workspaces.service.ts:401`, `:776`, and Prune`:247`. |
| R4, no behavioral change | `backend/src/provisioning/member-removal.service.ts:404–408` already matches both linked subject and local User.id. Existing real-PG test `removed-member.removal.integration.spec.ts:469` verifies unlinked removal by local ID. | That fallback is already fixed and was retained. A distinct, unlinked Keycloak subject still has no trusted mapping to the local user. `backend/src/provisioning/workspace-provisioning.controller.ts:312–322` receives only subject/eventAt; the contract test at `backend/src/provisioning/workspace-provisioning.contract.spec.ts:1343–1350` treats email as an ignored extra. R4 needs an approved identity source/API contract. |

The R3 rule is source-independent: invitation.createdAt must be strictly later
than every known revocation for that person in the workspace. Equal, newer,
or unknown revocations refuse revival; admin re-add uses its database decision
time. Undo uses R2's exact prune stamp. Only the row actually revived loses its
retained grants; stale attempts and other members' grants are unchanged. This
also means successful prune undo requires grants to be explicitly assigned again.

Revocation sources inspected: MemberRemovalService uses MR`:173`/`:201` before
its grant deletion (`member-removal.service.ts:303–309` on main); identity linking
uses `carryRemovals` (MR`:230` on main); bootstrap prune uses `writeRevokedIfStatus`
(MR`:253` on main); the operator runbook writes its own SQL (`:411` on main).
Legacy NULL revocations remain closed. New tests cover prune, link propagation,
and runbook sources, with equal/unknown invitation refusals and successful
invitation/admin restores; prune undo is covered separately.

R4 identity rules: membership keys are `keycloakId ?? id`
(`backend/src/common/workspace/membership.service.ts:109`). Email linking requires
a verified identity-provider profile (`auth.service.ts:459–465` on main,
`:469–475` after). A raw DELETE email is not that evidence. Aaron must choose a
trusted subject-to-local-id/email mapping or approve a contract extension; the
implementation must then use it for both credential planning and locked removal.

R5/C4 is out of scope: on main, a late old eventAt still revokes a newer live
membership and stamps the latest of existing fence, eventAt, and database now
(MR`:173–190`). Events over five seconds ahead are rejected (MR`:124–128`). No
late-event ordering policy was added; the R2 elapsed-millisecond refinement is
explicit above.

Verification (all commands from `backend/`, no full Jest suite):

- `npm ci`; `npx prisma generate`; `DATABASE_URL=<scratch> npx prisma migrate deploy`: pass.
- PostgreSQL 16.15 from `pixeltable-pgserver`, run-owned `eo_rebind_bb93abc3`, Unix socket only, data/logs under `$TMPDIR`. Tests use the NOBYPASSRLS runtime role in UTC, America/Chicago, Asia/Tokyo. No live database or network endpoint was used.
- `npx jest --selectProjects integration --runInBand --runTestsByPath src/common/workspace/rebind-revive.integration.spec.ts`: **42 fail on main / 42 pass on head** (R1 9, R2 12, R3 21). Main replay temporarily substituted main production files and runbook, retained the regression spec, and restored head in `finally`. Logs: `$TMPDIR/eo-final-main.log`, `eo-final-head.log`.
- Same named-spec command also ran `src/auth/auth.service.identity.spec.ts` and `src/provisioning/removed-member.removal.integration.spec.ts`: 79 existing tests pass (115 total with the then-36 regression cases). Log: `eo-integration.log`. Runbook cases rerun after final SQL edit: `-t 'operator runbook'`, 3 pass (the old SQL-text assertion was updated to accept the monotonic expression), log `eo-runbook-final.log`.
- `npx jest --selectProjects unit --runInBand --runTestsByPath src/auth/auth.service.spec.ts src/workspaces/workspaces.service.spec.ts src/workspaces/workspaces.dual-membership.spec.ts src/workspaces/workspace-provisioning.service.spec.ts src/common/workspace/membership.service.spec.ts src/common/workspace/bootstrap-membership-prune.spec.ts`: 73 pass, log `eo-unit.log`.
- `npm run typecheck`: pass. ESLint on all changed production TS files and Prettier on changed specs/helper: pass. `npm run lint -- --no-fix`: 58 existing errors in CI's non-blocking lane, including test helpers excluded from its TS project; no changed production file errors. Log: `eo-lint.log`. `git diff --check`: pass.
- New integration spec registered at `backend/jest.config.js:20`. HTTP route specs were not run because this assignment forbids network calls in tests.

Independent non-author Codex read: **approved R1–R3**, no unresolved code findings;
its millisecond finding was fixed and regression-tested. Review did not independently
execute tests. Required Claude read attempted via CLI with tools disabled; it
returned `Not logged in · Please run /login`. Stopped without accessing credentials
or bypassing authentication. Claude read remains required before landing.
