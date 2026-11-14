# Google Gmail scope minimum

Status: research only. No behavior change is included in this document.

## Conclusion

The current shipped `clean_delete` path is advertised as permanent deletion at
`backend/src/mcp/mcp.service.ts:814-826` and reaches Gmail
`users.messages.batchDelete` at `cleaner-engine/providers/gmail_provider.py:666-674`,
so the current code cannot drop `https://mail.google.com/`. The external IMAP/SMTP
feature is unrelated to the Google OAuth scope: it uses a separate mailbox
username/password and raw SMTP authentication at
`backend/src/external-imap/imap-connection.ts:116-123` and
`backend/src/external-imap/smtp-connection.ts:151-181`. If Aaron approves changing
`clean_delete` to trash semantics, the Gmail API surface can be served by
`gmail.modify` alone, subject to the scope facts and uncertainties recorded below.

## Gmail API inventory and documented minimums

The scope names below are the Google OAuth scope names. The method minimums are
from the Gmail API reference as remembered for this no-network review. "Per Google
docs" marks the well-known method authorization rule; the `gmail.metadata` and
attachment qualification is called out as uncertain where the code needs more than
metadata. A scope in a row is sufficient for that method, not necessarily for the
whole provider.

| Gmail method and use | Repository call sites | Minimum scope for this use |
| --- | --- | --- |
| `users.getProfile` for the profile and totals | `cleaner-engine/providers/gmail_provider.py:191-198` | `gmail.metadata` is the narrowest documented read scope, per Google docs. `gmail.readonly`, `gmail.modify`, and `mail.google.com` also authorize it. |
| `users.messages.list` for stats, message listing, and inbound polling | `cleaner-engine/providers/gmail_provider.py:211-223`, `cleaner-engine/providers/gmail_provider.py:243-248`, `cleaner-engine/providers/gmail_provider.py:505-515` | `gmail.readonly` is the effective minimum here. Per Google docs, `gmail.metadata` can authorize the list method, but the code supplies Gmail search `q`; Google docs say `q` is not allowed with `gmail.metadata`. |
| `users.messages.get` for metadata, full reader bodies, and raw export | `cleaner-engine/providers/gmail_provider.py:256-275`, `cleaner-engine/providers/gmail_provider.py:519-527`, `cleaner-engine/providers/gmail_provider.py:762-775` | `gmail.readonly` is the effective minimum. The metadata-only branch can use `gmail.metadata` per Google docs, but full and raw payloads require a body-capable read scope. |
| `users.threads.list` and `users.threads.get` for thread summaries, reader bodies, and reply headers | `cleaner-engine/providers/gmail_provider.py:375-394`, `cleaner-engine/providers/gmail_provider.py:435-450`, `cleaner-engine/providers/gmail_provider.py:631-639` | `gmail.readonly` is the effective minimum because the code uses `q` and `format='full'`. Per Google docs, the thread methods also accept `gmail.metadata`, `gmail.modify`, and `mail.google.com`, subject to the same metadata limitation. |
| `users.messages.send` for new mail and replies | `cleaner-engine/providers/gmail_provider.py:621-628` | `gmail.send` is the narrowest documented send scope, per Google docs. `gmail.compose`, `gmail.modify`, and `mail.google.com` are broader alternatives. |
| `users.messages.batchModify` for trash, archive, read/unread, star, spam, and restore | `cleaner-engine/providers/gmail_provider.py:655-664`, `cleaner-engine/providers/gmail_provider.py:676-694`, `cleaner-engine/providers/gmail_provider.py:696-707`, `cleaner-engine/providers/gmail_provider.py:709-720`, `cleaner-engine/providers/gmail_provider.py:722-739`, `cleaner-engine/providers/gmail_provider.py:741-760` | `gmail.modify`, per Google docs. `gmail.labels` is not a substitute: the code changes message labels through `messages.batchModify`, and it does not call a `users.labels.*` method. |
| `users.messages.batchDelete` for permanent cleanup | `cleaner-engine/providers/gmail_provider.py:666-674` | `mail.google.com` only, per Google docs and the provider's existing comment at `cleaner-engine/providers/gmail_provider.py:70-77`. `gmail.modify` is not sufficient. |
| `users.messages.import` for archive restore | `cleaner-engine/providers/gmail_provider.py:781-797`; the restore caller is `cleaner-engine/backup/manager.py:326-352` | `gmail.modify`, per Google docs. `mail.google.com` is a broader alternative. |
| `users.messages.attachments.get` for attachment bytes | `cleaner-engine/providers/gmail_provider.py:803-815` | `gmail.readonly` is the safe effective minimum for returned bytes. Google-generated method scope lists may also show `gmail.metadata`; whether that scope is accepted for attachment bytes is not verified here, so do not rely on it. |

