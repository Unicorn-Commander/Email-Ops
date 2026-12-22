// Jest is split into two projects so the unit suite runs hermetically (no
// database) while the integration suite is isolated behind a real Postgres
// (the local verify DB, or a CI service container via TEST_DATABASE_URL):
//
//   npm run test:unit         hermetic — pure logic, NO database
//   npm run test:integration  needs Postgres (constructs a real PrismaService)
//   npm test                  both projects (unchanged semantics)
//
// Integration specs are the ones that set process.env.DATABASE_URL and build a
// real `new PrismaService()` to hit the verify DB. They are enumerated here
// explicitly (an audit confirmed these are the only DB-touching specs); every
// other *.spec.ts is pure logic and runs in the hermetic `unit` project.
//
// NOTE: email/email.service.spec.ts and email/email.cross-tenant.spec.ts are
// integration specs too and belong in this list even though a parallel lane
// owns their contents — classification here does not edit them.

// Paths relative to <rootDir> (= src, set below).
const INTEGRATION_SPECS = [
  'ops/person-erasure.integration.spec.ts',
  'common/workspace/rebind-revive.integration.spec.ts',
  'auth/calendar-token-exchange.integration.spec.ts',
  'external-imap/external-imap.rls.integration.spec.ts',
  'agent-inbox/agent-inbox.authorization.integration.spec.ts',
  'home-summary/home-summary.integration.spec.ts',
  'sms/sms.service.spec.ts',
  'auth/auth.service.identity.spec.ts',
  'auth/auth.invitation.integration.spec.ts',
  // EO-NEW-IDENTITIES-SWITCH-1: closed-ring switch, real rows counted around
  // each first-login create site.
  'auth/new-identities-switch.integration.spec.ts',
  'spaces/spaces.cross-tenant.spec.ts',
  'agents/agents.bindings.spec.ts',
  'workspaces/workspaces.cross-tenant.spec.ts',
  'workspaces/calendar-backend.integration.spec.ts',
  'agent-inbox/calendar-approval.integration.spec.ts',
  'mail-triage/disposition.service.spec.ts',
  'mail-triage/sender-policy.service.spec.ts',
  'ui-commands/ui-commands.spec.ts',
  'webhooks/engagement-capture.spec.ts',
  'email/email.service.spec.ts',
  'email/workspace-send-cap.integration.spec.ts',
  // EO-FWD-CAPRACE-1: forward cap check + claim race on the real advisory lock.
  'mail-rules/mail-rules.forward-cap-race.integration.spec.ts',
  'email/email.cross-tenant.spec.ts',
  'email/email.intra-tenant.spec.ts',
  'email/email.mailbox-scope.spec.ts',
  'email/email.contact-threads-fence.spec.ts',
  // Wave 7: the agent-send autonomy matrix end-to-end + the trusted-
  // correspondent tenant fence (both construct a real PrismaService).
  'email/email.autonomy-wave7.spec.ts',
  // EO-TXN-1: a DB error in the compose context must not poison the compose tx.
  'email/email.compose-context-tx.integration.spec.ts',
  // EO-STATUS-GUARD-1 (S1): the reject claim is conditional; a loser 409s.
  'email/reject-claim.integration.spec.ts',
  // EO-STATUS-GUARD-1 (S2): the non-calendar NOTICE approve claims like the
  // calendar branch; the loser is an idempotent no-op (one APPROVED audit).
  'email/notice-approve-claim.integration.spec.ts',
  // EO-STATUS-GUARD-1 (S3): both CLEANUP approve flips claim conditionally
  // (one APPROVED audit; the loser never clobbers the winner's attribution).
  'email/cleanup-approve-claim.integration.spec.ts',
  // EO-STATUS-GUARD-1C (P3-2): the native-unsubscribe approve claims BEFORE the
  // external POSTs (one external run, one APPROVED audit; a throw releases).
  'email/unsubscribe-approve-claim.integration.spec.ts',
  // EO-STATUS-GUARD-1 (S4): the bulk suppression hold claims the draft while
  // PENDING; a racing approve wins (no clobber, truthful already_approved).
  'email/bulk-suppress-claim.integration.spec.ts',
  // EO-STATUS-GUARD-1 (S5): unsnooze claims ACTIVE→CANCELLED before the James
  // move (one external move; a failed move releases the claim).
  'scheduling/unsnooze-claim.integration.spec.ts',
  // EO-STATUS-GUARD-1C (P3-a): CLEANUP items stranded APPROVED with reviewedAt
  // null past the sweep window go back to PENDING once, with an audit line.
  'scheduling/cleanup-stuck-reclaim.integration.spec.ts',
  // EO-STATUS-GUARD-1 (S6): setControls claims the transition from the prior
  // value (one PAUSED/RESUMED audit per real transition).
  'agent-controls/set-controls-claim.integration.spec.ts',
  // EO-STATUS-GUARD-1 (S7): revokeInvite claims PENDING→REVOKED (a racing
  // accept's ACCEPTED status survives; FOR-UPDATE barrier).
  'workspaces/revoke-invite-claim.integration.spec.ts',
  // EO-STATUS-GUARD-1 (S8): the engagement status advance is claimed from the
  // prior status; a racing capture can't regress a terminal BOUNCED.
  'webhooks/engagement-status-claim.integration.spec.ts',
  // EO-STATUS-GUARD-1 (OPT): expire-on-read claims the kit flip conditionally
  // (a racing rejection survives the read; lazy expiry still lands).
  'email/send-kit-expire-claim.integration.spec.ts',
  'trusted-correspondents/trusted-correspondents.cross-tenant.spec.ts',
  // Batch B: agent activity/metrics follow the caller's mailbox scope.
  'agent-controls/agent-controls.mailbox-scope.integration.spec.ts',
  // Batch B: out-of-office engine sync honesty (502 / not available).
  'mailbox-accounts/mail-vacation.integration.spec.ts',
  'mailbox-accounts/mailbox-accounts.connect-claim.integration.spec.ts',
  'mailbox-accounts/mailbox-accounts.owner-gate.integration.spec.ts',
  // EO-ADOPT-ENGINE-ACCOUNT-1 (L3): adopt flow on real rows, concurrency, RLS.
  'mailbox-accounts/mailbox-accounts.adopt.integration.spec.ts',
  // Batch C (EO167): scheduler cross-process lock on real Postgres.
  'scheduling/scheduling.worker.lock.integration.spec.ts',
  'scheduling/scheduling.snooze-wake.integration.spec.ts',
  'provisioning/workspace-caps.integration.spec.ts',
  'inbound/inbound-watcher.claims.integration.spec.ts',
  'inbound/inbound-watcher.rls.integration.spec.ts',
  'inbound/inbound-watcher.draft-idempotency.integration.spec.ts',
  'inbound/inbound-watcher.draft-retry.integration.spec.ts',
  // EO-REFRESH-RECONNECT-1 (G5): the needs-reconnect stamp, skip, recheck,
  // clear, and the sign-in clear under row security on real Postgres.
  'inbound/inbound-watcher.needs-reconnect.integration.spec.ts',
  'notify/stale-approval-sweep.claims.integration.spec.ts',
  // EO-VIS-1: mailbox visibility by grant, personas on the runtime role.
  'common/mailbox/mailbox-grants.integration.spec.ts',
  // ISO-EO-1/2/3/4/9: signed-in cross-workspace isolation locks (both construct
  // a real PrismaService against two workspaces).
  'calendar/calendar.cross-tenant.spec.ts',
  'mail/mail.cross-tenant.spec.ts',
  'agents/agents.cross-tenant.spec.ts',
  'unsubscribe/suppressions.cross-tenant.spec.ts',
  // EO-UNSUB-S1: recipient_opt_outs RLS + the category column defaults.
  'unsubscribe/opt-out.cross-tenant.spec.ts',
  // EOREM-1..7: a removed member stays removed. Real PostgreSQL, runtime role,
  // three session time zones (every fence is SQL: a predicate, a lock, a clock).
  'provisioning/member-add.integration.spec.ts',
  'provisioning/removed-member.removal.integration.spec.ts',
  // EO-REMOVAL-DEACTIVATE-1: the flag-gated mailbox deactivate on real rows.
  'provisioning/removed-member.mailbox-deactivate.integration.spec.ts',
  'auth/removed-member.sign-in.integration.spec.ts',
  'workspaces/removed-member.ways-back.integration.spec.ts',
  'scheduling/removed-member.scheduled-send.integration.spec.ts',
  // Cross-tenant isolation locks (signed-in member of A acting on B's objects).
  'email/send-kit.cross-tenant.spec.ts',
  'approvals/standing-approvals.cross-tenant.spec.ts',
  'mailbox-accounts/mailbox-accounts.cross-tenant.spec.ts',
  'provisioning/provisioning.cross-tenant.spec.ts',
  'agent-controls/agent-controls.cross-tenant.spec.ts',
  'agent-controls/agent-controls.http-door.integration.spec.ts',
  // EO-ROLE-FLOOR-1: the VIEWER read-only mail door (real guards + memberships).
  'mail/mail.role-floor.integration.spec.ts',
  // EO-ROLE-FLOOR-TESTS-1 (T1): PUT agent-controls is MANAGER-only (handler
  // inline check; VIEWER/MEMBER 403 with the fleet state provably unchanged).
  'agent-controls/agent-controls.role-floor.integration.spec.ts',
  // EO-ROLE-FLOOR-TESTS-1 (T2): the other 22 MEMBER-floored mail routes
  // (scheduling / mail-rules / mail-triage / trusted-correspondents / the
  // untested mail.controller writes) each pinned VIEWER 403 + MEMBER passes.
  'mail/mail-writes.role-floor.integration.spec.ts',
  // EO-ROLE-FLOOR-1 send-back B1/B2: the mailbox vacation + signature doors.
  'mailbox-accounts/mailbox-accounts.role-floor.integration.spec.ts',
  // EO-ROLE-FLOOR-1 send-back B3: the send-kit proposal door.
  'agent-inbox/agent-inbox.role-floor.integration.spec.ts',
  // EO-APPROVAL-NOTE-1: compose_email's approver-only note (draft-only, never
  // sent) — round-trip, the mode=send 400, the clean approve send, the replay.
  'email/approval-note.integration.spec.ts',
  // EO-APPROVAL-NOTE-2 (P2-1): the note never reaches the engine payload on the
  // bulk / scheduled / standing send paths, and a mode-omitted note request 400s.
  'email/approval-note-engine-payload.integration.spec.ts',
  // EO-CHAT-FIX-1: POST /assistant/chat is fenced to workspace MEMBERs (real
  // guards + memberships; zero-membership and VIEWER never reach the engine).
  'connected-accounts/assistant.chat-fence.integration.spec.ts',
  // EO-VIEWER-WRITE-FIX-1 (F-0): the unaddressed assistant chat resolves the
  // caller's own default workspace, not the bootstrap default.
  'connected-accounts/assistant.chat-own-default.integration.spec.ts',
  // EO-VIEWER-WRITE-FIX-1 (F-1): cleanup/execute + organize are floored to
  // workspace MEMBERs; a VIEWER never reaches the cleaner service.
  'connected-accounts/cleanup.role-floor.integration.spec.ts',
  // EO-VIEWER-WRITE-FIX-1 (F-3): analyze + archive-download are floored to
  // workspace MEMBERs; no analysis compute, no presigned URL for a VIEWER.
  'connected-accounts/analyze.role-floor.integration.spec.ts',
  // EO-VIEWER-WRITE-FIX-1 (F-2): the calendar-devices / calendar / spaces
  // write routes are floored to workspace MEMBERs.
  'calendar-spaces.role-floor.integration.spec.ts',
  // EO-WRITEGATE-FIX-1 (EW-5): mailboxes/connected + external-imap/connect
  // are floored to workspace MEMBERs (the mailbox-accounts comment claimed
  // member-level, nothing enforced it).
  'mailbox-connect.role-floor.integration.spec.ts',
  // EO-WRITEGATE-FIX-1 (EW-1): the TEAM->PERSONAL claim on PATCH spaces/:id
  // is creator-or-admin only (real SpacesService, real HTTP).
  'spaces-claim.role-floor.integration.spec.ts',
  // EO-VIEWER-WRITE-FIX-1 send-back r2: guarded cleanup writes land in the
  // guarded workspace (not the caller default) + the undo / archive-download
  // requester fence (real cleaner service, real batch rows).
  'connected-accounts/workspace-pin.requester-fence.integration.spec.ts',
];

