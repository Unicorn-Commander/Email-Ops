# Email-Ops customer data export and deletion

Evidence baseline: Email-Ops commit `6ad9f00` (local dispatcher checkout, read
2026-11-16). This section replaces the earlier public-copy section when Kit
folds it into the suite runbooks. It describes repository evidence, not deployed
state. No SQL, provider request, or operational command in this document has
been executed. There are exactly two operational sections below.

## EXPORT

### Engine, scope, and identity

The application uses PostgreSQL, database **`emailops`**, with the `public` schema.
Evidence: `backend/prisma/schema.prisma` datasource and
`docker-compose.selfhost.yml` at `6ad9f00`; the infrastructure your-host, your-host.prod,
and your-prod-host.prod compose files at `6ad9f00` also name `emailops`.
Connection configuration names are `DATABASE_URL` and `ADMIN_DATABASE_URL`;
never put their values in the export or ticket.

All table, column, enum, primary-key and relation references below inherit the
explicit model citation attached to their inventory query, including references
in the person matrix, redaction rules, deletion templates and read-back queries.
Those citations all mean `backend/prisma/schema.prisma` **at `6ad9f00`**, not a
future schema. Migration citations give additional SQL evidence.

- ORG: `workspaces.id` is the canonical workspace key, a string mirroring the
  registry workspace ID. `workspaces.opsCenterOrgId` is a nullable unique
  Ops-Center mapping. Resolve the supplied org ID through that mapping; do not
  assume the org ID equals the workspace ID. `parentWorkspaceId` is a soft
  string, not an FK or permission to include child workspaces. Evidence:
  `Workspace` and
  `backend/prisma/migrations/20261105150000_ops_center_org_workspace_mapping/migration.sql`
  at `6ad9f00`.
- PERSON: `users.id` is the local ID; `users.email` and nullable
  `users.keycloakId` are unique. Keycloak `sub` maps to `keycloakId`.
  `memberships` is keyed by `(userKey, workspaceId)` and has no FK to `users`.
  The canonical membership key is `keycloakId ?? id`; some ownership/actor
  paths accept either. `ucUid`/`actorUcUid` are attribution strings, not universal
  user FKs. Evidence: `User`, `Membership`,
  `backend/src/auth/auth.service.ts` and
  `backend/src/common/workspace/membership.service.ts` at `6ad9f00`.
- Do not delete a global identity merely because one org is leaving. Review
  other memberships internally without exporting those customers' rows.
  PATs belong to a global user, not an org; their `mailboxIds` can span workspaces.
- There are 42 current application tables. `connected_accounts` is **not** a
  current table: explicitly dropped by
  `backend/prisma/migrations/20260604010000_broker_tokens/migration.sql` at
  `6ad9f00`. Provider refresh credentials moved to `users.kcRefreshTokenEnc`.
  A deployment still containing the old table is schema drift: stop and obtain
  its actual migration inventory; do not silently omit it or guess its state.

The following are read-only SQL templates, with named bind placeholders rather
than executable shell commands. Fictional lookup examples only:

```sql
-- Workspace evidence: backend/prisma/schema.prisma, Workspace @ 6ad9f00.
SELECT "id", "opsCenterOrgId", "status", "calendarBackend"
FROM "workspaces"
WHERE "opsCenterOrgId" = '00000000-0000-4000-8000-000000000001';
-- User evidence: backend/prisma/schema.prisma, User @ 6ad9f00.
SELECT "id", "email", "keycloakId", "isActive"
FROM "users" WHERE lower("email") = 'ana@example.com';
```

Bind `:w` to the verified workspace ID, `:u` to the verified local user ID,
`:email` to `ana@example.com` in a rehearsal, and `:keys` to a text array of that
person's verified local ID and non-null Keycloak sub. Resolve ambiguous matches
before continuing. An org export must bind `:org_user_ids` to only the local IDs
of its members; a person export binds it to just `:u`. Do not discover global
users by dumping the whole table. Save the target workspace, user, membership,
mailbox, space and row IDs in an internal manifest before deleting anything.

Use an authorized read-only transaction/snapshot with the workspace RLS context
already established. The repo's `withWorkspace` sets transaction-local
`app.current_workspace` and `app.uc_uid`; scoped RLS policies use
`current_workspace_id()`. Verify the context against a known in-scope row.
A missing context produces false zero counts; do not disable RLS to compensate.
Control tables and global users still require explicit predicates. Evidence:
`backend/src/prisma/prisma.service.ts` and
`backend/prisma/migrations/20260603230300_suite_tenancy_rls_roles/migration.sql`
at `6ad9f00`. Actual deployment role/tenancy settings: **NOT FOUND** locally.

### Complete local-table export inventory

These queries produce **internal review candidates** for one ORG. For a PERSON,
append the predicate in the next matrix to the same query; retain the workspace
predicate. Never give a person the org-wide result. Queries intentionally use
explicit column projections. Free text, arrays, JSON and file bytes still need
content review before release. The manifest records rows withheld or partially
redacted, counts, object references and checksums. Global credential metadata is
internal only for an org request; release only a person's own authorized metadata.

