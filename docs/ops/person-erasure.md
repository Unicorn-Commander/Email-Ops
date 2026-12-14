# EO-ERASE-1: operator person erasure

Run inside the backend container as an authorized operations administrator.
There is no HTTP or MCP erasure endpoint. The CLI requires `ADMIN_DATABASE_URL`
from the operator environment and verifies that its PostgreSQL role is a
superuser or has BYPASSRLS. Do not put a database URL or credentials on the
command line. The normal application role is refused, even for dry-run.

```sh
node dist/ops/erase-person.js erase-person \
  --user fictional-user-id --workspace fictional-workspace-id \
  --hold-check none-found

node dist/ops/erase-person.js erase-person \
  --user fictional-user-id --workspace fictional-workspace-id \
  --hold-check REVIEW-123 --all-workspaces --apply
```

`--user` is the exact `users.id`, not the email or Keycloak subject. Only
`--apply` enables writes. Unknown, duplicate, or malformed flags are refused.
Build the backend with `npm run build` before using the compiled command.

## Before apply

1. Obtain the reviewed erasure request and complete the external hold search.
   Email-Ops has no hold store. Use an opaque ticket reference or `none-found`.
   Do not supply names, email addresses, identifiers, or request content as the
   hold reference. The command rejects missing apply references and references
   containing the subject's known keys; it cannot validate an external hold search.
2. Confirm the anchor workspace is one where the person has or had membership.
   This is global person erasure, including historical inactive workspaces.
   Other ACTIVE memberships require explicit `--all-workspaces`.
3. Run the dry-run and review its distinct per-table matched-row counts, column
   actions, kept-content notice, and external steps. Column counts can overlap;
   do not add them to obtain a table count. The one newly inserted ledger row
   is additional to the matched existing audit rows.
4. Save the dry-run output securely with the operator request. It includes
   mailbox IDs and Davis application IDs needed after database deletion.
   These references are deliberately not retained in the content-free ledger.
5. Quiesce requests and outbound workers for the affected person/workspaces
   using the established operations procedure. The command takes the scheduler
   advisory lock, but cannot recall a send already handed to an external
   provider or an HTTP request that has already passed authorization.
   Keep the maintenance window through external credential invalidation.

## Transaction and retry behavior

Dry-run opens one Serializable transaction and sets `SET TRANSACTION READ ONLY`
before any application query. PostgreSQL rejects accidental writes; rollback
alone is not the protection. Apply opens one Serializable transaction, sets a
five-second `lock_timeout`, acquires the existing scheduler advisory lock, and
locks the person and membership rows. Transaction runtime is bounded at 60
seconds. A lock timeout, serialization conflict, SQL error, or failed read-back
aborts all work. No SQL error is swallowed inside the transaction.

Apply reconstructs the plan from its own snapshot; it does not replay an old
saved plan. Re-run dry-run after a failure or material change, then retry apply.
Do not bypass the hold, membership, privilege, or read-back guards.

Before commit, every rule is queried again. Erased fields must have zero
matches against the original id, Keycloak subject, email, or captured PAT
credential references. Captured pending rows must be gone or terminal.
Compound rules (one UPDATE with several effects: mailbox and SMS owner to
SHARED, invitation placeholder plus REVOKED, kit recipient removal plus
SUPERSEDED, mail-rule forward removal plus disabled) capture the matched row
keys before the update. Read-back then requires every effect to hold on every
captured row, not only that the original match disappeared.
Two required identity exceptions remain: `users.id` anchors the disabled,
anonymized user tombstone, and `memberships.userKey` anchors the REVOKED
anti-resurrection tombstone. Their safe final states are checked instead of
claiming zero literal key matches in those tables. Correspondence fields are
also explicitly kept. This command does not claim to remove every occurrence
of a name or address from arbitrary text, JSON, archives, backups, or providers.

One `agent_action_events` row uses the existing `MAILBOX_ACCESS_REVOKED` enum.
Its JSON-encoded `detail` contains only `kind: "person-erasure-v1"`, the full
SHA-256 of the user ID, per-table counts, and the hold reference. Its primary
key is `person-erasure-v1:<full hash>`; actor is NULL. There is no raw ID, ID
prefix, email, or message content in the ledger. The existing primary key
provides uniqueness without a migration. Repeating with the same user ID and
original anchor workspace returns `no-op`, even after identity fields were
cleared. Repeat apply still requires a hold reference. It does not repeat
external work or rebuild deleted device references.

