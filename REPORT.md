# Task ac016cdb report

Preflight
- Base: `2b862a09` (`git log -1 --oneline`).
- The 15a, 15b, and 15c calendar core client, backend switch, service, and
  MCP wrapper changes are present on this base.
- `backend/jest.config.js` uses `*.spec.ts`; integration paths are relative to
  `backend/src` and are explicitly enumerated.
- `.forgejo/workflows/ci.yml` uses TCP `TEST_DATABASE_URL`, runs `npx prisma
  migrate deploy`, then the integration project against PostgreSQL.
- The current NOTICE approval called `applyCalendarDraft` without the incoming
  request, so the core cookie exchange could not receive the human session.

Preflight commands
- `git status --short --branch`
- `git log -1 --oneline`
- `sed -n '1,240p' backend/jest.config.js`
- `sed -n '1,280p' .forgejo/workflows/ci.yml`
- `rg -n "stageCalendarAction|applyCalendarDraft|approveAgentInboxItem" backend/src`

What changed
- Pending.

Verification
- Pending.

Left and why
- Pending.

Aaron must decide
- Pending.
