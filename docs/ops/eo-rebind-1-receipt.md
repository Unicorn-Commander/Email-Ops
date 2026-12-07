# EO-REBIND-1 receipt — bb93abc3

## Round 3 — P1 prune undo provenance

Review base: `06fd3f3`. The accompanying `EO-REBIND-1 R2 P1` commit fixes
the remaining prune race; F1/F2 and the earlier R2/R3 changes are retained.

- Before: `backend/src/common/workspace/bootstrap-membership-prune.ts:174–189`
  discarded the locked rows, recorded the stale candidate scan, and ignored
  the conditional write result. A concurrent removal at the recorded millisecond
  could therefore be restored by undo even though prune changed nothing.
- After: the same file at `:175–203` reads status/default/role under row locks,
  skips missing or already-revoked rows, and collects only successful writes.
  At `:205–218` it persists exactly that collection before transaction commit;
  a record-write failure rolls back every prune update. Skips appear in `kept`
  with an explicit reason and never in `revoke` or the undo record.
- Real-PG regressions at `rebind-revive.integration.spec.ts:309–401` force an
  overlapping removal behind the user lock, pin only the prune decision to the
  removal's database millisecond, and verify undo leaves it REVOKED. They also
  verify a concurrent ACTIVE-to-SUSPENDED/default change is recorded accurately
  and a record-writer failure rolls back both ACTIVE and SUSPENDED fixtures.
  Existing R2/R3 cases retain normal prune/undo round-trip coverage.
- Unit regression at `bootstrap-membership-prune.spec.ts:303` verifies an explicit
  failed conditional write is reported as skipped and absent from the record.
- Red on unchanged `06fd3f3` production code: **6 failed, 3 passed** focused P1
  cases; undo incorrectly restored the removed row in UTC, Chicago, and Tokyo.
  Green: **9/9 passed**. Logs: `$TMPDIR/bb93-r3-{red,green}.log`.

Verification uses PostgreSQL 16 in the run-owned `eo_rebind_bb93abc3_r3` database,
Unix socket only, with the `email_ops_app` NOBYPASSRLS runtime role. Data and logs
are under `$TMPDIR`; a short `/tmp` symlink avoids the Unix socket path limit.
No new spec registration is needed: `backend/jest.config.js:20` already lists it.

Commands from `backend/` (scratch `TEST_DATABASE_URL` set, no network calls in tests):

- `npx jest --selectProjects integration --runInBand --runTestsByPath src/common/workspace/rebind-revive.integration.spec.ts`: **69/69 pass three consecutive times** (`$TMPDIR/bb93-r3-rebind-{1,2,3}.log`). Each run in EACH zone (UTC, Chicago, Tokyo): **1,000 later allowed, 0 later refused, 1,000 same-ms refused, 0 future stamps**.
- Same integration command for `src/provisioning/removed-member.removal.integration.spec.ts`: **58/58 pass** (`bb93-r3-removal.log`).
- `npx jest --selectProjects unit --runInBand --runTestsByPath src/common/workspace/bootstrap-membership-prune.spec.ts`: **10/10 pass** (`bb93-r3-unit.log`).
- `npm ci`, `npx prisma generate`, scratch `npx prisma migrate deploy`, `npx tsc --noEmit -p tsconfig.json`: pass. ESLint on both changed production files and Prettier on both changed specs: pass. `git diff --check`: pass.
- `npm run lint -- --no-fix`: **58 existing errors**, none in changed files (`bb93-r3-lint.log`); CI marks this lane non-blocking. No full Jest suite was run.

Current-main update remains blocked: `git fetch origin main` failed because Git
could not read a username. No credentials/configuration were changed or alternate
access attempted. The available `main`/`origin/main` remain `13c27db`, an ancestor
of this branch. Dispatcher must update onto current main and preserve #201 if
merged, then rerun checks. The earlier R4 identity decision and R5/C4 receipt
remain applicable; this round changes neither the rebind flag nor those contracts.

## Round 2 — F1 / F2 send-back

Review base: `3e8c929`. F1 is fixed in `c097840`; F2 is the accompanying
`EO-REBIND-1 R2 F2: truncate removal and revival clocks` commit.
The earlier receipt below is historical; its R1 approval was superseded by
this send-back. R2 provenance/locking and R3 grant cleanup are retained.