const base = {
  rootDir: 'src',
  moduleFileExtensions: ['js', 'json', 'ts'],
  // EO-CI-JEST-OOM-1: isolatedModules makes ts-jest transpile per-file
  // instead of building a full type graph per worker. Full type checking
  // stays gated by the CI `tsc --noEmit` step (runs before the tests).
  transform: {
    '^.+\\.ts$': ['ts-jest', { isolatedModules: true }],
    '^.+\\.js$': '<rootDir>/../jest-esm-transformer.cjs',
  },
  transformIgnorePatterns: [],
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/../jest.setup-env.js'],
  // EO-FLAKE-1b: a worker that grew past 512 MB is recycled once it goes
  // idle, so memory accumulated by earlier specs (the app.module.spec.ts
  // SIGKILL on the CI runner) cannot ride into the next spec and hit the
  // job's memory cap. Per-worker cap only: maxWorkers stays as CI sets it.
  workerIdleMemoryLimit: '512MB',
};

// Integration project: match exactly the enumerated specs (testMatch globs).
const integrationMatch = INTEGRATION_SPECS.map((p) => `<rootDir>/${p}`);
// Unit project: everything EXCEPT those specs. testPathIgnorePatterns are
// regexes matched against the absolute path, so escape the dots and anchor end.
const integrationIgnore = INTEGRATION_SPECS.map((p) => p.replace(/\./g, '\\.') + '$');

module.exports = {
  collectCoverageFrom: ['**/*.(t|j)s'],
  coverageDirectory: '../coverage',
  projects: [
    {
      ...base,
      displayName: 'unit',
      // The static-analysis guard lives in <backend>/test (its rootDir stays
      // src, so `roots` reaches the extra directory). The fake-* files there
      // are fixture modules imported by src specs, not runnable suites.
      roots: ['<rootDir>', '<rootDir>/../test'],
      testRegex: '.*\\.spec\\.ts$',
      testPathIgnorePatterns: [
        '/node_modules/',
        '/test/fake-imap\\.spec\\.ts$',
        '/test/fake-smtp\\.spec\\.ts$',
        ...integrationIgnore,
      ],
    },
    {
      ...base,
      displayName: 'integration',
      testMatch: integrationMatch,
    },
  ],
};
