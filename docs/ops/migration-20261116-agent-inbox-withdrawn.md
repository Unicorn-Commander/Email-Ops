# Migration 20261116120000_agent_inbox_withdrawn (operator)

Adds one enum value, `WITHDRAWN`, to three Postgres enum types:
`AgentInboxState`, `EmailMessageStatus` and `AgentActionKind`, and one nullable
column, `agent_inbox_items.stagedByCredential`
(`backend/prisma/migrations/20261116120000_agent_inbox_withdrawn/migration.sql`).
Nothing is dropped or narrowed. All example people and hosts below are
fictional (example.com).

`stagedByCredential` records which authenticated credential staged a draft:
`pat:<token row id>` for a personal access token (the row id, never the token
or its hash) or `client:<client id>` for a service-account, client-credentials
or federation-actor token. Only that credential may withdraw the draft. Rows
from before this migration, and rows staged from a person's session, stay
`NULL`: they cannot be withdrawn through the API, only rejected by a reviewer.


## Apply order

1. Apply the migration (`npx prisma migrate deploy`) while the previous backend
   is still running. Adding an enum value is safe for a running process: it
   never reads a value that nobody has written yet.
2. Start the backend built from this change. From this moment the MCP tool
   `withdraw_agent_inbox_draft` writes `WITHDRAWN` rows.

## The lesson this migration is shaped by

A backend built from the previous schema fails every read that touches a row
carrying an enum value its generated Prisma client does not know. One such row
in `agent_inbox_items`, `email_messages` or `agent_action_events` makes the
listing, the detail, approve, reject and the activity feed answer 500 for the
whole workspace, not just for that row. So "roll the backend back" is not
enough once a single draft has been withdrawn, and Postgres cannot remove an
enum value in place.

Rehearsed on 2026-11-16 against a scratch Postgres 18 with the migration
applied and the previous Prisma client (generated before this change):

```
old client, row carries WITHDRAWN: read FAILED -> Invalid `prisma.agentInboxItem.findMany()` invocation ... Value 'WITHDRAWN' not found in enum 'EmailMessageStatus'
old client, after way-back SQL:    read OK -> item.state=REJECTED message.status=REJECTED event.kind=REJECTED note="[rollback 20261116120000_agent_inbox_withdrawn: was WITHDRAWN by the drafting application]"
```

The new column needs no rehearsal of its own: the previous Prisma client
selects columns by name and never reads one it does not know, so an extra
nullable column is invisible to it. The way-back below leaves the column in
place.

## Way back (rollback of the backend below this change)


Run this BEFORE starting the previous backend. It rewrites every row that
carries the new value to the nearest value the previous backend knows and
keeps a note so the history stays honest: a withdrawal was not a person's
rejection. The enum values themselves stay in the database (harmless: no row
uses them afterwards) and the migration row stays in `_prisma_migrations`.

```sql
BEGIN;
UPDATE "agent_inbox_items"
   SET "state" = 'REJECTED',
       "reviewNote" = concat_ws(' ', "reviewNote", '[rollback 20261116120000_agent_inbox_withdrawn: was WITHDRAWN by the drafting application]')
 WHERE "state" = 'WITHDRAWN';
UPDATE "email_messages"
   SET "status" = 'REJECTED'
 WHERE "status" = 'WITHDRAWN';
UPDATE "agent_action_events"
   SET "kind" = 'REJECTED',
       "detail" = concat_ws(' ', "detail", '[rollback 20261116120000_agent_inbox_withdrawn: was WITHDRAWN]')
 WHERE "kind" = 'WITHDRAWN';
COMMIT;
```

Check before starting the previous backend; all three must return 0:

```sql
SELECT count(*) FROM "agent_inbox_items"   WHERE "state"  = 'WITHDRAWN';
SELECT count(*) FROM "email_messages"      WHERE "status" = 'WITHDRAWN';
SELECT count(*) FROM "agent_action_events" WHERE "kind"   = 'WITHDRAWN';
```

What the previous backend then shows: those drafts as `rejected` with the
note above, no reviewer attributed (`reviewedByUcUid` stays null). Nothing is
sent either way: `REJECTED` is as terminal as `WITHDRAWN`.

## Rolling forward again

Nothing to undo. Rows rewritten by the way-back stay `REJECTED` (the note
records why); new withdrawals write `WITHDRAWN` again.
