# Task ac016cdb report

Preflight
- Base `2b862a09`; 15a-15c calendar core changes are present.
- Jest uses `*.spec.ts`; integration paths are relative to `backend/src`.
- CI uses TCP `TEST_DATABASE_URL`, migrates, then runs PostgreSQL integration.
- NOTICE approval called `applyCalendarDraft` without the incoming request.

Preflight commands
- `git status --short --branch`; `git log -1 --oneline`
- `sed -n '1,240p' backend/jest.config.js`
- `sed -n '1,280p' .forgejo/workflows/ci.yml`
- `rg -n "stageCalendarAction|applyCalendarDraft|approveAgentInboxItem" backend/src`

What changed
- `c56a4b6` preflight report; `a38c711` implementation and tests.
- Approval forwards the current `access_token` cookie to core; agent NOTICE
  approval is denied; application precedes APPROVED persistence.
- Create, update, and cancel preserve draft `request_id`, target, grant, and ETag.
  Existing email and cleanup approval contracts remain unchanged.

Verification
- `npm ci`; Prisma generate; typecheck: passed.
- `npm run lint`: nonblocking failure, 44 pre-existing errors; unrelated fixes reverted.
- Unit aggregate: passed, 145 suites / 1,669 tests. New unit: 9/9.
- Targeted regressions: 65/65. Integration path discovery: passed.
- `git diff --check`: passed.
- `bash scripts/check-calendar-core.sh --offline`: unit/calendar checks passed,
  then exited 2 because scratch URLs are unset and its guard requires Unix-socket
  `host=` URLs, contrary to the lane TCP `TEST_DATABASE_URL` contract.

Left and why
- PostgreSQL migration/integration was not run. No explicit scratch URL exists;
  no live or fallback database was inherited.

Aaron must decide
- Provide the scratch TCP DB URL, or amend the stale offline guard for CI TCP URLs.
