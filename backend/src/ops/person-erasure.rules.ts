import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';

export interface ErasureIdentity {
  id: string;
  keys: string[];
  hash: string;
  credentials: string[];
}
export class ErasureRefusal extends Error {}
/** Mailboxes hosted on the workspace's own mail engine belong to the workspace. */
export const WORKSPACE_ENGINE_PROVIDERS = ['stalwart', 'james'];
export interface ErasureRule {
  table: string;
  column: string;
  action: string;
  where: Prisma.Sql;
  set?: Prisma.Sql;
  remaining?: Prisma.Sql;
  /**
   * S4: compound rules (one UPDATE with several effects) capture the matched
   * `key` values before the update; read-back then requires `final` to hold on
   * every captured row, so each effect is verified, not only that the
   * pre-update match disappeared.
   */
  key?: string;
  final?: Prisma.Sql;
}

// Identifiers only come from this module, never from CLI arguments.
export const identifier = (name: string) => Prisma.raw(`"${name}"`);
export const matches = (column: string, keys: string[]) => {
  const emails = keys.filter((key) => key.includes('@')).map((key) => key.toLowerCase());
  return Prisma.sql`(${identifier(column)} IN (${Prisma.join(keys)})${emails.length ? Prisma.sql` OR lower(${identifier(column)}) IN (${Prisma.join(emails)})` : Prisma.empty})`;
};