There is no `users.messages.delete` or `users.messages.trash` call. The only
permanent Gmail operation is `users.messages.batchDelete` at
`cleaner-engine/providers/gmail_provider.py:666-674`. Gmail trash is implemented by
adding the `TRASH` label through `users.messages.batchModify` at
`cleaner-engine/providers/gmail_provider.py:655-664`; restore removes that label at
`cleaner-engine/providers/gmail_provider.py:741-760`.

The current OAuth list is `mail.google.com`, `gmail.readonly`, and `gmail.send` at
`cleaner-engine/providers/gmail_provider.py:70-77`. The full-mail scope is required
by the shipped permanent delete path. The other two entries describe narrower read
and send permissions, but they do not make `batchDelete` legal.

## IMAP, SMTP, and XOAUTH2

External IMAP is a separate provider lane. It constructs an `ImapFlow` client and
uses username/password `LOGIN`, then connects and opens `INBOX`, at
`backend/src/external-imap/imap-connection.ts:100-141`. The shipped IMAP operations
are: bounded `fetchAll` indexing at
`backend/src/external-imap/external-imap.provider.ts:69-84`, body and attachment
downloads at `backend/src/external-imap/external-imap.provider.ts:162-186` and
`backend/src/external-imap/external-imap.provider.ts:266-287`, read flag changes at
`backend/src/external-imap/external-imap.provider.ts:238-248`, inbox counts at
`backend/src/external-imap/external-imap.provider.ts:254-263`, folder discovery and
Sent append during send at `backend/src/external-imap/external-imap.provider.ts:293-345`.
These are authenticated with the user's external IMAP credentials, not a Google
OAuth scope. No XOAUTH2 path is present; the configured IMAP auth is `LOGIN` at
`backend/src/external-imap/imap-connection.ts:116-123`.

External SMTP is also separate. It opens TLS or upgrades STARTTLS at
`backend/src/external-imap/smtp-connection.ts:107-149`, authenticates only with
`AUTH PLAIN` or `AUTH LOGIN` at `backend/src/external-imap/smtp-connection.ts:151-171`,
and sends with `MAIL FROM`, `RCPT TO`, and `DATA` at
`backend/src/external-imap/smtp-connection.ts:172-181`. It therefore needs the configured external SMTP
credentials, not `mail.google.com`. There is no Google IMAP or SMTP XOAUTH2 use in
this repository.

The sovereign Stalwart and James lanes mention IMAP/SMTP as server compatibility or
submission terminology, but their implementation transport is JMAP, not a Google
OAuth IMAP/SMTP client: Stalwart documents JMAP JSON POST transport at
`backend/src/stalwart/stalwart.client.ts:4-14`, and James documents JMAP-native
reads and JMAP EmailSubmission at `backend/src/stalwart/james.client.ts:5-15`.

## Does trash replace `clean_delete`?

Not without changing the product contract. `clean_delete` is advertised as a
permanent-delete batch at `backend/src/mcp/mcp.service.ts:814-826` and
`backend/src/mcp/mcp-manifest.catalog.ts:1056-1058`; its implementation stages
`mode='delete'` at `backend/src/mcp/mcp.tools.ts:1548-1567`. Direct execution also
requires typed `ARCHIVE` confirmation and creates a verified archive before calling
the engine's delete operation at
`backend/src/connected-accounts/connected-accounts.service.ts:392-438`. The
approval execution path repeats the archive-then-`batchDelete` sequence at
`backend/src/connected-accounts/connected-accounts.service.ts:1131-1152`.