```sql
-- workspaces: backend/prisma/schema.prisma:419, Workspace @ 6ad9f00.
SELECT t."id", t."slug", t."displayName", t."opsCenterOrgId", t."parentWorkspaceId", t."isolationMode", t."isolationTier", t."hipaaMode", t."gdprMode", t."dataResidency", t."status", t."agentsPaused", t."approvalKeywords", t."calendarBackend", t."entitlementCache", t."syncedAt", t."createdAt", t."updatedAt"
FROM "workspaces" t WHERE t."id" = :w;

-- memberships: backend/prisma/schema.prisma:487, Membership @ 6ad9f00.
SELECT t."userKey", t."workspaceId", t."role", t."status", t."mailboxScope", t."isDefault", t."createdAt"
FROM "memberships" t WHERE t."workspaceId" = :w;

-- invitations: backend/prisma/schema.prisma:510, Invitation @ 6ad9f00.
SELECT t."id", t."workspaceId", t."email", t."role", t."status", t."invitedByKey", t."createdAt", t."expiresAt", t."acceptedAt", t."acceptedByKey"
FROM "invitations" t WHERE t."workspaceId" = :w;

-- ui_commands: backend/prisma/schema.prisma:536, UiCommand @ 6ad9f00.
SELECT t."id", t."workspaceId", t."ucUid", t."kind", t."payload", t."createdAt", t."consumedAt"
FROM "ui_commands" t WHERE t."workspaceId" = :w;

-- users: backend/prisma/schema.prisma:558, User @ 6ad9f00.
SELECT t."id", t."email", t."username", t."firstName", t."lastName", t."avatarUrl", t."keycloakId", t."kcRefreshUpdatedAt", t."isActive", t."lastLoginAt", t."createdAt", t."updatedAt"
FROM "users" t WHERE t."id" = ANY(:org_user_ids);

-- personal_access_tokens: backend/prisma/schema.prisma:593, PersonalAccessToken @ 6ad9f00.
SELECT t."id", t."userId", t."name", t."scopes", t."mailboxIds", t."expiresAt", t."lastUsedAt", t."createdAt", t."revokedAt"
FROM "personal_access_tokens" t WHERE t."userId" = ANY(:org_user_ids);

-- mailbox_accounts: backend/prisma/schema.prisma:629, MailboxAccount @ 6ad9f00.
SELECT t."id", t."workspaceId", t."emailAddress", t."displayName", t."isDefault", t."postmarkLane", t."active", t."provider", t."ownerKind", t."ownerKey", t."kind", t."provisionState", t."inboundCursor", t."createdAt", t."updatedAt"
FROM "mailbox_accounts" t WHERE t."workspaceId" = :w;

-- external_imap_accounts: backend/prisma/schema.prisma:705, ExternalImapAccount @ 6ad9f00.
SELECT t."mailboxId", t."username", t."smtpUsername"
FROM "external_imap_accounts" t WHERE t."mailboxId" IN (SELECT "id" FROM "mailbox_accounts" WHERE "workspaceId" = :w);

-- calendar_device_keys: backend/prisma/schema.prisma:732, CalendarDeviceKey @ 6ad9f00.
SELECT t."id", t."workspaceId", t."mailboxId", t."label", t."davisAppId", t."createdById", t."createdAt", t."expiresAt", t."revokedAt"
FROM "calendar_device_keys" t WHERE t."workspaceId" = :w;

-- mail_signatures: backend/prisma/schema.prisma:759, MailSignature @ 6ad9f00.
SELECT t."id", t."workspaceId", t."mailboxAccountId", t."name", t."html", t."isDefault", t."createdAt", t."updatedAt"
FROM "mail_signatures" t WHERE t."workspaceId" = :w;

-- mail_vacation_settings: backend/prisma/schema.prisma:778, MailVacationSetting @ 6ad9f00.
SELECT t."id", t."workspaceId", t."mailboxAccountId", t."enabled", t."subject", t."bodyHtml", t."bodyText", t."startsAt", t."endsAt", t."createdAt", t."updatedAt"
FROM "mail_vacation_settings" t WHERE t."workspaceId" = :w;

-- mail_contacts: backend/prisma/schema.prisma:801, MailContact @ 6ad9f00.
SELECT t."id", t."workspaceId", t."mailboxAccountId", t."email", t."displayName", t."lastSeenAt", t."frequency", t."createdAt", t."updatedAt"
FROM "mail_contacts" t WHERE t."workspaceId" = :w;

-- email_messages: backend/prisma/schema.prisma:842, EmailMessage @ 6ad9f00.
SELECT t."id", t."workspaceId", t."mailboxAccountId", t."contactId", t."threadId", t."externalSource", t."externalRef", t."mode", t."status", t."direction", t."fromAddress", t."toAddress", t."subject", t."body", t."preview", t."toAddresses", t."ccAddresses", t."bccAddresses", t."bodyHtml", t."attachments", t."sendAt", t."kitId", t."standingApprovalId", t."spamScore", t."spamVerdict", t."inReplyToThreadId", t."providerMessageId", t."outboundMessageId", t."sendAttempts", t."sendFailureReason", t."actorUcUid", t."sentAt", t."createdAt", t."updatedAt"
FROM "email_messages" t WHERE t."workspaceId" = :w;

-- thread_dispositions: backend/prisma/schema.prisma:941, ThreadDisposition @ 6ad9f00.
SELECT t."id", t."workspaceId", t."threadId", t."disposition", t."setByUcUid", t."setByAgentKey", t."createdAt", t."updatedAt"
FROM "thread_dispositions" t WHERE t."workspaceId" = :w;

-- sender_policies: backend/prisma/schema.prisma:971, SenderPolicy @ 6ad9f00.
SELECT t."id", t."workspaceId", t."scope", t."pattern", t."kind", t."reason", t."setByUcUid", t."setByAgentKey", t."createdAt", t."updatedAt"
FROM "sender_policies" t WHERE t."workspaceId" = :w;

-- snoozed_threads: backend/prisma/schema.prisma:1000, SnoozedThread @ 6ad9f00.
SELECT t."id", t."workspaceId", t."mailboxId", t."threadId", t."snoozeUntil", t."subject", t."createdBy", t."state", t."createdAt"
FROM "snoozed_threads" t WHERE t."workspaceId" = :w;

-- scheduled_sends: backend/prisma/schema.prisma:1025, ScheduledSend @ 6ad9f00.
SELECT t."id", t."workspaceId", t."mailboxId", t."payload", t."sendAt", t."state", t."createdBy", t."createdAt", t."claimedAt", t."sentAt"
FROM "scheduled_sends" t WHERE t."workspaceId" = :w;

-- outbound_attachments: backend/prisma/schema.prisma:1050, OutboundAttachment @ 6ad9f00.
SELECT t."id", t."workspaceId", t."mailboxId", t."filename", t."mimeType", t."size", t."bytes", t."createdAt"
FROM "outbound_attachments" t WHERE t."workspaceId" = :w;

-- agent_send_kits: backend/prisma/schema.prisma:1071, AgentSendKit @ 6ad9f00.
SELECT t."kitId", t."workspaceId", t."state", t."expiredFromState", t."title", t."proposedBy", t."proposedAt", t."approvedBy", t."approvedAt", t."rejectedBy", t."rejectedAt", t."note", t."returnNote", t."returnedBy", t."returnedAt", t."supersededByKitId", t."templateSha256", t."bodyTemplate", t."placeholderRules", t."optionalLines", t."subjects", t."recipients", t."fromAddress", t."capPerDay", t."expiresAt"
FROM "agent_send_kits" t WHERE t."workspaceId" = :w;

-- suppressed_recipients: backend/prisma/schema.prisma:1109, SuppressedRecipient @ 6ad9f00.
SELECT t."id", t."workspaceId", t."email", t."reason", t."source", t."note", t."createdAt"
FROM "suppressed_recipients" t WHERE t."workspaceId" = :w;

-- unsubscribe_tokens: backend/prisma/schema.prisma:1125, UnsubscribeToken @ 6ad9f00.
SELECT t."id", t."workspaceId", t."email", t."kitId", t."messageId", t."createdAt", t."usedAt"
FROM "unsubscribe_tokens" t WHERE t."workspaceId" = :w;

-- mail_rules: backend/prisma/schema.prisma:1150, MailRule @ 6ad9f00.
SELECT t."id", t."workspaceId", t."mailboxId", t."name", t."enabled", t."priority", t."match", t."actions", t."hitCount", t."lastHitAt", t."createdBy", t."createdAt", t."updatedAt"
FROM "mail_rules" t WHERE t."workspaceId" = :w;

-- mail_rule_forwards: backend/prisma/schema.prisma:1176, MailRuleForward @ 6ad9f00.
SELECT t."id", t."workspaceId", t."ruleId", t."messageId", t."createdAt"
FROM "mail_rule_forwards" t WHERE t."workspaceId" = :w;

-- mail_domains: backend/prisma/schema.prisma:1200, MailDomain @ 6ad9f00.
SELECT t."id", t."workspaceId", t."domain", t."verified", t."verificationRequestedAt", t."verifiedAt", t."lastVerificationCheckAt", t."lastVerificationError", t."createdAt", t."updatedAt"
FROM "mail_domains" t WHERE t."workspaceId" = :w;

-- trusted_correspondents: backend/prisma/schema.prisma:1236, TrustedCorrespondent @ 6ad9f00.
SELECT t."id", t."workspaceId", t."address", t."scope", t."source", t."approvalCount", t."lastApprovedAt", t."addedByUcUid", t."addedByAgentKey", t."note", t."createdAt", t."updatedAt"
FROM "trusted_correspondents" t WHERE t."workspaceId" = :w;

-- agent_inbox_items: backend/prisma/schema.prisma:1289, AgentInboxItem @ 6ad9f00.
SELECT t."id", t."workspaceId", t."messageId", t."smsMessageId", t."kind", t."approvalTier", t."approvalReason", t."payload", t."state", t."draftedBy", t."summary", t."reviewedByUcUid", t."reviewedAt", t."reviewNote", t."bodySha256", t."sentBodySha256", t."editedBeforeSend", t."factualCorrection", t."createdAt", t."updatedAt"
FROM "agent_inbox_items" t WHERE t."workspaceId" = :w;

-- sms_accounts: backend/prisma/schema.prisma:1351, SmsAccount @ 6ad9f00.
SELECT t."id", t."workspaceId", t."phoneNumber", t."displayName", t."isDefault", t."active", t."ownerKind", t."ownerKey", t."provisionState", t."createdAt", t."updatedAt"
FROM "sms_accounts" t WHERE t."workspaceId" = :w;

-- sms_messages: backend/prisma/schema.prisma:1384, SmsMessage @ 6ad9f00.
SELECT t."id", t."workspaceId", t."smsAccountId", t."contactId", t."threadId", t."externalSource", t."externalRef", t."mode", t."status", t."direction", t."fromPhoneNumber", t."toPhoneNumber", t."body", t."preview", t."providerMessageId", t."actorUcUid", t."sentAt", t."receivedAt", t."createdAt", t."updatedAt"
FROM "sms_messages" t WHERE t."workspaceId" = :w;

-- agents: backend/prisma/schema.prisma:1446, Agent @ 6ad9f00.
SELECT t."id", t."workspaceId", t."key", t."displayName", t."description", t."avatarUrl", t."mailboxAccountId", t."autonomyLevel", t."recipientPolicy", t."active", t."tier", t."managerAgentKey", t."brigadeAgentId", t."paused", t."createdAt", t."updatedAt"
FROM "agents" t WHERE t."workspaceId" = :w;

-- agent_mailboxes: backend/prisma/schema.prisma:1499, AgentMailbox @ 6ad9f00.
SELECT t."id", t."workspaceId", t."agentId", t."mailboxAccountId", t."access", t."isPrimary", t."createdAt", t."updatedAt"
FROM "agent_mailboxes" t WHERE t."workspaceId" = :w;

-- agent_action_events: backend/prisma/schema.prisma:1535, AgentActionEvent @ 6ad9f00.
SELECT t."id", t."workspaceId", t."kind", t."agentKey", t."onBehalfOfAgentKey", t."messageId", t."actorUcUid", t."detail", t."createdAt"
FROM "agent_action_events" t WHERE t."workspaceId" = :w;

-- provisioning_policies: backend/prisma/schema.prisma:1566, ProvisioningPolicy @ 6ad9f00.
SELECT t."workspaceId", t."humanMailboxCreateMode", t."humanMailboxEditMode", t."agentMailboxCreateMode", t."agentMailboxEditMode", t."agentCreateMode", t."agentEditMode", t."approverMinRole", t."allowSelfServiceOwnMailbox", t."maxMailboxesPerWorkspace", t."maxAgentsPerWorkspace", t."updatedByUcUid", t."createdAt", t."updatedAt"
FROM "provisioning_policies" t WHERE t."workspaceId" = :w;

-- mailbox_provisioning_requests: backend/prisma/schema.prisma:1599, MailboxProvisioningRequest @ 6ad9f00.
SELECT t."id", t."workspaceId", t."kind", t."action", t."state", t."payload", t."targetId", t."summary", t."requestedByUcUid", t."requestedByAgentKey", t."reviewedByUcUid", t."reviewedAt", t."reviewNote", t."appliedRefId", t."appliedAt", t."failureReason", t."createdAt", t."updatedAt"
FROM "mailbox_provisioning_requests" t WHERE t."workspaceId" = :w;

-- cleanup_batches: backend/prisma/schema.prisma:1636, CleanupBatch @ 6ad9f00.
SELECT t."id", t."workspaceId", t."provider", t."action", t."mode", t."state", t."criteria", t."plan", t."result", t."backupRef", t."backupVerified", t."archiveBucket", t."archiveKey", t."archiveBytes", t."archiveSha256", t."archiveExpiresAt", t."archiveRetained", t."restoredAt", t."requestedByUcUid", t."approvedByUcUid", t."agentInboxItemId", t."summary", t."params", t."createdAt", t."updatedAt", t."completedAt", t."undoneAt"
FROM "cleanup_batches" t WHERE t."workspaceId" = :w;

-- email_engagement_events: backend/prisma/schema.prisma:1708, EmailEngagementEvent @ 6ad9f00.
SELECT t."id", t."workspaceId", t."emailMessageId", t."provider", t."providerEventId", t."recordType", t."normalizedKind", t."occurredAt", t."raw", t."createdAt", t."updatedAt"
FROM "email_engagement_events" t WHERE t."workspaceId" = :w;

-- spaces: backend/prisma/schema.prisma:1768, Space @ 6ad9f00.
SELECT t."id", t."workspaceId", t."ownerKey", t."visibility", t."name", t."color", t."icon", t."sortOrder", t."createdAt", t."updatedAt"
FROM "spaces" t WHERE t."workspaceId" = :w;

-- space_mailboxes: backend/prisma/schema.prisma:1798, SpaceMailbox @ 6ad9f00.
SELECT t."spaceId", t."mailboxAccountId"
FROM "space_mailboxes" t WHERE t."spaceId" IN (SELECT "id" FROM "spaces" WHERE "workspaceId" = :w);

-- space_agents: backend/prisma/schema.prisma:1813, SpaceAgent @ 6ad9f00.
SELECT t."spaceId", t."agentId"
FROM "space_agents" t WHERE t."spaceId" IN (SELECT "id" FROM "spaces" WHERE "workspaceId" = :w);

-- standing_approvals: backend/prisma/schema.prisma:1833, StandingApproval @ 6ad9f00.
SELECT t."id", t."workspaceId", t."campaignKey", t."mailboxId", t."fromAddress", t."templateSha256", t."bodyTemplate", t."placeholderRules", t."optionalLines", t."subjects", t."recipientRules", t."capPerDay", t."expiresAt", t."createdBy", t."requestedBy", t."createdAt", t."approvedBy", t."approvedAt", t."revokedBy", t."revokedAt"
FROM "standing_approvals" t WHERE t."workspaceId" = :w;

-- standing_approval_uses: backend/prisma/schema.prisma:1866, StandingApprovalUse @ 6ad9f00.
SELECT t."messageId", t."workspaceId", t."approvalId", t."reservedAt"
FROM "standing_approval_uses" t WHERE t."workspaceId" = :w;

-- approval_links: backend/prisma/schema.prisma:1878, ApprovalLink @ 6ad9f00.
SELECT t."workspaceId", t."kind", t."targetId", t."definitionSha256", t."expiresAt", t."consumedAt", t."createdAt"
FROM "approval_links" t WHERE t."workspaceId" = :w;

-- approval_sessions: backend/prisma/schema.prisma:1894, ApprovalSession @ 6ad9f00.
SELECT t."workspaceId", t."userId", t."expiresAt", t."revokedAt", t."createdAt"
FROM "approval_sessions" t WHERE t."workspaceId" = :w;
```

