# App-only rollback of scheduled-send retries

Use this procedure before starting an Email-Ops app image that predates
`scheduled-send:<id>:retry:N`. That image only knows the first-attempt key
`scheduled-send:<id>`. A retry that may have reached the provider must be
resolved while the newer app is stopped; changing its attempt count or replaying
it under the old key can deliver a second copy.

## 1. Stop every scheduled-send claimant

`SchedulingWorker` calls `SchedulingService.fireDueScheduledSends` from every
backend process; there is no separate scheduler container. Stop or scale to zero
**all** backend replicas before querying or editing rows. This includes the
`email-ops-prod-backend` services in the your-host and app-server production Compose
stacks, `email-ops-backend` in the self-hosted/development stacks if they share
the database, and any extra backend replicas or manually started worker process.
Stop them through the deployment's service manager (`docker compose ... stop
email-ops-prod-backend` or `docker compose ... stop email-ops-backend` for the
applicable stack; scale the corresponding service to zero in an orchestrator).
Keep both old and new images stopped until step 4. Verify every process has
exited and no scheduler sweep or `fireDueScheduledSends` invocation is running.
`SCHEDULING_WORKER_DISABLED=true` prevents new ticks **after a restart**; setting
it on a running process does not stop an active sweep. The advisory lock alone
is not a quiesce mechanism.

Use an authorized database role that can read and update these RLS-fenced tables
across workspaces. Save the query output and provider evidence for each row.

## 2. Inventory every attempted active send and its actual keys

Run this read-only SQL after quiescing. It includes `PENDING` backoff rows whose
`sendAt` is in the future, stale or current `CLAIMED` rows, and first-attempt
rows with a recorded message even if their attempt count is zero. It prints one
line per key, including a line with a NULL message when no row matches. The
source is `email-ops-client` for human web sends, `scheduled-agent` for agents,
or the stored `creatorActor` for federation sends.

```sql
WITH candidates AS (
  SELECT s.*,
         CASE s."payload"->>'creatorPrincipal'
           WHEN 'agent' THEN 'scheduled-agent'
           WHEN 'federation' THEN s."payload"->>'creatorActor'
           ELSE 'email-ops-client'
         END AS source
  FROM scheduled_sends AS s
  WHERE s."state" IN ('PENDING', 'CLAIMED')
    AND (
      s."attemptCount" > 0
      OR EXISTS (
        SELECT 1 FROM email_messages AS first_message
        WHERE first_message."workspaceId" = s."workspaceId"
          AND first_message."externalRef" = 'scheduled-send:' || s."id"
      )
    )
), attempts AS (
  SELECT s.*, n AS attempt_no,
         'scheduled-send:' || s."id" ||
           CASE WHEN n > 1 THEN ':retry:' || n::text ELSE '' END AS attempt_key
  FROM candidates AS s
  CROSS JOIN LATERAL generate_series(1, GREATEST(s."attemptCount", 1)) AS n
)
SELECT a."id" AS scheduled_send_id, a."workspaceId", a."state",
       a."attemptCount", a."sendAt", a."claimedAt",
       (a."state" = 'PENDING' AND a."sendAt" > CURRENT_TIMESTAMP
         AND a."attemptCount" > 0) AS in_backoff,
       a.attempt_no, a.source AS external_source, a.attempt_key,
       m."id" AS message_id, m."status" AS message_status,
       m."sentAt" AS message_sent_at, m."providerMessageId",
       m."sendFailureReason"
FROM attempts AS a
LEFT JOIN email_messages AS m
  ON m."workspaceId" = a."workspaceId"
 AND m."externalSource" = a.source
 AND m."externalRef" = a.attempt_key
