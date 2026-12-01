# Task 41f70a0b (corporal-qwen) - Email-Ops 5 low-risk P3s, audit 55db1b68

Base main fec1926, branch agent/corporal-qwen/41f70a0b, 4 code commits + this
report (git add -f: .gitignore:16 lists /REPORT.md, but the task requires it
committed). No auth/PAT/tenancy/money/mail-send/migration/deploy file touched.
EO-168-G-3 (256369a). TRUE on main: inbound-watcher.service.ts:496-499 leased
draftRetryAt only; draftAttempts written only after runDraft (:511-513), so a
crash/kill during runDraft never counted the attempt. The lease updateMany now
also writes draftAttempts { increment: 1 } (where clause unchanged); the
settled record reuses row.draftAttempts + 1, no second increment. Spec: fake
findMany copies rows like Prisma; new test fails on base, passes on fix.
Unit: Tests: 2592 passed (185 suites). Inbound integration specs vs real
Postgres (pgserver PG16, unix socket, scratch db emailops_iw_41f70a0b): 14 passed.

EO-168-G-4 (8557105, last code commit). TRUE: prettier --check fails on
fec1926's inbound-watcher.service.ts. Ran repo prettier --write on that ONE
file; diff formatting only. npx prettier --check on it now passes.
EO-168-G-2 - Left for Kit (no change). failedAt stamped at
inbound-watcher.service.ts:208, read nowhere. grep inboundProcessedMessage:
only the watcher + specs; grep inbound in controllers: mail-rules CRUD +
twilio webhook only. email-health (email-health.controller.ts:23-38) is
workspace-scoped send/queue health, no inbound data. NO inbound status/health/
metrics surface for a mailbox exists.
ERR-EO-5 (0076d84). TRUE: frontend/lib/api.ts:111-122 returned any 5xx body
verbatim. errorDetails takes status; >=500 with no string code -> caller
fallback (code kept when present); 4xx unchanged; 5 call sites pass res.status.
New lib/apiError.test.ts (node:test, in test:components): uncoded 500 ->
fallback, coded 500 -> message+code, 400 -> verbatim. test:components:
# tests 63, # pass 63, # fail 0; tsc --noEmit clean; next build EXIT=0.
EO-165-P3(b) (a414947, test-only). TRUE: agents.controller.spec.ts:147-156
mocked the gate. One new test wires the REAL ProvisioningPolicyService +
decideProvision through the REAL AgentsService over a fake tx (the
mcp.tools.provision-agent.spec.ts pattern): MEMBER create under
agentCreateMode=MANAGER -> 403, tx.agent.create never called. -t EO-165-P3: 1
passed. Backend npx tsc --noEmit clean.

For Aaron/Kit: item 3 needs a decision where a failed-inbound count lives (new
endpoint vs the workspace email-health report); no surface fit "same response
shape plus one field".
