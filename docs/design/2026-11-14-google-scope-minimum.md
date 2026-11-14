# Google Gmail scope minimum

Status: research only. No behavior change is included in this document.

## Conclusion

The current shipped `clean_delete` path permanently deletes Gmail messages through
`users.messages.batchDelete`, so the current code cannot drop
`https://mail.google.com/`. The external IMAP/SMTP feature is unrelated to the
Google OAuth scope: it uses a separate mailbox username/password and raw SMTP
authentication. If Aaron approves changing `clean_delete` to trash semantics, the
Gmail API surface can be served by `gmail.modify` alone, subject to the scope facts
and uncertainties recorded below.

## Inventory

TODO: record every Gmail API, IMAP, and SMTP operation with its minimum documented
scope and repository line references.

## Decision and change points

TODO: record the trash substitution, smallest scope set, and exact lines that would
change. Do not change those lines in this research task.

## Keycloak broker declaration

TODO: record where the `google-gmail` alias scope list is declared, or that it is
absent from this clone.

## Recommendation

TODO: final recommendation for Aaron.