ORDER BY a."workspaceId", a."id", a.attempt_no;
```

Review **every** key for a scheduled row, not only its last key. `SENT` and
`DELIVERED` are delivery evidence; `FAILED` is a recorded failure;
`UNKNOWN_OUTCOME` or `QUEUED` may have reached the provider. A missing message
row, missing source, or other status is not proof of non-delivery. Check the
provider's Sent/submission record against the key and message ID where possible.
Include any first-attempt `QUEUED` or `UNKNOWN_OUTCOME` row in this review even
when `attemptCount` is zero. Do not send or retry a message to test it.

## 3. Resolve each row while the workers remain stopped

Record the evidence and the chosen message ID. For a delivered key (`SENT` or
`DELIVERED`, or provider-confirmed delivery), set the scheduled row `SENT` and
copy that message's send time. The scheduled table has no message foreign key;
retain the message ID in the incident record. For a confirmed-failed **last**
attempt, set `FAILED` only when every earlier key is also proven not delivered
and no key is `QUEUED`, `UNKNOWN_OUTCOME`, or otherwise unprovable. For any
unresolved key, including a first attempt, set `FAILED` with
`failureReason = 'send_outcome_unknown'`. This is a terminal, visible state;
the member sees “Outcome unknown, check Sent before retrying.” Never reset
`attemptCount`, edit `payload`, or rewrite an external key.

Apply each decision in a transaction with the row ID, workspace ID, current
state, and attempt count from the inventory as guards. Recheck the message and
provider evidence before committing. If the provider confirms delivery but the
local message is `QUEUED` or `UNKNOWN_OUTCOME`, first reconcile that message to
`SENT` with its verified send time. The following guarded update does that;
record the provider's confirmation alongside the transaction. Then use the
delivered template. Never turn a message into `SENT` based only on a submission
request.

```sql
BEGIN;
UPDATE email_messages
SET "status" = 'SENT', "sentAt" = '<provider-confirmed-time>'::timestamp
WHERE "id" = '<delivered-message-id>'
  AND "workspaceId" = '<workspace-id>'
  AND "status" IN ('QUEUED', 'UNKNOWN_OUTCOME')
RETURNING "id", "status", "sentAt", "providerMessageId";
-- Inspect the result. COMMIT only if exactly the intended message changed;
-- otherwise ROLLBACK and investigate.
```

The templates below assume the chosen delivered message already has status
`SENT` or `DELIVERED`. Run one template per scheduled row. Inspect its
`RETURNING` result and issue `COMMIT` only if exactly one intended row changed;
otherwise issue `ROLLBACK` and investigate.

```sql
-- Delivered: replace the placeholders with the recorded IDs and attempt count.
BEGIN;
UPDATE scheduled_sends AS s
SET "state" = 'SENT', "sentAt" = COALESCE(m."sentAt", m."updatedAt"),
    "claimedAt" = NULL, "failureReason" = NULL
FROM email_messages AS m
WHERE s."id" = '<scheduled-send-id>'
  AND s."workspaceId" = '<workspace-id>'
  AND s."state" IN ('PENDING', 'CLAIMED')
  AND s."attemptCount" = <inventoried-attempt-count>
  AND m."id" = '<delivered-message-id>'
  AND m."workspaceId" = s."workspaceId"
  AND m."status" IN ('SENT', 'DELIVERED')
RETURNING s."id", s."state", s."sentAt", m."id" AS message_id;
-- Inspect the result. Then COMMIT or ROLLBACK before starting another row.

-- Confirmed failure, or uncertainty: choose the reason from the evidence above.
BEGIN;
UPDATE scheduled_sends
SET "state" = 'FAILED', "sentAt" = NULL, "claimedAt" = NULL,
    "failureReason" = '<confirmed-failure-reason-or-send_outcome_unknown>'
WHERE "id" = '<scheduled-send-id>'
  AND "workspaceId" = '<workspace-id>'
  AND "state" IN ('PENDING', 'CLAIMED')
  AND "attemptCount" = <inventoried-attempt-count>
RETURNING "id", "state", "failureReason";
-- Inspect the result. Then COMMIT or ROLLBACK before starting another row.
```

Use `send_outcome_unknown` exactly for uncertainty. For proven failure, use a
documented failure reason or NULL; never label an unproved send as a confirmed
failure. The `COMMIT` / `ROLLBACK` commands are deliberately separate from the
templates so the affected row can be checked first.

Rerun the inventory SQL. It must return **no** unresolved attempted `PENDING`
or `CLAIMED` rows before proceeding. Preserve the query output, decisions,
message IDs, and update counts with the rollback record.

## 4. Start the old image

Start the old backend image only after step 3 is complete. Its scheduler ignores
terminal `SENT` and `FAILED` rows. An untouched `PENDING` row with no attempt
and no message can be claimed and sent under the first-attempt key. Any
`CLAIMED` row left behind would eventually be treated as stale and replayed;
any attempted `PENDING` row would get another claim. That is why neither may
remain unresolved at startup.