### Person predicates and unstructured-data review

For each row below, append `AND (<predicate>)` to its inventory query. `t` is the
query alias. Array parameters are typed text arrays of **verified IDs within
`:w`**, frozen in the manifest, not subqueries re-evaluated after parent deletion.
`:mailboxes` contains personally owned mailboxes (`ownerKind = 'HUMAN'` and
`ownerKey = ANY(:keys)`) plus separately verified personal email-address matches;
address equality alone does not establish ownership of a shared mailbox.
`:spaces` contains personal spaces owned by `:keys`. Resolve `:messages` using
the email predicate below, and `:sms_messages` using its SMS predicate.
`:agents`, `:kits`, `:approvals`, `:rules`, and `:threads` require review of the
same-workspace relationships and content; an actor or recipient match does not
make the entire shared resource the person's property.

For any table with an `id`, also review additional IDs found in text/JSON as
`:review_ids_<table>` and OR `t."id" = ANY(:review_ids_<table>)` into its person
predicate. These are selected by an authorized internal content review, never a
cross-workspace scan or an automatic substring-delete rule. For `agent_send_kits`
use `kitId` instead. An absent direct identity key means **NOT FOUND**, not that
no personal data exists. The common column evidence is each model's inventory
citation at `6ad9f00`.

| Table(s) | Person candidate predicate or documented limit |
| --- | --- |
| `workspaces` | `t."id" = :w`; only necessary workspace context, redact other members' data in `entitlementCache`/`approvalKeywords`. |
| `users` | `t."id" = :u`. |
| `personal_access_tokens` | `t."userId" = :u`; remove other workspaces' `mailboxIds` from released metadata. |
| `memberships` | `t."userKey" = ANY(:keys)`. |
| `invitations` | `lower(t."email") = :email OR t."invitedByKey" = ANY(:keys) OR t."acceptedByKey" = ANY(:keys)`; inviter matches may need partial redaction. |
| `ui_commands` | `t."ucUid" = ANY(:keys)`; review `payload`. |
| `mailbox_accounts` | `t."id" = ANY(:mailboxes) OR t."ownerKey" = ANY(:keys)`; distinguish human ownership from agent keys. |
| `external_imap_accounts` | `t."mailboxId" = ANY(:mailboxes)`; credentials never exported. |
| `calendar_device_keys` | `t."mailboxId" = ANY(:mailboxes) OR t."createdById" = ANY(:keys)`; creation attribution may be shared. |
| `mail_signatures`, `mail_vacation_settings` | `t."mailboxAccountId" = ANY(:mailboxes)`; also inspect shared-mailbox signature/vacation content. |
| `mail_contacts` | `t."mailboxAccountId" = ANY(:mailboxes) OR lower(t."email") = :email`. |
| `email_messages` | `t."mailboxAccountId" = ANY(:mailboxes) OR t."actorUcUid" = ANY(:keys) OR lower(t."fromAddress") = :email OR lower(t."toAddress") = :email OR EXISTS (SELECT 1 FROM unnest(t."toAddresses" || t."ccAddresses" || t."bccAddresses") a(address) WHERE lower(a.address) = :email)`; inspect bodies, attachments and previews too. |
| `thread_dispositions` | `t."setByUcUid" = ANY(:keys) OR t."threadId" = ANY(:threads)`. |
| `sender_policies` | `t."setByUcUid" = ANY(:keys) OR (t."scope" = 'ADDRESS' AND lower(t."pattern") = :email)`; domain rules may be shared. |
| `snoozed_threads`, `scheduled_sends`, `mail_rules` | `t."mailboxId" = ANY(:mailboxes) OR t."createdBy" = ANY(:keys)`; review subject, payload, matches and actions. |
| `outbound_attachments` | `t."mailboxId" = ANY(:mailboxes)`; also inspect selected message attachment references and shared files. |
| `agent_send_kits` | `t."kitId" = ANY(:kits) OR t."proposedBy" = ANY(:keys) OR t."approvedBy" = ANY(:keys) OR t."rejectedBy" = ANY(:keys) OR t."returnedBy" = ANY(:keys) OR lower(t."fromAddress") = :email OR EXISTS (SELECT 1 FROM unnest(t."recipients") a(address) WHERE lower(a.address) = :email)`. |
| `suppressed_recipients`, `unsubscribe_tokens` | `lower(t."email") = :email`. |
| `mail_rule_forwards` | `t."ruleId" = ANY(:rules) OR t."messageId" = ANY(:messages)`; `messageId` is a soft reference. |
| `mail_domains` | Direct person key **NOT FOUND**; `t."id" = ANY(:review_ids_mail_domains)` only after verified scope review. Domain ownership is not individual ownership. |
| `trusted_correspondents` | `t."addedByUcUid" = ANY(:keys) OR (t."scope" = 'ADDRESS' AND lower(t."address") = :email)`. |
| `agent_inbox_items` | `t."messageId" = ANY(:messages) OR t."smsMessageId" = ANY(:sms_messages) OR t."reviewedByUcUid" = ANY(:keys)`; inspect `draftedBy`, summary, payload and review notes for additional matches, without assuming an agent slug is a human ID. |
| `sms_accounts` | `t."ownerKind" = 'HUMAN' AND t."ownerKey" = ANY(:keys)`; save selected IDs as `:sms_accounts`. |
| `sms_messages` | `t."smsAccountId" = ANY(:sms_accounts) OR t."actorUcUid" = ANY(:keys) OR t."fromPhoneNumber" = ANY(:verified_phones) OR t."toPhoneNumber" = ANY(:verified_phones)`; user-to-phone/contact-ID mapping **NOT FOUND**, obtain verified scope, never infer it from email. |
| `agents` | Direct human-owner FK **NOT FOUND**; `t."id" = ANY(:agents)` after mailbox/provenance and content review. |
| `agent_mailboxes` | `t."mailboxAccountId" = ANY(:mailboxes) OR t."agentId" = ANY(:agents)`. |
| `agent_action_events` | `t."actorUcUid" = ANY(:keys) OR t."messageId" = ANY(:messages)`; review `detail`. |
| `provisioning_policies` | `t."updatedByUcUid" = ANY(:keys)`; shared policy, only release necessary attribution. |
| `mailbox_provisioning_requests` | `t."requestedByUcUid" = ANY(:keys) OR t."reviewedByUcUid" = ANY(:keys) OR t."targetId" = ANY(:mailboxes) OR t."appliedRefId" = ANY(:mailboxes)`; inspect payload and notes. |
| `cleanup_batches` | `t."requestedByUcUid" = ANY(:keys) OR t."approvedByUcUid" = ANY(:keys)`; inspect criteria, plan, result, params and archive contents for further matches. |
| `email_engagement_events` | `t."emailMessageId" = ANY(:messages)`; inspect `raw` for addresses and recipient/IP metadata. |
| `spaces` | `t."ownerKey" = ANY(:keys)`; inspect shared-space names separately. |
| `space_mailboxes` | `t."spaceId" = ANY(:spaces) OR t."mailboxAccountId" = ANY(:mailboxes)`. |
| `space_agents` | `t."spaceId" = ANY(:spaces) OR t."agentId" = ANY(:agents)`. |
| `standing_approvals` | `t."mailboxId" = ANY(:mailboxes) OR t."createdBy" = ANY(:keys) OR t."requestedBy" = ANY(:keys) OR t."approvedBy" = ANY(:keys) OR t."revokedBy" = ANY(:keys) OR lower(t."fromAddress") = :email`; inspect recipient rules/templates. |
| `standing_approval_uses` | `t."messageId" = ANY(:messages) OR t."approvalId" = ANY(:approvals)`. |
| `approval_links` | `t."targetId" = ANY(:kits) OR t."targetId" = ANY(:approvals)`; `targetId` has no FK. Recipient identity is hashed, not a direct person FK. |
| `approval_sessions` | `t."userId" = :u`; session ID is excluded from released output. |

