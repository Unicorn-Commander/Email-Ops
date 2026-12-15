/**
 * EO-ERASE-1 ledger row id prefix. The ledger reuses the agent_action_events
 * kind MAILBOX_ACCESS_REVOKED (no enum migration) with JSON detail kind
 * "person-erasure-v1"; its primary key is always this prefix plus the subject
 * hash. Readers that show events to workspace members exclude it by this id
 * (O1): the ledger is operator evidence, not workspace activity.
 */
export const PERSON_ERASURE_LEDGER_PREFIX = 'person-erasure-v1:';