| Finding | Before (review base) | After |
| --- | --- | --- |
| F1 / R1 | `backend/src/auth/auth.service.ts:425` picked one subject and excluded the local id. | `auth.service.ts:426–432` moves every locked source key except the destination in one UPDATE inside the identity transaction. Runtime-role tests at `backend/src/common/workspace/rebind-revive.integration.spec.ts:114–179` check unlinked and mixed-key users, ACTIVE/REVOKED status, exact stamp/role/default preservation, and complete collision rollback. |
| F2 / clock | MR`:45` used a raw UTC clock; MR`:338` returned microseconds; MR`:376` rounded the decision via timestamp(3). Runbook`:413–416` rounded writes. | MR`:48` floors the database UTC clock with `date_trunc('milliseconds', ...)`; all clock writes and `readDbNow` share it. MR`:220`, `:246`, `:273` preserve/truncate propagated and prune stamps. Prune`:181` directly records the millisecond DB reading. MR`:379` truncates decision inputs and retains strict `<`. Runbook`:414–417` uses the same floor for UPDATE and INSERT. |

The explicit R2 `+ 1 millisecond` advancement on a repeated removal is retained,
as requested, to distinguish it from the prune being undone. This logical
provenance fence and future control-plane eventAt fences are intentional; F2
removes accidental future stamps from rounding the database clock. Propagation
preserves existing fences, including unknown NULL stamps.

Regression evidence (PostgreSQL 16, Unix socket only, private database
`eo_rebind_bb93abc3_r2`; runtime role `email_ops_app`, NOBYPASSRLS):

- F1: **12 fail on `3e8c929`**, then **12 pass** with the fix. The focused F1/R1/link-grant run passed 27 tests (`bb93-f1-red.log`, `bb93-f1-green.log`).
- F2: **6 fail** with unchanged review-base clock code/runbook (on the F1-only tree). Per 1,000 trials: UTC 393 later refusals / 452 future stamps; Chicago 426 / 465; Tokyo 401 / 453. All 1,000 same-millisecond attempts per zone were refused. Deterministic `.000999` clock coverage also failed (`bb93-f2-red.log`).
- The F2 loop executes the runbook UPDATE, observes the actual DB clock, waits for a later actual millisecond, and uses `readDbNow` plus the production admin-readd `reviveAt`. It does not wait on a potentially rounded stored stamp. Boundary coverage also refuses a decision at `.000999` and allows `.001`.
- `npx jest --selectProjects integration --runInBand --runTestsByPath src/common/workspace/rebind-revive.integration.spec.ts`: **60/60 pass, three consecutive runs**. In EACH run and EACH zone (UTC, Chicago, Tokyo): **1,000 later allowed, 0 later refused, 1,000 same-ms refused, 0 future stamps**. Logs: `$TMPDIR/bb93-rebind-{1,2,3}.log`.
- Same Jest command for `src/provisioning/removed-member.removal.integration.spec.ts src/auth/auth.service.identity.spec.ts`: **79/79 pass**, `$TMPDIR/bb93-existing.log`.
- Six named unit specs listed in the earlier receipt: **73/73 pass**, `$TMPDIR/bb93-unit.log`. Updated their SQL expectations/fake clock to the new precision.
- `npm ci`, `npx prisma generate`, scratch `prisma migrate deploy`, `npx tsc --noEmit -p tsconfig.json`: pass. Changed-production ESLint and changed-spec/helper Prettier: pass. `npm run lint -- --no-fix`: existing non-blocking backlog (58 errors); `git diff --check`: pass.
- No new spec registration needed: all new tests extend the already registered rebind spec (`backend/jest.config.js:20`). No full Jest suite or network calls in tests.

**Main update blocked:** `git fetch origin main` failed because Git could not
read a username. Stopped without touching credentials/configuration or trying
another access path. The dispatcher's existing `origin/main` is `13c27db`,
already an ancestor; it contains no EO-RLS-1a merge. The dispatcher must fetch
and update onto current main, preserving both lanes if #201 merged, then rerun
the named checks. Current remote main and #201 status could not be verified.
R4's trusted identity mapping decision and R5/C4 behavior remain as documented
below. The rebind flag remains default OFF. Fresh required reviews and main
integration remain dispatcher work; this receipt does not authorize enablement.

## Earlier round — historical receipt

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