Readers of `agent_action_events` (swept for this reuse of the kind):
`AgentControlsService.listActivity` (activity feed; it excludes ids starting
`person-erasure-v1:`, so members never see the ledger), `getMetrics` and its
scoped path (count only `AUTONOMOUS_SEND` and `APPROVED`), and
`EmailService.listAutoSentFeed` (`AUTONOMOUS_SEND` only). No reader parses
the `detail` JSON. Operators read the ledger by its primary key.

## Contact cache and consent evidence

`mail_contacts` is the recipient-autocomplete cache derived from mailbox
history. Every row whose `email` matches the person (case-insensitive) is
DELETED, which also removes its `displayName`. It has no evidence value and is
rebuilt from remaining history.

Three tables are KEPT on purpose. The dry-run and apply output list each one
under `kept` with its reason and the number of rows matching the person's
email:

| Table | Why it is kept |
| --- | --- |
| `recipient_opt_outs` | Consent evidence. The opt-out must keep blocking product mail to the address. |
| `suppressed_recipients` | Suppression evidence. The block must keep stopping every send to the address. |
| `unsubscribe_tokens` | An unsubscribe link already delivered must keep recording an opt-out for the address. |

These rows stay in plaintext, not hashed: the send guard
(`src/unsubscribe/opt-out-rule.ts`, `findBlockingSuppression`) matches them on
the normalized plaintext address. Hashing them here would silently re-enable
mail to the erased person. Moving suppression to a hashed match is a separate
change to the send path, outside this command.

## After commit

The result lists the external steps. No durable Davis/James revocation queue
exists in this revision, so these are operator tasks, not automatic calls:

- Revoke every listed Davis application/device key; confirm absence. The
  existing calendar bridge revoke is retry-safe (confirmed revoke or absence).
- Workspace-engine mailboxes (provider `stalwart` or `james`): rotate the
  mailbox password and invalidate engine sessions using the listed mailbox IDs.
  These HUMAN mailboxes are now SHARED with a NULL owner; the workspace keeps
  their contents. Do not delete the mailbox account.
- Private connected accounts (provider `gmail`, `microsoft`, `external_imap`,
  or any mailbox with a stored IMAP credential) were DELETED in the transaction
  with their locally stored history and credential row. They are never made
  SHARED: the mailbox fence opens every non-HUMAN mailbox to co-members.
  Complete the listed provider step: for Gmail or Microsoft, unlink the
  brokered identity from the person in Keycloak and revoke the Email-Ops OAuth
  grant or app consent at the provider; for external IMAP, the stored
  credential is gone, so tell the person to rotate that password or app
  password. The provider keeps its own copy of the mail; that copy belongs to
  the person, not the workspace.
- A person-owned mailbox with any other provider refuses the run until its
  provider is classified in `person-erasure.rules.ts` / `person-erasure.mailboxes.ts`.
- Revoke the person's identity-provider sessions/refresh tokens using the
  original operator request. The local encrypted refresh token is already gone.

Record completion in the operator request and only then resume affected
traffic. A successful database apply does not mean these external actions
completed. If the process loses output after commit, use the saved dry-run
references; repeat apply preserves the ledger and returns no-op.

## James store content

This command is a database-only operation. It never connects to Apache James
(or any mail engine, IMAP, SMTP or provider API), and it never reads or removes
message bodies, headers or attachments in the James store. The output says so
under `kept` (`Apache James mail store (outside the database)`, action
`NOT READ, NOT REMOVED`) and lists the workspace-engine mailbox IDs concerned.
A successful apply is therefore NOT a completed mail-store erasure.

The default is to keep that content: a workspace-engine mailbox belongs to the
workspace, and its mail is correspondence with third parties. If the erasure
request requires removing James-store content, run this separate procedure:

1. Decision. The data protection owner (Aaron) decides, in writing on the
   operator request, which listed mailboxes' store content is erased and on
   what legal basis. Repeat the external hold search for that content; a hold
   blocks the store erasure even after the database apply.
2. Scope. For each decided mailbox ID, record its address and the message
   count the engine reports, without copying content into the request.
3. Engine erasure. With James WebAdmin, from the operations host and the
   operator credential (never from this command): delete the user's mailboxes
   (`DELETE /users/{address}/mailboxes`), or remove the whole engine account
   when the mailbox is retired (the existing `removeAccount`,
   `src/mail-engine-admin/james-admin.client.ts:342`). Check the endpoint
   against the deployed James version's WebAdmin documentation first. If the
   Deleted Messages Vault is enabled, purge the user's vault entries too.
4. Database rows. Store erasure leaves `email_messages` rows for that mailbox.
   Retire the mailbox through the registry delete path
   (`src/mailbox-accounts/mailbox-accounts.service.ts:797`, which refuses
   while references exist) or record why the rows stay.
