# Email-Ops: what is on main but not on prod e86eaf9 (2026-11-15)

Read-only note, classified. Sources: git only. Facts from the repo; nothing deployed.

## Baseline check

- Last known prod release: `e86eaf9` (PR #112, docs release notes, merged 2026-11-12).
- `e86eaf9` IS present in repo history (`e86eaf95e98ae60d51d7b9ba862e4ab1823c39f1`). Proceeding.
- Range: `git log --first-parent e86eaf9..origin/main` gives 8 merged PRs.
- Total range diff: `git diff --stat e86eaf9 origin/main` = 53 files, +2880 / -405.

## Merged PRs since e86eaf9 (oldest first)

| PR | Title (short) | Files | Class |
|----|---------------|-------|-------|
| #113 | EO REVIEW: release range 6258239..main (#81-#112) before dogfood+prod | 1 | (6) docs only: `docs/reviews/2026-11-12-eo-release-review.md` |
| #114 | EO tests: NOTICE payload ids cannot cross workspaces (security) | 1 | (6) tests only: `backend/src/email/email.notice-cross-workspace.spec.ts` |
| #115 | EO tests: agent-inbox approve/reject authz (security) | 2 | (6) tests only: `agent-inbox.approve-authz.spec.ts`, `agent-inbox.authorization.integration.spec.ts` |
| #116 | EO FIX (codex-sol): send recovery: stable Message-ID, unknown outcome, stranded claims, scheduled retry | 20 | (1) + (2) |
| #117 | Research: can the Google scope drop from mail.google.com to gmail.modify? | 1 | (6) docs only: `docs/design/2026-11-14-google-scope-minimum.md` |
| #118 | Feature: schedule a send from compose and from approval | 18 | (2), frontend heavy |
| #119 | Gmail cleanup becomes TRASH-only so the Google scope drops to gmail.modify | 11 | (3) auth-adjacent: Google OAuth scope; no migration, no flag |
| #120 | Calendar: view follows the person's own mailbox + all-day events as dates | 8 | (5) frontend + calendar backend only |

Classification notes:

- (1) adds a DB migration: only #116. Migration: `backend/prisma/migrations/20261112130000_send_recovery/migration.sql`.
- (2) outbound send / agent-inbox approval flow / Postmark-James delivery: #116 and #118.
  - #116 changes the send path (`backend/src/external-imap/` SMTP message/connection/provider, `backend/src/email/email.service.ts`), approval behavior (`backend/src/agent-inbox/agent-inbox.controller.ts`), adds a retry worker hop (`backend/src/scheduling/scheduling.worker.ts`), and `agent-inbox`/`ReviewPanel` frontend.
  - #118 adds scheduled sends through compose and through approval (`email.service.ts`, `scheduling.service.ts`, `scheduling.controller.ts`, `agent-inbox.controller.ts`, plus compose/inbox frontend).
- (3) auth / RBAC / workspace membership: #119 only, and it is authorization-adjacent: it re-cuts the requested Google scope to `gmail.modify` (Gmail cleanup now TRASH-only, no hard delete for Gmail; Microsoft keeps DELETE behind typed confirm "ARCHIVE"). Files: `connected-accounts.service.ts`, `mcp.tools.ts`, `cleaner-engine/providers/gmail_provider.py`, `frontend/public/.well-known/mcps.json`.
- (4) behind a feature flag: none of the 8 PRs introduce a new flag or env var in production code. The only new `process.env` reads in the range are inside spec files (test setup). Existing gates untouched or reused: `EXTERNAL_IMAP_SEND_ENABLED` (default off, set at `backend/src/external-imap/smtp-connection.ts:23`, pre-existing at e86eaf9), `AGENT_AUTONOMOUS_SEND_ENABLED` (on unless 'false'), `SCHEDULING_WORKER_DISABLED` / `SCHEDULING_WORKER_INTERVAL_MS` (all pre-existing).
- (5) frontend only: #120 is closest (calendar UI + `backend/src/calendar/calendar.service.ts`); #118 is frontend + backend, already counted under (2).
- (6) docs/tests only: #113, #114, #115, #117.

## What a prod release from current main would carry

Migrations (must run before the app code ships):

- `backend/prisma/migrations/20261112130000_send_recovery/migration.sql` (from #116):
  - `ALTER TYPE "EmailMessageStatus" ADD VALUE IF NOT EXISTS 'UNKNOWN_OUTCOME';`
  - `ALTER TYPE "AgentActionKind" ADD VALUE IF NOT EXISTS 'SEND_RECOVERED';`
  - `email_messages` columns: `outboundMessageId TEXT` (nullable), `sendAttempts INTEGER NOT NULL DEFAULT 0`, `sendFailureReason TEXT` (nullable).
  - Additive only; no column is dropped or narrowed. Apply the migration before code that writes the new enum values.

Env vars (no new ones in the range; defaults a release rides on):

- `EXTERNAL_IMAP_SEND_ENABLED` (default off; the send-recovery re-send path sits behind the existing external-IMAP send gate at `smtp-connection.ts:23`).
- `AGENT_AUTONOMOUS_SEND_ENABLED` (on unless explicitly 'false').
- `SCHEDULING_WORKER_DISABLED` (default: worker runs) and `SCHEDULING_WORKER_INTERVAL_MS` (default 30000) drive scheduled sends (#118) and the retry hop (#116).
- No Postmark/James config changed in this range.

## Risk summary

Risk concentrates in #116 and #118, which both touch outbound send and the agent-inbox approval flow; #116 additionally carries the only migration and alters SMTP send semantics (stable Message-ID, unknown-outcome recording, stranded-claim recovery), so it is the PR to re-read before prod, and the migration must land first because it extends enum types the new code writes. #119 changes what the app asks Google for (narrower `gmail.modify`, TRASH-only cleanup): it is behavior-safe for new connections but already-connected accounts keep the old broad scope until they re-consent, and Google side review of a scope change can lag, so rollout there is an operational, not code, concern. #120 is contained to calendar UI plus calendar service reads. #113, #114, #115 and #117 are docs or tests only and carry no runtime risk; the two security test PRs (#114, #115) assert cross-workspace isolation in NOTICE payloads and approval authz without changing production code.
