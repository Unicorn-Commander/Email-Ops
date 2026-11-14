# Google Gmail scope minimum

Status: implemented on 2026-11-14. Gmail cleanup is Trash-only; Microsoft cleanup is unchanged.

## Conclusion

Gmail `clean_delete` now creates and verifies the existing archive, then adds the
`TRASH` label with `users.messages.batchModify`; it never calls
`users.messages.batchDelete`. A direct request for Gmail permanent deletion fails
clearly in the provider. Microsoft cleanup keeps its existing permanent-delete
and typed-`ARCHIVE` behavior. The requested Gmail OAuth scopes are now
`https://www.googleapis.com/auth/gmail.modify` and
`https://www.googleapis.com/auth/gmail.send`. The trade is that Gmail cleanup is
recoverable from Trash only until Gmail automatically empties it after 30 days.
The external IMAP/SMTP feature is unrelated to the Google OAuth scope: it uses a
separate mailbox username/password and raw SMTP authentication at
`backend/src/external-imap/imap-connection.ts:116-123` and
`backend/src/external-imap/smtp-connection.ts:151-181`.

## Gmail API inventory and documented minimums

The scope names below are the Google OAuth scope names. The method minimums are
from the Gmail API reference as remembered for this no-network review. "Per Google
docs" marks the well-known method authorization rule; the `gmail.metadata` and
attachment qualification is called out as uncertain where the code needs more than
metadata. A scope in a row is sufficient for that method, not necessarily for the
whole provider.

| Gmail method and use | Repository call sites | Minimum scope for this use |
| --- | --- | --- |
| `users.getProfile` for the profile and totals | `cleaner-engine/providers/gmail_provider.py:191-198` | `gmail.modify` in the requested set; narrower metadata access is not enough for the provider's other reads. |
| `users.messages.list` for stats, message listing, and inbound polling | `cleaner-engine/providers/gmail_provider.py:211-223`, `cleaner-engine/providers/gmail_provider.py:243-248`, `cleaner-engine/providers/gmail_provider.py:505-515` | `gmail.modify` in the requested set. The code supplies Gmail search `q`, so metadata-only access is not enough. |
| `users.messages.get` for metadata, full reader bodies, and raw export | `cleaner-engine/providers/gmail_provider.py:256-275`, `cleaner-engine/providers/gmail_provider.py:519-527`, `cleaner-engine/providers/gmail_provider.py:762-775` | `gmail.modify` in the requested set. Full and raw payloads require a body-capable read scope. |
| `users.threads.list` and `users.threads.get` for thread summaries, reader bodies, and reply headers | `cleaner-engine/providers/gmail_provider.py:375-394`, `cleaner-engine/providers/gmail_provider.py:435-450`, `cleaner-engine/providers/gmail_provider.py:631-639` | `gmail.modify` in the requested set because the code uses `q` and `format='full'`. |
| `users.messages.send` for new mail and replies | `cleaner-engine/providers/gmail_provider.py:621-628` | `gmail.send` is requested explicitly for outbound mail. |
| `users.messages.batchModify` for trash, archive, read/unread, star, spam, and restore | `cleaner-engine/providers/gmail_provider.py:655-664`, `cleaner-engine/providers/gmail_provider.py:676-694`, `cleaner-engine/providers/gmail_provider.py:696-707`, `cleaner-engine/providers/gmail_provider.py:709-720`, `cleaner-engine/providers/gmail_provider.py:722-739`, `cleaner-engine/providers/gmail_provider.py:741-760` | `gmail.modify`. `gmail.labels` is not a substitute: the code changes message labels through `messages.batchModify`, and it does not call a `users.labels.*` method. |
| Former `users.messages.batchDelete` permanent-cleanup path | `cleaner-engine/providers/gmail_provider.py:666-668` | No scope: the provider rejects this operation, and all shipped Gmail cleanup uses `batchModify` with `TRASH`. |
| `users.messages.import` for archive restore | `cleaner-engine/providers/gmail_provider.py:781-797`; the restore caller is `cleaner-engine/backup/manager.py:326-352` | `gmail.modify`. |
| `users.messages.attachments.get` for attachment bytes | `cleaner-engine/providers/gmail_provider.py:803-815` | `gmail.modify` in the requested set; returned attachment bytes require body-capable access. |

There is no `users.messages.delete` or `users.messages.trash` call. The provider
rejects its former permanent-delete method, and Gmail trash is implemented by
adding the `TRASH` label through `users.messages.batchModify` at
`cleaner-engine/providers/gmail_provider.py:655-664`; restore removes that label at
`cleaner-engine/providers/gmail_provider.py:741-760`.

The current OAuth list is `gmail.modify` and `gmail.send` at
`cleaner-engine/providers/gmail_provider.py:70-76`. `gmail.modify` covers every
remaining Gmail read, label edit, archive restore, and Trash operation in the
inventory; `gmail.send` remains explicit for outbound mail.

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

Yes. `clean_delete` retains `mode='delete'` so both direct and approval execution
create and verify the archive first, but Gmail persists the visible action as
Trash and calls `batchTrash`; Microsoft retains its existing `batchDelete` path.
The Gmail approval description states the 30-day Trash retention trade. Protection,
explicit selection, and human approval gates remain in place.

## Smallest scope set and exact change points

For the remaining shipped Gmail API surface, `gmail.modify` covers every read,
label edit, archive restore import, and Trash operation in the table. The shipped
request list is therefore `gmail.modify + gmail.send`: the send scope stays explicit
for outbound mail, while the former full-mail and redundant read-only entries are
gone.

The implemented change points are:

1. Replace the declaration and permanent-delete guard at
   `cleaner-engine/providers/gmail_provider.py:70-668`.
2. Change the staged action and description at
   `backend/src/mcp/mcp.tools.ts:1548-1567` and
   `backend/src/mcp/mcp.service.ts:814-826`.
3. Change both direct and approval delete branches at
   `backend/src/connected-accounts/connected-accounts.service.ts:423-438` and
   `backend/src/connected-accounts/connected-accounts.service.ts:1131-1168`,
   preserving archive-before-action and Microsoft behavior.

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

## Follow-up

The Keycloak Google broker scope must still be updated separately after merge;
this repository does not declare the realm export or its broker scope list.