Trash can serve as a safer replacement only if Aaron accepts that `clean_delete`
no longer means permanent deletion and the approval, UI, audit, backup, and restore
wording are changed together. The engine already exposes a separate trash route at
`cleaner-engine/app.py:537-544`, while its delete route calls `batch_delete` at
`cleaner-engine/app.py:547-554`. The change must preserve the existing protection
and explicit-selection gates, not silently reinterpret a permanent-delete request.

## Smallest scope set and exact change points

For every currently shipped Gmail feature, including permanent cleanup, the
smallest scope set is the one-element set `{https://mail.google.com/}`. No narrower
set can authorize `batchDelete`. The current three-entry list is therefore
over-specified for method authorization but not over-privileged in its decisive
requirement: the full-mail scope is forced by that one feature.

If Aaron approves trash semantics for `clean_delete`, the smallest single-scope set
for the remaining shipped Gmail API surface is
`{https://www.googleapis.com/auth/gmail.modify}`. It covers the message label edits,
archive restore import, reads, and send path described above, per the documented
method scope alternatives. `gmail.readonly + gmail.send + gmail.labels` is not
enough because `batchModify` and `messages.import` still require `gmail.modify`.
`gmail.labels` is unnecessary because no label-resource endpoint is used.

The exact lines that would need review, but are intentionally unchanged here, are:

1. Replace the declaration at `cleaner-engine/providers/gmail_provider.py:70-77`.
2. Change the permanent-delete implementation at
   `cleaner-engine/providers/gmail_provider.py:666-674` and the engine route at
`cleaner-engine/app.py:547-554`, or retire that route in favor of the existing
trash route at `cleaner-engine/app.py:537-544`.
3. Change the staged mode and description at
   `backend/src/mcp/mcp.tools.ts:1548-1567` and
   `backend/src/mcp/mcp.service.ts:814-826`.
4. Change both direct and approval delete branches at
   `backend/src/connected-accounts/connected-accounts.service.ts:423-438` and
   `backend/src/connected-accounts/connected-accounts.service.ts:1131-1152`, including the archive/confirmation semantics if permanent delete
   is no longer offered. Update the user-facing descriptions at
   `docs/connect-your-mailbox.md:29-38` and
   `infrastructure/README-deploy.md:7-12`.

## Where the `google-gmail` Keycloak scope is declared

No realm export, infrastructure file, or documentation file in this clone declares
an alias named `google-gmail`. The application type permits the alias `google`, not
`google-gmail`, at `backend/src/auth/keycloak-broker.service.ts:9`; it dynamically
fetches `/broker/${alias}/token` at `backend/src/auth/keycloak-broker.service.ts:357-367`. The repository's only code-side
provider scope declaration is the Gmail `SCOPES` list at
`cleaner-engine/providers/gmail_provider.py:70-77`.

The deployment documentation says to add `gmail.modify` to the Google IdP but does
not contain a realm export or scope list at `infrastructure/README-deploy.md:7-12`.
The user documentation explicitly says the provider scopes depend on deployment
broker configuration at `docs/connect-your-mailbox.md:24-27`. Therefore the actual
Keycloak Google broker scope list, and any alias spelling such as `google-gmail`, is
outside this repository and must be located in the Keycloak realm configuration.

## Recommendation

Do not change the scope or behavior as part of verification preparation. Keep
`mail.google.com` while `clean_delete` remains a permanent `batchDelete` feature
(`cleaner-engine/providers/gmail_provider.py:666-674`).
Aaron should decide whether permanent deletion is a required shipped feature. If he
accepts trash-only cleanup, approve a separate design change that updates the
contract and both execution paths, then request only `gmail.modify` in the Gmail
provider and the external Keycloak broker configuration. The actual realm export
must be inspected before changing the broker, because this clone does not declare
`google-gmail` or its scope list.