Bodies, JSON, notes, names and binaries can contain a person without a structural
key. A complete person export therefore needs content review across the scoped
inventory and providers. An authoritative automated person-content index is
**NOT FOUND**. Record unmatched/ambiguous content as an unresolved part of the
request, not a zero result. Never include another customer's row, even if its
recipient happens to be `ana@example.com`.

### Redactions and file/object inventory

Never release credential fields: `users.passwordHash`, `kcRefreshTokenEnc`;
`personal_access_tokens.tokenHash`, `tokenPrefix`; `invitations.tokenHash`;
`unsubscribe_tokens.tokenHash`; `mailbox_accounts.secretRef`;
`sms_accounts.secretRef`; `external_imap_accounts.encryptedPassword`,
`smtpEncryptedPassword`; or `mail_domains.verificationToken`. The queries omit
these plus `approval_sessions.id`, `approval_links.id`,
`agent_inbox_items.stagedByCredential` and recipient hashes. Session/link identifiers (components of signed credentials) and
hashes stay in the restricted internal deletion manifest where needed; never in
the customer bundle. Stable relational IDs are not authentication keys and may
remain when required to interpret the export. Hashes of content are not a
license to disclose other people's content. Evidence: inventory models and
`backend/src/approvals/approval-tokens.service.ts`,
`approval-links.service.ts` and `approval-session.service.ts` at `6ad9f00`.

Review **every** free-form string, JSON/array and file for embedded bearer URLs,
ICS feed tokens, API keys, passwords, authorization headers, credential refs and
other customers' details. In particular review message attachments/bodies,
engagement `raw`, cleanup plan/result/params, provisioning payloads, UI payloads,
recipient policies/rules and templates. Do not serialize arbitrary rows with
`SELECT *` or hand out database dumps. An org's global user/PAT information can
expose another org; redact or omit it. Only environment variable **names**, never
values, belong in runbook evidence.

| Store | What to export and evidence at `6ad9f00` |
| --- | --- |
| PostgreSQL attachment bytes | `outbound_attachments.bytes` contains uploads, with `filename`, `mimeType`, `size`, `mailboxId`, `workspaceId`. Export the approved bytes with their metadata and checksum. `email_messages.attachments` also holds attachment JSON; preserve only scoped content/references. Evidence: `OutboundAttachment`, `EmailMessage`, `backend/src/email/compose-attachments.ts`. No separate upload object store is established by these paths. |
| Garage/S3 cleanup archives | ZIP of `messages/*.eml` plus `manifest.json`, created through temporary files. Locate using `cleanup_batches.archiveBucket`, `archiveKey`, `backupRef`, `archiveSha256`, `archiveRetained`, `archiveExpiresAt`; never guess ownership from a filename alone. Default bucket `email-ops-archives`, overridden by `GARAGE_ARCHIVE_BUCKET`; object pattern `workspaces/{workspaceId}/archives/{provider}/{batchId}-{timestamp}.eml.zip`. Evidence: `CleanupBatch`, `backend/src/connected-accounts/archive-storage.service.ts`, `backend/src/connected-accounts/connected-accounts.service.ts` (`archiveKey`), `cleaner-engine/backup/manager.py`. Credential configuration names: `GARAGE_S3_ACCESS_KEY`, `GARAGE_S3_SECRET_KEY`, `GARAGE_S3_ENDPOINT`, `GARAGE_S3_REGION`. Export approved MIME content, never signed download URLs. |
| Cleaner local backups | `create_backup` writes `messages/{message-id}.json` and `manifest.json` to a caller-specified path or `~/.email-cleaner/data/backups/backup-{timestamp}`. Evidence: `cleaner-engine/backup/manager.py`. Complete persistent path-to-person/workspace index: **NOT FOUND**; use saved `backupRef` plus verified manifests, and report unidentified backups. |
| Provider mail, attachments and SMS | Local rows are not the entire provider mailbox. Stalwart/JMAP, James, Gmail, Microsoft 365, external IMAP/SMTP and outbound/SMS providers require their own scoped inventory and export. Evidence: `backend/src/connected-accounts/connected-accounts.service.ts`, `backend/src/email/email.service.ts`, `backend/src/sms/sms.service.ts`, `MailboxAccount`, `ExternalImapAccount`, `SmsAccount`. Their database schemas and complete account purge SQL: **NOT FOUND** here. Do not run SQL invented for those systems. |
| Calendar events, ICS and feeds | `workspaces.calendarBackend` selects legacy/core. Legacy CalDAV writes `{uid}.ics`; core operations and feed-link create/rotate/revoke are delegated upstream. Evidence: `backend/src/calendar/caldav.client.ts`, `calendar.service.ts`, `calendar.controller.ts`, `core.client.ts`. Local event/feed tables: **NOT FOUND**. Export scoped calendar content via the owning service and omit secret feed URLs. Calendar-Core database engine/name/schema: **NOT FOUND** in this repo. |
| Davis database and volumes | Compose selects PostgreSQL (`DAVIS_POSTGRES_DB` names the database), or the MariaDB overlay (`DAVIS_MARIADB_DATABASE`). The checked-in `.env.example` names the database `davis` for both engines; deployed names and upstream table/column/FK definitions are **NOT FOUND**. Names here are repository examples, not deployment verification. `mail_calendar_davis_postgres_data`, `mail_calendar_davis_www` are configured volumes; the MariaDB overlay uses `mail_calendar_davis_mariadb_data`. Evidence: `infrastructure/calendar/davis/docker-compose.yml`, `docker-compose.mariadb.yml`, `.env.example`. Whole volumes contain multiple principals and must never be a customer export. |
| Calendar key caches | Backend credentials are cached in process memory keyed by workspace/login; device metadata is in `calendar_device_keys` while Davis owns the secret. Bridge idempotency responses, including minted secret material, are cached as JSON/locks for a 600-second window at `BRIDGE_IDEMPOTENCY_DIR` or `/tmp/email-ops-bridge-idempotency`; expiry purging is request-driven. Evidence: `backend/src/calendar/bridge-calendar-credentials.ts`, `calendar-devices.service.ts`, `infrastructure/calendar/davis/bridge/src/BridgeApplication.php`. These are credential stores, not exportable files. |
| Database backups | Davis backup script writes PostgreSQL `.dump` or MariaDB `.sql` files under `BACKUP_DIR`, optionally copies via `BACKUP_RSYNC_TARGET`, and retains `BACKUP_RETENTION_COUNT` per database (default 14 copies). It also backs up the James database selected by `JAMES_POSTGRES_DB`. Evidence: `infrastructure/calendar/davis/scripts/backup.sh`. Application PostgreSQL data is volume-backed in `docker-compose.selfhost.yml`. Tenant-selective purge/restore suppression for these backups: **NOT FOUND**. Never export a shared dump/volume. |
| Signed legal documents, certificates, accounting records | Dedicated tables or a legal retention schedule: **NOT FOUND** in `backend/prisma/schema.prisma`, migrations and the storage paths above. Mail bodies/attachments/archives may nevertheless contain such documents; content classification must identify held rows/objects. `mail_signatures` is an email-signature editor table, not evidence of legally signed documents. TLS issuance tooling in `infrastructure/calendar/davis/scripts/issue-cert.sh` is infrastructure tooling, not a customer certificate ledger. |

## DELETION

### Revoke access first, then erase only approved data

This is a reviewable procedure, not a deployed deletion endpoint. Required order:
finish and verify the scoped export, revoke access and freeze writers, record
retention decisions, then perform local deletion in a transaction. The requested
operator label applies to **every** mutation below:
**WRITE: run only inside a transaction after the export ran**.