export function erasureRules(person: ErasureIdentity): ErasureRule[] {
  const { keys, hash } = person;
  const rules: ErasureRule[] = [];
  const clear = (table: string, columns: string[]) => {
    for (const column of columns) {
      rules.push({
        table,
        column,
        action: 'NULL',
        where: matches(column, keys),
        set: Prisma.sql`${identifier(column)} = NULL`,
      });
    }
  };
  const remove = (table: string, column: string) => {
    rules.push({ table, column, action: 'DELETE', where: matches(column, keys) });
  };
  const pseudonym = (table: string, column: string) => {
    rules.push({
      table,
      column,
      action: 'SHA256 placeholder',
      where: matches(column, keys),
      set: Prisma.sql`${identifier(column)} = ${`erased:${hash}`}`,
    });
  };
  rules.push({
    table: 'users',
    column:
      'id,email,username,firstName,lastName,avatarUrl,keycloakId,passwordHash,kcRefreshTokenEnc,kcRefreshUpdatedAt,lastLoginAt,isActive,updatedAt',
    action: 'KEEP id; disable; anonymize profile and credentials',
    where: Prisma.sql`id = ${person.id}`,
    set: Prisma.sql`email = ${`${hash}@erased.invalid`}, username = ${`erased-${hash}`}, "firstName" = '', "lastName" = '', "avatarUrl" = NULL, "keycloakId" = NULL, "passwordHash" = NULL, "kcRefreshTokenEnc" = NULL, "kcRefreshUpdatedAt" = NULL, "lastLoginAt" = NULL, "isActive" = false, "updatedAt" = CURRENT_TIMESTAMP`,
    remaining: Prisma.sql`id = ${person.id} AND (email <> ${`${hash}@erased.invalid`} OR username <> ${`erased-${hash}`} OR "firstName" <> '' OR "lastName" <> '' OR "avatarUrl" IS NOT NULL OR "keycloakId" IS NOT NULL OR "passwordHash" IS NOT NULL OR "kcRefreshTokenEnc" IS NOT NULL OR "kcRefreshUpdatedAt" IS NOT NULL OR "lastLoginAt" IS NOT NULL OR "isActive")`,
  });
  rules.push({
    table: 'memberships',
    column: 'userKey,status,revokedAt,revokedSource,isDefault',
    action: 'KEEP key; REVOKED tombstone',
    where: matches('userKey', keys),
    // EO-MEMBER-ADD-1: an erased person is never opened again by a control-plane ADD.
    set: Prisma.sql`status = 'REVOKED', "revokedAt" = COALESCE("revokedAt", CURRENT_TIMESTAMP), "revokedSource" = 'WORKSPACE', "isDefault" = false`,
    remaining: Prisma.sql`${matches('userKey', keys)} AND (status <> 'REVOKED' OR "revokedAt" IS NULL OR "revokedSource" IS DISTINCT FROM 'WORKSPACE' OR "isDefault")`,
  });
  remove('personal_access_tokens', 'userId');
  remove('approval_sessions', 'userId');
  remove('calendar_device_keys', 'createdById');
  remove('ui_commands', 'ucUid');
  remove('spaces', 'ownerKey');
  for (const table of ['mailbox_grants', 'agent_grants']) {
    remove(table, 'memberKey');
    clear(table, ['grantedByKey']);
  }
  for (const table of ['mailbox_accounts', 'sms_accounts']) {
    rules.push({
      table,
      column: 'ownerKey,ownerKind',
      action: 'NULL owner; SHARED',
      // S1: only workspace-engine mailboxes are handed to the workspace. Private
      // connected accounts are deleted earlier by privateMailboxRules.
      where:
        table === 'mailbox_accounts'
          ? Prisma.sql`${matches('ownerKey', keys)} AND provider IN (${Prisma.join(WORKSPACE_ENGINE_PROVIDERS)})`
          : matches('ownerKey', keys),
      set: Prisma.sql`"ownerKey" = NULL, "ownerKind" = 'SHARED'${table === 'mailbox_accounts' ? Prisma.sql`, kind = 'shared'` : Prisma.empty}`,
      key: 'id',
      final: Prisma.sql`"ownerKey" IS NULL AND "ownerKind" = 'SHARED'${table === 'mailbox_accounts' ? Prisma.sql` AND kind = 'shared'` : Prisma.empty}`,
    });
  }
  for (const column of ['email', 'invitedByKey', 'acceptedByKey']) {
    rules.push({
      table: 'invitations',
      column,
      action: 'SHA256 placeholder; REVOKED',
      where: matches(column, keys),
      set: Prisma.sql`${identifier(column)} = ${column === 'email' ? `${hash}@erased.invalid` : `erased:${hash}`}, status = 'REVOKED'`,
      key: 'id',
      final: Prisma.sql`${identifier(column)} = ${column === 'email' ? `${hash}@erased.invalid` : `erased:${hash}`} AND status = 'REVOKED'`,
    });
  }
  clear('email_messages', ['actorUcUid']);
  clear('sms_messages', ['actorUcUid']);
  clear('thread_dispositions', ['setByUcUid']);
  clear('sender_policies', ['setByUcUid']);
  clear('snoozed_threads', ['createdBy']);
  clear('scheduled_sends', ['createdBy']);
  clear('mail_rules', ['createdBy']);
  remove('trusted_correspondents', 'address');
  // S3: derived recipient-autocomplete cache; rebuilt from history, no evidence value.
  remove('mail_contacts', 'email');
  clear('trusted_correspondents', ['addedByUcUid']);
  clear('agent_inbox_items', ['reviewedByUcUid', 'draftedBy']);
  rules.push({
    table: 'agent_inbox_items',
    column: 'stagedByCredential',
    action: 'NULL',
    where: matches('stagedByCredential', [...keys, ...person.credentials]),
    set: Prisma.sql`"stagedByCredential" = NULL`,
  });
  clear('agent_send_kits', ['proposedBy', 'approvedBy', 'rejectedBy', 'returnedBy']);
  const lowered = keys.map((key) => key.toLowerCase());
  const hashes = lowered.map((key) => createHash('sha256').update(key).digest('hex'));
  const personRecipient = Prisma.sql`EXISTS (SELECT 1 FROM unnest(recipients) AS recipient WHERE lower(recipient) IN (${Prisma.join(lowered)}))`;
  const personHashRecipient = Prisma.sql`EXISTS (SELECT 1 FROM unnest("recipientHashes") AS h WHERE h IN (${Prisma.join(hashes)}))`;
  rules.push({
    table: 'agent_send_kits',
    column: 'recipients,recipientHashes,state',
    action: 'remove person recipients; SUPERSEDED (cannot extend)',
    where: personRecipient,
    set: Prisma.sql`recipients = ARRAY(SELECT recipient FROM unnest(recipients) AS recipient WHERE lower(recipient) NOT IN (${Prisma.join(lowered)})), "recipientHashes" = ARRAY(SELECT h FROM unnest("recipientHashes") h WHERE h NOT IN (${Prisma.join(hashes)})), state = 'SUPERSEDED', "expiredFromState" = NULL`,
    key: 'kitId',
    final: Prisma.sql`state = 'SUPERSEDED' AND "expiredFromState" IS NULL AND NOT ${personRecipient} AND NOT ${personHashRecipient}`,
  });
  pseudonym('agent_action_events', 'actorUcUid');
  clear('provisioning_policies', ['updatedByUcUid']);
  clear('mailbox_provisioning_requests', ['requestedByUcUid', 'reviewedByUcUid']);
  clear('cleanup_batches', ['requestedByUcUid', 'approvedByUcUid']);
  pseudonym('standing_approvals', 'createdBy');
  clear('standing_approvals', ['requestedBy']);
  // DB checks require attribution and decision timestamps to be null together.
  // Keep decision history and replace its person keys instead of dropping dates.
  pseudonym('standing_approvals', 'approvedBy');
  pseudonym('standing_approvals', 'revokedBy');
  return rules;
}

/**
 * S3: consent and suppression evidence KEPT on purpose. The send guard
 * (findBlockingSuppression) matches these rows on the plaintext address, so
 * scrubbing or hashing them would let Email-Ops mail the person again.
 */
export const CONSENT_KEPT: { table: string; reason: string }[] = [
  {
    table: 'recipient_opt_outs',
    reason: 'consent evidence: the opt-out must keep blocking product mail to this address',
  },
  {
    table: 'suppressed_recipients',
    reason: 'suppression evidence: the block must keep stopping every send to this address',
  },
  {
    table: 'unsubscribe_tokens',
    reason: 'an unsubscribe link already sent must keep recording an opt-out for this address',
  },
];
