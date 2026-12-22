# EO-ADOPT-ENGINE-ACCOUNT-DESIGN-1: adopt an existing mail-engine login with proof of control

Status: APPROVED to build by the launch seat (CLFT-1217A-449 item 4, 12-21), feature flag default OFF. This page is the build's reference.
Task: 3b5ce10f. Origin: Kit (FINISHER-458), launch seat word CLFT-1217A-442 item 5(iii); move plan in KIT-457-OUTSIDE.
All file:line references are at this repo's `main` (106b26c). Paths are under `backend/` unless noted. People and addresses are fictional (example.com).

## 0. The problem in three sentences

Dana (dana@example.com) runs Email-Ops on install A and wants the same mailbox served by install B. The James login dana@example.com already exists on the mail engine, and a fresh create on B refuses to bind an existing login (AUD-EO-2), so today the mailbox can only move by hand, with a gap. This design lets B register the EXISTING login after the owner proves control, with the inbound cursor carried over so nothing is skipped and nothing is processed twice on purpose.

## 1. Why it is refused today

The port documents the guard (`src/mail-engine-admin/mail-engine-admin.port.ts:28-33`): "Set only by ensureAccount({ mustCreate: true }) when the engine already held the login. The caller did NOT create it and must not adopt it: on the shared engine it may be another workspace's live mailbox (AUD-EO-2)."
The impl enforces it before any write beyond the user PUT: a 409 returns `{ provisioned: false, existed: true }` without touching the engine's domain list (`src/mail-engine-admin/james-admin.client.ts:255-265`, retry-path 409 also refuses `:270-274`).
The SoR honors it: on `existed` the freshly created row is withdrawn, the prior default restored, and the caller gets 409 (`src/mailbox-accounts/mailbox-accounts.service.ts:473-493`).
What it protects against: without `mustCreate`, James answers a plain user PUT with 409, which the best-effort path counts as idempotent success and then proceeds to grant the suite's JMAP principal delegated read access to that account (`james-admin.port.ts:78-80` for the flag; grant at `james-admin.client.ts:285-297`, 409-as-success tested in `james-admin.client.spec.ts:180`). So an unguarded "create" of someone else's login would silently buy read access to it. Any adoption path must therefore be a NEW door with proof, never a loosening of this one.

## 2. The proof

Goal: the owner demonstrates control of the existing login without either install ever being handed an engine password the other did not set.

Option R (APPROVED by the seat, see Decisions; rotation by the source install):
1. Dana starts "release this mailbox" on install A through the product. A generates a fresh one-time credential for dana@example.com using the force-reset primitive that already exists (`mail-engine-admin.port.ts:87-94` `setPassword`; note James 409s a plain PUT and a reset needs `?force`, documented there). The old password is destroyed, not shared.
2. A shows the fresh credential to Dana once; she enters it on install B during adoption.
3. B proves possession by authenticating against the engine as that principal (a JMAP session check, same auth path the data plane uses) BEFORE any SoR row is written. Then, within the SAME request and immediately after the proof, B sets its OWN fresh password on the login via the same force-reset primitive (`mail-engine-admin.port.ts:87-94` `setPassword`), so the value Dana saw and typed is dead before the request returns; B stores only its own password, and from that point every password on the login is one an Email-Ops install set.
Rejected sketch (option N, challenge nonce): B hands out a nonce and A mails it into the mailbox; B cannot read the inbox to verify it before it is bound, so the check is circular. Not worth a new channel.

Hardening (seat additions, CLFT-1217A-449): proof attempts are rate-limited using the existing named-throttler profile pattern (`src/auth/identity-throttle.ts:22-38`, per-principal profiles; the adoption endpoint gets its own tight profile), and BOTH installs write an audit row per attempt, initiation and success/failure, on their append-only audit substrate (the `AgentActionEvent` pattern, `prisma/schema.prisma:1653-1665`, tenant-scoped and RLS-fenced).

Approval: the adoption on the TARGET must be approved by an ACTIVE workspace OWNER (`WorkspaceRole` enum, OWNER at top, `prisma/schema.prisma:51-57`), following the existing fail-closed membership pattern (`mailbox-accounts.service.ts:875`, `:907`). Admins may manage mailboxes (`:182`) but must not import one; adoption is a change of custody.

## 3. The cut-over

1. Owner approves on B; B verifies the proof (2). B registers the MailboxAccount row for dana@example.com as REGISTERED (the login exists; B must NOT call the full `ensureAccount`, which would PUT a password to it), then, BEFORE flipping the row to PROVISIONED, B grants JMAP delegation to its OWN suite principal through the same grant code provisioning uses: the inline block in `ensureAccount` at `src/mail-engine-admin/james-admin.client.ts:285-307` (PUT `/users/{addr}/authorizedUsers/{principal}`). Factoring `grantJmapDelegation` out of `ensureAccount` into a standalone primitive (the name the failure string already uses, `:300`) is a build item. Fail closed exactly as provisioning does: without this grant the account is HALF-BOUND and a failed grant fails provisioning (`:285-291`), so on a failed grant the row stays REGISTERED, B does not poll, and the owner is told why. `inboundCursor` is COPIED from A's row.
2. Why the cursor matters: a poll with a null cursor is a baseline that processes NOTHING, it only stamps a cursor (`src/stalwart/james.client.ts:1981` poll entry; `:2055-2061`: "First poll baselines: capture the cursor, process no backlog", and an empty inbox stamps NOW). So adopting with a null cursor would silently skip every message that arrived between the source's last poll and the cut-over; the watcher polls exactly `mb.inboundCursor` (`src/inbound/inbound-watcher.service.ts:290-292`) and advances it fenced, never past an unfinished message (`:313-326`).
3. Confirm ONE target poll: result non-null and the cursor moved or stayed equal with no error. That is the readiness signal.
4. Disconnect the source through the product path, `disconnectProvider` (`src/connected-accounts/connected-accounts.service.ts:181`), which deactivates A's row and clears A's cursor while keeping history (`:2060-2064`; "History stays" `:175-179`), and (adoption releases only) revoke A's delegation grant on the moved login.