Before row deletion, the owning operators must block new login/reprovisioning,
revoke relevant upstream sessions/provider grants, disable pending sends and
approval routes, and stop target writes from jobs, webhooks and ingestion. Do
not disable an entire shared provider account or a multi-org human identity for
an org-only request. `agentsPaused` blocks agent compose/send but is not a full
freeze; human approvals can still send. Membership checks depend on
`EMAIL_OPS_TENANCY_ENABLED`, and access-list/entitlement provisioning may reseed
access. Preserve revoked membership tombstones until reseeding is prevented.
Evidence: `Workspace`, `backend/src/common/workspace/membership.service.ts`,
`backend/src/auth/auth.service.ts`, `backend/src/auth/pat.service.ts` and
`backend/src/connected-accounts/connected-accounts.service.ts` at `6ad9f00`.
Complete upstream offboarding/freeze procedure: **NOT FOUND**; do not call local
row deletion proof of revoked provider access.

Bind `:operator_key` to the verified acting operator identity; it is not a secret.
The following revocation templates are separate, committed preparations before
the erasure transaction; each must itself run inside a transaction after export.
ORG uses every in-scope row; PERSON narrows each predicate to the approved key
manifest. Never use the org-wide templates for a person request unchanged.

```sql
-- WRITE: run only inside a transaction after the export ran
-- ORG only. Workspace @ backend/prisma/schema.prisma:419, 6ad9f00.
UPDATE "workspaces" SET "status" = 'deleting', "agentsPaused" = true WHERE "id" = :w;
-- WRITE: run only inside a transaction after the export ran
-- Membership @ backend/prisma/schema.prisma:487, 6ad9f00. ORG: all target member keys.
-- A removal is a REVOKED row stamped with the DATABASE clock ("revokedAt", UTC):
-- the stamp is what refuses an older invitation or re-add. A REVOKED row with no
-- stamp is closed to every way back until it is stamped. :revoke_member_keys must
-- hold EVERY key of each person, "users"."id" AND "users"."keycloakId" (a linked
-- account may have a row under each); a person with no row yet gets one.
-- Truncate the UTC database clock to milliseconds before assignment; never round.
-- Advance an elapsed fence at millisecond precision so a later removal cannot
-- be mistaken for an earlier bootstrap prune during undo. Keep future fences.
UPDATE "memberships" SET "status" = 'REVOKED', "isDefault" = false, "revokedAt" = GREATEST("revokedAt", date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC'), CASE WHEN "revokedAt" <= date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC') THEN "revokedAt" + interval '1 millisecond' END)
WHERE "workspaceId" = :w AND "userKey" = ANY(:revoke_member_keys);
-- WRITE: run only inside a transaction after the export ran
INSERT INTO "memberships" ("userKey", "workspaceId", "role", "status", "isDefault", "createdAt", "revokedAt") SELECT k, :w, 'VIEWER', 'REVOKED', false, date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC'), date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC') FROM unnest(:revoke_member_keys) AS k ON CONFLICT ("userKey", "workspaceId") DO NOTHING;
-- WRITE: run only inside a transaction after the export ran
-- Invitation @ backend/prisma/schema.prisma:510, 6ad9f00.
UPDATE "invitations" SET "status" = 'REVOKED'
WHERE "workspaceId" = :w AND "id" = ANY(:revoke_invitation_ids);
-- WRITE: run only inside a transaction after the export ran
-- ApprovalSession @ backend/prisma/schema.prisma:1894, 6ad9f00.
UPDATE "approval_sessions" SET "revokedAt" = CURRENT_TIMESTAMP
WHERE "workspaceId" = :w AND "userId" = ANY(:revoke_session_user_ids);
-- WRITE: run only inside a transaction after the export ran
-- ApprovalLink @ backend/prisma/schema.prisma:1878, 6ad9f00. Consumed links cannot be reused.
UPDATE "approval_links" SET "consumedAt" = CURRENT_TIMESTAMP
WHERE "workspaceId" = :w AND "id" = ANY(:revoke_link_ids);
-- WRITE: run only inside a transaction after the export ran
-- StandingApproval @ backend/prisma/schema.prisma:1833, 6ad9f00. Set both CHECK-paired columns.
UPDATE "standing_approvals" SET "revokedAt" = CURRENT_TIMESTAMP, "revokedBy" = :operator_key
WHERE "workspaceId" = :w AND "id" = ANY(:revoke_approval_ids);
-- WRITE: run only inside a transaction after the export ran
-- ScheduledSend @ backend/prisma/schema.prisma:1025, 6ad9f00. Quiesce claimed work first.
UPDATE "scheduled_sends" SET "state" = 'CANCELLED'
WHERE "workspaceId" = :w AND "id" = ANY(:revoke_scheduled_ids) AND "state" IN ('PENDING', 'CLAIMED');
-- WRITE: run only inside a transaction after the export ran
-- MailboxAccount @ backend/prisma/schema.prisma:629, 6ad9f00.
UPDATE "mailbox_accounts" SET "active" = false
WHERE "workspaceId" = :w AND "id" = ANY(:revoke_mailbox_ids);
-- WRITE: run only inside a transaction after the export ran
-- SmsAccount @ backend/prisma/schema.prisma:1351, 6ad9f00.
UPDATE "sms_accounts" SET "active" = false
WHERE "workspaceId" = :w AND "id" = ANY(:revoke_sms_account_ids);
-- WRITE: run only inside a transaction after the export ran
-- GLOBAL PERSON OFFBOARDING ONLY, never automatic for org departure.
-- User @ backend/prisma/schema.prisma:558, 6ad9f00.
UPDATE "users" SET "isActive" = false, "kcRefreshTokenEnc" = NULL WHERE "id" = :u;
-- WRITE: run only inside a transaction after the export ran
-- PersonalAccessToken @ backend/prisma/schema.prisma:593, 6ad9f00.
-- Only individually approved global tokens; revocation may affect other orgs.
UPDATE "personal_access_tokens" SET "revokedAt" = CURRENT_TIMESTAMP
WHERE "userId" = :u AND "id" = ANY(:revoke_pat_ids);
```

Calendar revocation must reach Davis/Calendar-Core: setting or deleting
`calendar_device_keys.revokedAt` locally does not revoke the upstream key.
Inventory `davisAppId` before deletion and verify each bridge revocation; backend
memory keys and core feed links also need revocation. The existing service calls
the bridge before stamping the local row. Evidence:
`backend/src/calendar/calendar-devices.service.ts`,
`backend/src/calendar/bridge-calendar-credentials.ts`,
`backend/src/calendar/calendar.service.ts` at `6ad9f00`.

### Retention decisions and foreign-key order

**KEPT pending an explicit retention decision:** `agent_action_events` (agent
activity audit), `cleanup_batches` (cleanup/undo audit and retained archive
references), `email_engagement_events` (provider audit/replay), and revoked
`personal_access_tokens` (the service intentionally soft-revokes for audit).
Keep `suppressed_recipients` pending a decision on preserving unsubscribe/bounce
suppression; blindly erasing it while sending continues can resume unwanted
mail. Preserve signed/legal/accounting content found in `email_messages`,
`outbound_attachments`, related approval history or archive objects until its
hold is resolved. Sources: their inventory model citations,
`backend/src/auth/pat.service.ts` and
`backend/src/connected-accounts/archive-retention.service.ts` at `6ad9f00`.

These are conservative handling decisions for this runbook. A legally mandated
retention period, deletion exemption, certificate/accounting table, and policy
for retaining identifying audit fields are **NOT FOUND** in the repository.
Aaron must obtain the data owner's retention decision and record purpose,
retained row/object IDs, access restriction, expiry/review date and eventual
purge owner. Do not invent a statutory period or silently retain everything.
A held row must not enter a delete manifest. Retained content is reported as a
specific incomplete-erasure exception, never as `count = 0`.

FK evidence below is `backend/prisma/schema.prisma` at `6ad9f00` (the inventory
model citations), with the named migrations at the same commit as SQL evidence:

- Every model with `workspaceId` has `workspaceId -> workspaces.id ON DELETE
  CASCADE`. Thus **keep `workspaces` while any tenant audit/content row is held**;
  deleting the workspace destroys those holds. Memberships are control records,
  not a cascade to users. `parentWorkspaceId` has no declared FK.
- `standing_approval_uses.approvalId -> standing_approvals.id` and
  `email_messages.standingApprovalId -> standing_approvals.id` are `RESTRICT`;
  `standing_approvals.mailboxId -> mailbox_accounts.id` is also `RESTRICT`.
  Delete uses, messages, approvals, then mailboxes. Retaining uses requires its
  message and approval; retaining approvals requires the mailbox. SQL evidence:
  `backend/prisma/migrations/20261026180000_standing_approvals_phone_links/migration.sql`.
- `agent_inbox_items.messageId -> email_messages.id` and
  `smsMessageId -> sms_messages.id` are `CASCADE`;
  `email_engagement_events.emailMessageId -> email_messages.id` is `CASCADE`.
  Retaining engagement audit requires keeping its message. `cleanup_batches.
  agentInboxItemId -> agent_inbox_items.id` is `SET NULL`; the cleanup row can
  survive inbox deletion, but preserve the original link in the internal
  manifest if needed for audit. SQL evidence: foundation migration,
  `20260626000000_sms_channel/migration.sql`,
  `20260603235900_email_engagement_events/migration.sql`, and
  `20260605000000_cleanup_batches/migration.sql`, all under `backend/prisma/migrations/`.
- `unsubscribe_tokens.messageId -> email_messages.id` and
  `kitId -> agent_send_kits.kitId` are `SET NULL`, not cascade deletion. Delete
  selected tokens explicitly before those parents. `sms_messages.smsAccountId
  -> sms_accounts.id` is `SET NULL`: account deletion does not erase SMS history.
  SQL evidence: `20261105025800_suppressed_recipients/migration.sql` and
  `20260626000000_sms_channel/migration.sql` under `backend/prisma/migrations/`.