5. Backups. Note the backup retention period on the request; mail in backups
   expires with them and is not restored except for disaster recovery.
6. Record completion (date, operator, mailbox IDs, engine responses) on the
   operator request. Do not record message content.

## Verified map at main 8a8e4903b27f

These are current schema locations, checked before implementation. All paths
below are relative to `backend/`; no migration or sign-in flow changes were
needed. The original map's inbox cascade direction was incorrect: deleting an
inbox item does not delete its message. Both pending records are deleted
explicitly, with dependent rows included in the plan.

| Source in `prisma/schema.prisma` | Erasure behavior |
| --- | --- |
| User :582 | Keep id; disable; synthetic unique email/username; clear profile, passwords, refresh token and login timestamps |
| Membership :504 | Keep original key; REVOKED with database timestamp; clear default flag |
| Invitation :534 | Hash placeholders in matched email/inviter/accepter columns; REVOKED |
| PersonalAccessToken :617; ApprovalSession :2061 | Delete credentials/sessions |
| MailboxAccount :656, owner :697; ExternalImapAccount :733 | Workspace-engine mailbox: NULL person owner; SHARED; content KEPT: `workspace mailbox content`. Private connected account: delete account, credential, local history and every child row (S1) |
| EmailMessage :873, actor :939; SmsMessage :1503, actor :1526 | Clear matched actor; keep correspondence addressing/body; delete person's drafts |
| AgentInboxItem :1362 | Delete pending items identified by drafter, PAT, linked actor or cleanup requester; clear matched terminal attribution |
| TrustedCorrespondent :1309 | Delete matched address; otherwise clear matched addedByUcUid |
| MailRule :1223; MailRuleForward :1249 | Clear creator; remove matched FORWARD_COPY targets and disable affected rule; keep forward history |
| SnoozedThread :1036 | Clear creator |
| ScheduledSend :1065 | CANCELLED and clear payload/claim for PENDING or CLAIMED; clear creator on all matched states |
| ThreadDisposition :977; SenderPolicy :1007 | Clear setter attribution; keep workspace policy/content |
| AgentSendKit :1117 | Clear matched attribution; remove person recipients and hashes; SUPERSEDED affected active/revivable kits, preventing extension |
| AgentActionEvent :1658 | Replace matched actor with full SHA-256 placeholder; keep event history; add one ledger |
| CalendarDeviceKey :760 | Capture Davis references for operator output; delete local metadata |
| SmsAccount :1470 | NULL person owner; SHARED |
| UiCommand :560; Space :1891 | Delete person commands and owned spaces, including space links |
| MailboxGrant :1925; AgentGrant :1942 | Delete person's grants; clear matching grantor on other rows |
| ProvisioningPolicy :1689; MailboxProvisioningRequest :1722 | Clear attribution; cancel pending/approved requests and clear their payload |
| CleanupBatch :1759 | Clear attribution; cancel pending work, retaining archive/content history |
| StandingApproval :2000 | Revoke person-created/requested/approved authority; hash decision attribution to preserve timestamp CHECK constraints |

Related code verified: `src/provisioning/member-removal.service.ts:169`
(existing removal, external revoke before transaction),
`src/scheduling/scheduling.worker.ts:27` (scheduler advisory lock),
`src/calendar/calendar-devices.service.ts:179` (manual retry, no durable queue),
and `src/mail-engine-admin/james-admin.client.ts:317` (account deletion is not
appropriate for workspace-owned mailboxes).

## Verification

The mandatory integration suite is registered in `backend/jest.config.js` and
requires `TEST_DATABASE_URL`; absent PostgreSQL fails instead of skipping.
Use a scratch database created specifically for the test run, with repository
migrations applied. Tests use fictional people and `example.com` addresses and
make no provider calls.

```sh
cd backend
npx prisma generate
npx prisma migrate deploy  # DATABASE_URL must identify the scratch database
npm run test:unit -- --maxWorkers=4
npm run test:integration -- --maxWorkers=2
python3 test/person-erasure-mutations.py
```

Run mutation checks serially after Jest. They temporarily remove each guard,
require its real PostgreSQL test to fail, and restore sources in `finally`.
CI runs them as a required step, covering READ ONLY, hold, workspace,
all-workspaces, admin role, read-back, idempotence, cancellation, attribution,
ledger privacy, isolation, lock timeout, private connected accounts (S1),
approved kits (S2), contact cache and KEPT consent report (S3), compound-rule
final state (S4), and the James-store boundary (S5). A failed-test summary is required; compilation or missing-test errors do not
count as successful mutation detection.