Same engine, whose principal: the delegate is the user half of the `JAMES_JMAP_BASIC` env var (`james-admin.client.ts:81-92`, getter `:91-98`), which each install configures for itself, so two installs on the SAME engine normally have DIFFERENT suite principals and hold SEPARATE grants on the same account; they share one grant only if they deliberately share one `JAMES_JMAP_BASIC`. That is why step 4 must revoke A's grant (`DELETE /users/dana@example.com/authorizedUsers/{A-principal}`): otherwise the engine keeps a live delegated-read entry for an install that no longer serves the mailbox. The revoke must run only when A's principal differs from B's (if the two installs share one principal, revoking would blind B). No revoke primitive exists today: `james-admin.client.ts` issues DELETE only for domains (`:210`), users (`:344`), quota (`:380`) and aliases (`:407`), never `authorizedUsers`. Building that primitive and wiring it into the release path is a build item, and per the seat both it and the "revoke only when the principals differ" rule get their OWN tests (Decisions, addition (c)).

Cost of the overlap window (between step 1 and step 4 both installs poll the same engine mailbox): dedupe is keyed `(mailboxId, messageKey)` inside ONE install's database (`prisma/schema.prisma:1433-1439`, "the same key in two mailboxes is two rows"; key derivation `inbound-watcher.service.ts:189-193`; claim `:217-234`). So each message newer than the copied cursor costs one extra `InboundProcessedMessage` row on the OTHER install, plus a second rules apply (`inbound-watcher.service.ts:363-377`) and possibly a second staged agent reply draft. Nothing corrupts; the price of a long window is duplicate classifications and duplicate drafts to approve. Run step 4 within the same session as step 3.

## 4. Way back

- Before approval (or before B's first successful poll): B has written nothing durable except an approval record; delete the pending row and A is untouched, engine login unchanged. Delegation: B's grant is issued once, before PROVISIONED, so a rollback at this stage writes no grant at all; a failed grant left only a REGISTERED row to delete (`james-admin.client.ts:285-307`).
- Grant hygiene on the way back: reversing after cut-over means A re-grants to A's OWN principal before it adopts, and B's grant on the moved login is revoked on B's release (build item, see 3), so no install keeps a delegated-read entry on a mailbox it no longer serves. A grant is only ever revoked when it belongs to a principal different from the serving install's.
- After cut-over: reverse the same protocol (B releases, A adopts with a fresh proof). A FRESH create on A would hit the AUD-EO-2 refusal again (`mailbox-accounts.service.ts:473-493`), and that is correct: only proof re-opens a taken-over login. A's history survives throughout because disconnect only flips `active` and `inboundCursor` (`connected-accounts.service.ts:2060-2064`).

## 5. What it never does

- No adoption without a verified proof; the 409 refusal stays as the default for every non-adoption path (`mail-engine-admin.port.ts:28-33`).
- No MX or DNS change of any kind; adoption binds a row to a login that already receives mail.
- No reading of mail by the operator: data-plane reads stay per-mailbox via the existing JMAP delegation grant (`james-admin.client.ts:285-297`), and the adoption flow itself reads no message bodies.
- No password handover that preserves an old secret: option R destroys the previous password at rotation (`mail-engine-admin.port.ts:87-94`).
- No adoption into a workspace where the approver is not an ACTIVE OWNER (fail closed, `mailbox-accounts.service.ts:875`).
- No read by B before B's own delegation grant exists: the grant precedes PROVISIONED and a failed grant leaves the row REGISTERED and unpolled (`james-admin.client.ts:285-307`).

## Decisions (launch seat CLFT-1217A-449, 12-21)

- Proof mechanism: OPTION R APPROVED. Source-install rotation (`mail-engine-admin.port.ts:87-94`), no nonce channel. A null source cursor BASELINES on the target per `james.client.ts:2055-2061`, and the owner is told in the UI that the backlog is not imported. Approval is OWNER only; ADMINs may not co-approve.
- Additions binding on the build: (a) after the target install proves possession it sets its OWN fresh password at once (`mail-engine-admin.port.ts:87-94`), so the value the person saw and typed is dead within the same request (folded into 2, step 3); (b) proof attempts are rate-limited via the named-throttler profile pattern (`src/auth/identity-throttle.ts:22-38`) and both installs write an audit row per attempt on their `AgentActionEvent`-style substrate (`prisma/schema.prisma:1653-1665`) (folded into 2); (c) the revoke-grant primitive and the "revoke only when the principals differ" rule get their own tests (folded into 3).
- CLASS B: the build PR is read by the seat. First use on any outside person's mailbox needs that person's OK through Aaron.