- Mailbox children `external_imap_accounts`, `calendar_device_keys`,
  `mail_signatures`, `mail_vacation_settings`, `mail_contacts`, `snoozed_threads`,
  `scheduled_sends`, `outbound_attachments`, `mail_rules`, `agent_mailboxes` and
  `space_mailboxes` have mailbox FKs with `CASCADE` (column names in inventory).
  `mail_rule_forwards.ruleId -> mail_rules.id` is `CASCADE`.
  `agent_mailboxes.agentId` and `space_agents.agentId -> agents.id` are `CASCADE`.
  `space_mailboxes.spaceId` and `space_agents.spaceId -> spaces.id` are `CASCADE`.
  Delete children before parents; retain each parent of a held cascade child.
- `personal_access_tokens.userId` and `approval_sessions.userId -> users.id`
  are `CASCADE`. `memberships.userKey`, ownership/actor strings,
  `email_messages.mailboxAccountId`, `agents.mailboxAccountId`,
  `agent_action_events.messageId`, `mail_rule_forwards.messageId`,
  `approval_links.targetId` and message `contactId`/`threadId` are soft references;
  deleting a user/mailbox/message does not clean all of them. See schema and
  `20260705193000_personal_access_tokens/migration.sql` under `backend/prisma/migrations/`.

Before executing, verify that every descendant affected by a cascade belongs to
`:w` and is approved for deletion. FKs to an ID alone do not enforce equality of
both rows' workspace IDs. A cross-workspace reference, retained child, unresolved
person ownership, missing migration or unknown live FK blocks the parent
operation; do not widen a predicate or bypass a guard. Person matches are export
candidates, **not** permission to delete shared conversations, shared mailboxes,
org policy or other people's audit records. Shared-row redaction rules are
**NOT FOUND**; obtain a reviewed field-level plan for those rows and report them
pending. Deleting the person account alone is not complete person erasure.

### Dependency-ordered local delete templates

The following order includes all 42 current tables. It is a menu conditioned on
the retention/ownership decisions, not a script to run wholesale. Each
`:delete_ids_<table>` is a frozen text array of approved primary keys within the
export manifest; empty means skip. ORG manifests include all eligible target
rows. PERSON manifests include only rows whose complete erasure was approved.
Composite-key joins use aligned arrays of approved pairs. `:scope_mailbox_ids`
and `:scope_space_ids` are the original in-scope parent IDs, saved before deletion.
This preserves meaningful read-back when parents have gone. Keep all operations
and their immediate read-back in one erasure transaction, rollback on a mismatch,
and commit only after verifying approved removals and held-row survival. Recheck
after commit with the same verified context. SQL below has **not** been executed.

```sql
-- ApprovalSession: backend/prisma/schema.prisma:1894 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "approval_sessions" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_approval_sessions);
SELECT count(*) = 0 AS approved_rows_removed FROM "approval_sessions" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_approval_sessions);

-- ApprovalLink: backend/prisma/schema.prisma:1878 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "approval_links" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_approval_links);
SELECT count(*) = 0 AS approved_rows_removed FROM "approval_links" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_approval_links);

-- StandingApprovalUse: backend/prisma/schema.prisma:1866 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "standing_approval_uses" WHERE "workspaceId" = :w AND "messageId" = ANY(:delete_ids_standing_approval_uses);
SELECT count(*) = 0 AS approved_rows_removed FROM "standing_approval_uses" WHERE "workspaceId" = :w AND "messageId" = ANY(:delete_ids_standing_approval_uses);

-- UnsubscribeToken: backend/prisma/schema.prisma:1125 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "unsubscribe_tokens" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_unsubscribe_tokens);
SELECT count(*) = 0 AS approved_rows_removed FROM "unsubscribe_tokens" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_unsubscribe_tokens);

-- EmailEngagementEvent: backend/prisma/schema.prisma:1708 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "email_engagement_events" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_email_engagement_events);
SELECT count(*) = 0 AS approved_rows_removed FROM "email_engagement_events" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_email_engagement_events);

-- CleanupBatch: backend/prisma/schema.prisma:1636 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "cleanup_batches" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_cleanup_batches);
SELECT count(*) = 0 AS approved_rows_removed FROM "cleanup_batches" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_cleanup_batches);

-- AgentInboxItem: backend/prisma/schema.prisma:1289 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "agent_inbox_items" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_agent_inbox_items);
SELECT count(*) = 0 AS approved_rows_removed FROM "agent_inbox_items" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_agent_inbox_items);

-- MailRuleForward: backend/prisma/schema.prisma:1176 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "mail_rule_forwards" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mail_rule_forwards);
SELECT count(*) = 0 AS approved_rows_removed FROM "mail_rule_forwards" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mail_rule_forwards);

-- SpaceMailbox: backend/prisma/schema.prisma:1798 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "space_mailboxes" WHERE "spaceId" = ANY(:scope_space_ids) AND ("spaceId", "mailboxAccountId") IN (SELECT * FROM unnest(:delete_space_mailboxes_space_ids::text[], :delete_space_mailboxes_target_ids::text[]));
SELECT count(*) = 0 AS approved_rows_removed FROM "space_mailboxes" WHERE "spaceId" = ANY(:scope_space_ids) AND ("spaceId", "mailboxAccountId") IN (SELECT * FROM unnest(:delete_space_mailboxes_space_ids::text[], :delete_space_mailboxes_target_ids::text[]));

-- SpaceAgent: backend/prisma/schema.prisma:1813 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "space_agents" WHERE "spaceId" = ANY(:scope_space_ids) AND ("spaceId", "agentId") IN (SELECT * FROM unnest(:delete_space_agents_space_ids::text[], :delete_space_agents_target_ids::text[]));
SELECT count(*) = 0 AS approved_rows_removed FROM "space_agents" WHERE "spaceId" = ANY(:scope_space_ids) AND ("spaceId", "agentId") IN (SELECT * FROM unnest(:delete_space_agents_space_ids::text[], :delete_space_agents_target_ids::text[]));

-- ExternalImapAccount: backend/prisma/schema.prisma:705 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "external_imap_accounts" WHERE "mailboxId" = ANY(:scope_mailbox_ids) AND "mailboxId" = ANY(:delete_ids_external_imap_accounts);
SELECT count(*) = 0 AS approved_rows_removed FROM "external_imap_accounts" WHERE "mailboxId" = ANY(:scope_mailbox_ids) AND "mailboxId" = ANY(:delete_ids_external_imap_accounts);

-- CalendarDeviceKey: backend/prisma/schema.prisma:732 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "calendar_device_keys" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_calendar_device_keys);
SELECT count(*) = 0 AS approved_rows_removed FROM "calendar_device_keys" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_calendar_device_keys);

-- MailSignature: backend/prisma/schema.prisma:759 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "mail_signatures" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mail_signatures);
SELECT count(*) = 0 AS approved_rows_removed FROM "mail_signatures" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mail_signatures);

-- MailVacationSetting: backend/prisma/schema.prisma:778 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "mail_vacation_settings" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mail_vacation_settings);
SELECT count(*) = 0 AS approved_rows_removed FROM "mail_vacation_settings" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mail_vacation_settings);

-- MailContact: backend/prisma/schema.prisma:801 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "mail_contacts" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mail_contacts);
SELECT count(*) = 0 AS approved_rows_removed FROM "mail_contacts" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mail_contacts);

-- SnoozedThread: backend/prisma/schema.prisma:1000 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "snoozed_threads" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_snoozed_threads);
SELECT count(*) = 0 AS approved_rows_removed FROM "snoozed_threads" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_snoozed_threads);

-- ScheduledSend: backend/prisma/schema.prisma:1025 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "scheduled_sends" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_scheduled_sends);
SELECT count(*) = 0 AS approved_rows_removed FROM "scheduled_sends" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_scheduled_sends);

-- OutboundAttachment: backend/prisma/schema.prisma:1050 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "outbound_attachments" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_outbound_attachments);
SELECT count(*) = 0 AS approved_rows_removed FROM "outbound_attachments" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_outbound_attachments);

-- MailRule: backend/prisma/schema.prisma:1150 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "mail_rules" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mail_rules);
SELECT count(*) = 0 AS approved_rows_removed FROM "mail_rules" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mail_rules);

-- AgentMailbox: backend/prisma/schema.prisma:1499 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "agent_mailboxes" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_agent_mailboxes);
SELECT count(*) = 0 AS approved_rows_removed FROM "agent_mailboxes" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_agent_mailboxes);

-- ThreadDisposition: backend/prisma/schema.prisma:941 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "thread_dispositions" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_thread_dispositions);
SELECT count(*) = 0 AS approved_rows_removed FROM "thread_dispositions" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_thread_dispositions);

-- SenderPolicy: backend/prisma/schema.prisma:971 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "sender_policies" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_sender_policies);
SELECT count(*) = 0 AS approved_rows_removed FROM "sender_policies" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_sender_policies);

-- TrustedCorrespondent: backend/prisma/schema.prisma:1236 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "trusted_correspondents" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_trusted_correspondents);
SELECT count(*) = 0 AS approved_rows_removed FROM "trusted_correspondents" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_trusted_correspondents);

-- SuppressedRecipient: backend/prisma/schema.prisma:1109 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "suppressed_recipients" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_suppressed_recipients);
SELECT count(*) = 0 AS approved_rows_removed FROM "suppressed_recipients" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_suppressed_recipients);

-- UiCommand: backend/prisma/schema.prisma:536 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "ui_commands" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_ui_commands);
SELECT count(*) = 0 AS approved_rows_removed FROM "ui_commands" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_ui_commands);

-- MailboxProvisioningRequest: backend/prisma/schema.prisma:1599 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "mailbox_provisioning_requests" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mailbox_provisioning_requests);
SELECT count(*) = 0 AS approved_rows_removed FROM "mailbox_provisioning_requests" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mailbox_provisioning_requests);

-- ProvisioningPolicy: backend/prisma/schema.prisma:1566 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "provisioning_policies" WHERE "workspaceId" = :w AND "workspaceId" = ANY(:delete_ids_provisioning_policies);
SELECT count(*) = 0 AS approved_rows_removed FROM "provisioning_policies" WHERE "workspaceId" = :w AND "workspaceId" = ANY(:delete_ids_provisioning_policies);

-- Invitation: backend/prisma/schema.prisma:510 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "invitations" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_invitations);
SELECT count(*) = 0 AS approved_rows_removed FROM "invitations" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_invitations);

-- Membership: backend/prisma/schema.prisma:487 @ 6ad9f00.
-- A membership row is DELETED only when the workspace itself goes
-- (:erase_entire_org) or the person's "users" row goes (it is in
-- :delete_ids_users and the person has no membership in another workspace).
-- When the workspace AND the user both stay, the REVOKED row is the removal on
-- record: deleting it lets the person's next entitled sign-in seat them again.
-- Such a row is kept, REVOKED and stamped (the revocation template above).
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "memberships" m WHERE m."workspaceId" = :w AND m."userKey" = ANY(:delete_ids_memberships) AND (:erase_entire_org = true OR EXISTS (SELECT 1 FROM "users" u WHERE (u."id" = m."userKey" OR u."keycloakId" = m."userKey") AND u."id" = ANY(:delete_ids_users) AND NOT EXISTS (SELECT 1 FROM "memberships" o WHERE o."workspaceId" <> :w AND (o."userKey" = u."id" OR o."userKey" = u."keycloakId"))));
SELECT count(*) = 0 AS no_live_membership_left FROM "memberships" WHERE "workspaceId" = :w AND "userKey" = ANY(:delete_ids_memberships) AND ("status" <> 'REVOKED' OR "revokedAt" IS NULL);

-- EmailMessage: backend/prisma/schema.prisma:842 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "email_messages" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_email_messages);
SELECT count(*) = 0 AS approved_rows_removed FROM "email_messages" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_email_messages);

-- SmsMessage: backend/prisma/schema.prisma:1384 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "sms_messages" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_sms_messages);
SELECT count(*) = 0 AS approved_rows_removed FROM "sms_messages" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_sms_messages);

-- AgentSendKit: backend/prisma/schema.prisma:1071 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "agent_send_kits" WHERE "workspaceId" = :w AND "kitId" = ANY(:delete_ids_agent_send_kits);
SELECT count(*) = 0 AS approved_rows_removed FROM "agent_send_kits" WHERE "workspaceId" = :w AND "kitId" = ANY(:delete_ids_agent_send_kits);

-- StandingApproval: backend/prisma/schema.prisma:1833 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "standing_approvals" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_standing_approvals);
SELECT count(*) = 0 AS approved_rows_removed FROM "standing_approvals" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_standing_approvals);

-- Agent: backend/prisma/schema.prisma:1446 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "agents" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_agents);
SELECT count(*) = 0 AS approved_rows_removed FROM "agents" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_agents);

-- Space: backend/prisma/schema.prisma:1768 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "spaces" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_spaces);
SELECT count(*) = 0 AS approved_rows_removed FROM "spaces" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_spaces);

-- SmsAccount: backend/prisma/schema.prisma:1351 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "sms_accounts" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_sms_accounts);
SELECT count(*) = 0 AS approved_rows_removed FROM "sms_accounts" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_sms_accounts);

-- MailboxAccount: backend/prisma/schema.prisma:629 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "mailbox_accounts" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mailbox_accounts);
SELECT count(*) = 0 AS approved_rows_removed FROM "mailbox_accounts" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mailbox_accounts);

-- MailDomain: backend/prisma/schema.prisma:1200 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "mail_domains" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mail_domains);
SELECT count(*) = 0 AS approved_rows_removed FROM "mail_domains" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_mail_domains);

-- AgentActionEvent: backend/prisma/schema.prisma:1535 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "agent_action_events" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_agent_action_events);
SELECT count(*) = 0 AS approved_rows_removed FROM "agent_action_events" WHERE "workspaceId" = :w AND "id" = ANY(:delete_ids_agent_action_events);

-- PersonalAccessToken: backend/prisma/schema.prisma:593 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "personal_access_tokens" WHERE "userId" = ANY(:org_user_ids) AND "id" = ANY(:delete_ids_personal_access_tokens);
SELECT count(*) = 0 AS approved_rows_removed FROM "personal_access_tokens" WHERE "userId" = ANY(:org_user_ids) AND "id" = ANY(:delete_ids_personal_access_tokens);

-- User: backend/prisma/schema.prisma:558 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "users" WHERE "id" = ANY(:delete_ids_users) AND "id" = ANY(:org_user_ids) AND NOT EXISTS (SELECT 1 FROM "memberships" m WHERE m."userKey" = "users"."id" OR m."userKey" = "users"."keycloakId");
SELECT count(*) = 0 AS approved_rows_removed FROM "users" WHERE "id" = ANY(:delete_ids_users);

-- Workspace: backend/prisma/schema.prisma:419 @ 6ad9f00.
-- WRITE: run only inside a transaction after the export ran
DELETE FROM "workspaces" WHERE "id" = :w AND :erase_entire_org = true AND "id" = ANY(:delete_ids_workspaces);
SELECT count(*) = 0 AS approved_rows_removed FROM "workspaces" WHERE "id" = :w AND "id" = ANY(:delete_ids_workspaces);
```

For `users`, the absence of every membership is an additional guard, not
sufficient authorization: retain the identity if another app/org or an upstream
identity owner still needs it. A blocked delete is visible because its read-back
checks the original approved IDs without the membership guard. User tombstones
may need to remain to prevent JIT reprovisioning. An org-only request normally
leaves `:delete_ids_users` and `:delete_ids_personal_access_tokens` empty.

Read-back of selected IDs is necessary but not sufficient for complete ORG
removal. Also run the following read-only whole-scope checks. Each result must
be true for full erasure; a documented held row must instead be reported with
its retained count and reason. Preserve the original global user/PAT inventory
and scope arrays so comparisons do not disappear with memberships or parents.
For PERSON requests use the selected-ID checks above, repeat the person-content
review, and verify unaffected/shared data and holds survived; an org-wide zero
is neither expected nor authorized.

```sql
-- ApprovalSession: backend/prisma/schema.prisma:1894 @ 6ad9f00.
SELECT count(*) = 0 AS "approval_sessions_empty" FROM "approval_sessions" WHERE "workspaceId" = :w;
-- ApprovalLink: backend/prisma/schema.prisma:1878 @ 6ad9f00.
SELECT count(*) = 0 AS "approval_links_empty" FROM "approval_links" WHERE "workspaceId" = :w;
-- StandingApprovalUse: backend/prisma/schema.prisma:1866 @ 6ad9f00.
SELECT count(*) = 0 AS "standing_approval_uses_empty" FROM "standing_approval_uses" WHERE "workspaceId" = :w;
-- UnsubscribeToken: backend/prisma/schema.prisma:1125 @ 6ad9f00.
SELECT count(*) = 0 AS "unsubscribe_tokens_empty" FROM "unsubscribe_tokens" WHERE "workspaceId" = :w;
-- EmailEngagementEvent: backend/prisma/schema.prisma:1708 @ 6ad9f00.
SELECT count(*) = 0 AS "email_engagement_events_empty" FROM "email_engagement_events" WHERE "workspaceId" = :w;
-- CleanupBatch: backend/prisma/schema.prisma:1636 @ 6ad9f00.
SELECT count(*) = 0 AS "cleanup_batches_empty" FROM "cleanup_batches" WHERE "workspaceId" = :w;
-- AgentInboxItem: backend/prisma/schema.prisma:1289 @ 6ad9f00.
SELECT count(*) = 0 AS "agent_inbox_items_empty" FROM "agent_inbox_items" WHERE "workspaceId" = :w;
-- MailRuleForward: backend/prisma/schema.prisma:1176 @ 6ad9f00.
SELECT count(*) = 0 AS "mail_rule_forwards_empty" FROM "mail_rule_forwards" WHERE "workspaceId" = :w;
-- SpaceMailbox: backend/prisma/schema.prisma:1798 @ 6ad9f00.
SELECT count(*) = 0 AS "space_mailboxes_empty" FROM "space_mailboxes" WHERE "spaceId" = ANY(:scope_space_ids);
-- SpaceAgent: backend/prisma/schema.prisma:1813 @ 6ad9f00.
SELECT count(*) = 0 AS "space_agents_empty" FROM "space_agents" WHERE "spaceId" = ANY(:scope_space_ids);
-- ExternalImapAccount: backend/prisma/schema.prisma:705 @ 6ad9f00.
SELECT count(*) = 0 AS "external_imap_accounts_empty" FROM "external_imap_accounts" WHERE "mailboxId" = ANY(:scope_mailbox_ids);
-- CalendarDeviceKey: backend/prisma/schema.prisma:732 @ 6ad9f00.
SELECT count(*) = 0 AS "calendar_device_keys_empty" FROM "calendar_device_keys" WHERE "workspaceId" = :w;
-- MailSignature: backend/prisma/schema.prisma:759 @ 6ad9f00.
SELECT count(*) = 0 AS "mail_signatures_empty" FROM "mail_signatures" WHERE "workspaceId" = :w;
-- MailVacationSetting: backend/prisma/schema.prisma:778 @ 6ad9f00.
SELECT count(*) = 0 AS "mail_vacation_settings_empty" FROM "mail_vacation_settings" WHERE "workspaceId" = :w;
-- MailContact: backend/prisma/schema.prisma:801 @ 6ad9f00.
SELECT count(*) = 0 AS "mail_contacts_empty" FROM "mail_contacts" WHERE "workspaceId" = :w;
-- SnoozedThread: backend/prisma/schema.prisma:1000 @ 6ad9f00.
SELECT count(*) = 0 AS "snoozed_threads_empty" FROM "snoozed_threads" WHERE "workspaceId" = :w;
-- ScheduledSend: backend/prisma/schema.prisma:1025 @ 6ad9f00.
SELECT count(*) = 0 AS "scheduled_sends_empty" FROM "scheduled_sends" WHERE "workspaceId" = :w;
-- OutboundAttachment: backend/prisma/schema.prisma:1050 @ 6ad9f00.
SELECT count(*) = 0 AS "outbound_attachments_empty" FROM "outbound_attachments" WHERE "workspaceId" = :w;
-- MailRule: backend/prisma/schema.prisma:1150 @ 6ad9f00.
SELECT count(*) = 0 AS "mail_rules_empty" FROM "mail_rules" WHERE "workspaceId" = :w;
-- AgentMailbox: backend/prisma/schema.prisma:1499 @ 6ad9f00.
SELECT count(*) = 0 AS "agent_mailboxes_empty" FROM "agent_mailboxes" WHERE "workspaceId" = :w;
-- ThreadDisposition: backend/prisma/schema.prisma:941 @ 6ad9f00.
SELECT count(*) = 0 AS "thread_dispositions_empty" FROM "thread_dispositions" WHERE "workspaceId" = :w;
-- SenderPolicy: backend/prisma/schema.prisma:971 @ 6ad9f00.
SELECT count(*) = 0 AS "sender_policies_empty" FROM "sender_policies" WHERE "workspaceId" = :w;
-- TrustedCorrespondent: backend/prisma/schema.prisma:1236 @ 6ad9f00.
SELECT count(*) = 0 AS "trusted_correspondents_empty" FROM "trusted_correspondents" WHERE "workspaceId" = :w;
-- SuppressedRecipient: backend/prisma/schema.prisma:1109 @ 6ad9f00.
SELECT count(*) = 0 AS "suppressed_recipients_empty" FROM "suppressed_recipients" WHERE "workspaceId" = :w;
-- UiCommand: backend/prisma/schema.prisma:536 @ 6ad9f00.
SELECT count(*) = 0 AS "ui_commands_empty" FROM "ui_commands" WHERE "workspaceId" = :w;
-- MailboxProvisioningRequest: backend/prisma/schema.prisma:1599 @ 6ad9f00.
SELECT count(*) = 0 AS "mailbox_provisioning_requests_empty" FROM "mailbox_provisioning_requests" WHERE "workspaceId" = :w;
-- ProvisioningPolicy: backend/prisma/schema.prisma:1566 @ 6ad9f00.
SELECT count(*) = 0 AS "provisioning_policies_empty" FROM "provisioning_policies" WHERE "workspaceId" = :w;
-- Invitation: backend/prisma/schema.prisma:510 @ 6ad9f00.
SELECT count(*) = 0 AS "invitations_empty" FROM "invitations" WHERE "workspaceId" = :w;
-- Membership: backend/prisma/schema.prisma:487 @ 6ad9f00.
SELECT count(*) = 0 AS "memberships_empty" FROM "memberships" WHERE "workspaceId" = :w;
-- EmailMessage: backend/prisma/schema.prisma:842 @ 6ad9f00.
SELECT count(*) = 0 AS "email_messages_empty" FROM "email_messages" WHERE "workspaceId" = :w;
-- SmsMessage: backend/prisma/schema.prisma:1384 @ 6ad9f00.
SELECT count(*) = 0 AS "sms_messages_empty" FROM "sms_messages" WHERE "workspaceId" = :w;
-- AgentSendKit: backend/prisma/schema.prisma:1071 @ 6ad9f00.
SELECT count(*) = 0 AS "agent_send_kits_empty" FROM "agent_send_kits" WHERE "workspaceId" = :w;
-- StandingApproval: backend/prisma/schema.prisma:1833 @ 6ad9f00.
SELECT count(*) = 0 AS "standing_approvals_empty" FROM "standing_approvals" WHERE "workspaceId" = :w;
-- Agent: backend/prisma/schema.prisma:1446 @ 6ad9f00.
SELECT count(*) = 0 AS "agents_empty" FROM "agents" WHERE "workspaceId" = :w;
-- Space: backend/prisma/schema.prisma:1768 @ 6ad9f00.
SELECT count(*) = 0 AS "spaces_empty" FROM "spaces" WHERE "workspaceId" = :w;
-- SmsAccount: backend/prisma/schema.prisma:1351 @ 6ad9f00.
SELECT count(*) = 0 AS "sms_accounts_empty" FROM "sms_accounts" WHERE "workspaceId" = :w;
-- MailboxAccount: backend/prisma/schema.prisma:629 @ 6ad9f00.
SELECT count(*) = 0 AS "mailbox_accounts_empty" FROM "mailbox_accounts" WHERE "workspaceId" = :w;
-- MailDomain: backend/prisma/schema.prisma:1200 @ 6ad9f00.
SELECT count(*) = 0 AS "mail_domains_empty" FROM "mail_domains" WHERE "workspaceId" = :w;
-- AgentActionEvent: backend/prisma/schema.prisma:1535 @ 6ad9f00.
SELECT count(*) = 0 AS "agent_action_events_empty" FROM "agent_action_events" WHERE "workspaceId" = :w;
-- Workspace: backend/prisma/schema.prisma:419 @ 6ad9f00.
SELECT count(*) = 0 AS "workspaces_empty" FROM "workspaces" WHERE "id" = :w;
```

### Storage removal and completion evidence

**WRITE: run only inside a transaction after the export ran** applies to every
local row mutation above. Object deletion, remote revocation, file removal and
provider erasure are external writes and **cannot** join a PostgreSQL
transaction. Do not pretend SQL rollback can restore them. These steps require
the owning service's separately approved, recoverable procedure after verified
export; the transactional equivalent is **NOT FOUND** here. Record outstanding
external steps rather than claim the transaction erased remote data.

- Freeze and verify provider/key/feed revocation first. Remove selected MIME,
  attachments, SMS and calendar objects only through their owning service, using
  the saved workspace/account/message/object manifest. Mail sent to recipients
  is outside this app's storage boundary; recipient-copy recall or erasure is
  **NOT FOUND**. Provider-owned database queries and authoritative purge proofs
  must be supplied by their owners, not guessed from local IDs.
- For Garage archives, the existing deletion primitive is `deleteObject(bucket,
  key)` in `backend/src/connected-accounts/archive-storage.service.ts` at
  `6ad9f00`. `archive-retention.service.ts` skips `archiveRetained = true` and
  only expires eligible `cleanup_batches`. Preserve held objects and their
  locators. For approved removal, use the saved exact object references, never
  delete a shared bucket/prefix wholesale. Record a provider read-back proving
  absence; versioning, replicas, object locks and backup-purge guarantees are
  **NOT FOUND**. Do not clear the last locator until external removal succeeds
  or it has been captured in the restricted pending-work manifest.
- For local Cleaner backups, identify and remove only verified customer files
  and manifests after holds are released, then read back absence. Per-customer
  cleanup tooling is **NOT FOUND**. Do not recursively remove a shared backup
  directory. Named temporary archive files normally close with their context;
  crash leftovers and other copies require the storage owner's inventory.
  Evidence: `cleaner-engine/backup/manager.py` at `6ad9f00`.
- For Davis/backend key caches, revoke upstream keys and invalidate only the
  affected cached material, including bridge idempotency responses. Time alone
  does not prove cache-file purge: the bridge purges on requests. A supported
  targeted operational cache-purge command is **NOT FOUND**. Never export the
  secret cache as evidence. Sources: the calendar cache paths in EXPORT.
- Shared database dumps, off-box copies, logs and mail-server volumes require a
  retention/restore plan from their owners. Default copy-count rotation is not
  proof of erasure or a legal retention period. Preserve other customers' data;
  prevent a restore from reactivating the erased account. Tenant-selective
  backup/log deletion and restore-time deletion replay are **NOT FOUND**.
  Evidence: `infrastructure/calendar/davis/scripts/backup.sh`, compose files,
  and `backend/src/connected-accounts/archive-retention.service.ts` at `6ad9f00`.

Completion evidence must record the baseline commit and actual schema checked by
the eventual operator, scoped export verification, redactions, access-revocation
results, manifest counts before/after, zero results for every approved local
removal, held rows/objects and dependencies, provider/storage read-backs, and
unresolved backup/identity/provider work. No credentials or other customers'
rows belong in that evidence. A missing external schema, incomplete person
content review, unresolved hold or failed read-back means **partial/blocked**,
not completed deletion.
