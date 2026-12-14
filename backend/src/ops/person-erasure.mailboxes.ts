import { Prisma } from '@prisma/client';
import {
  ErasureIdentity,
  ErasureRefusal,
  ErasureRule,
  identifier,
  WORKSPACE_ENGINE_PROVIDERS,
} from './person-erasure.rules';

/** Person-connected accounts: private to their owner, never handed to co-members. */
export const PRIVATE_PROVIDERS = ['gmail', 'microsoft', 'external_imap'];

export interface PrivateMailbox {
  id: string;
  workspaceId: string;
  provider: string;
}

/**
 * S1: a person-owned private connected account (Gmail, Microsoft, external IMAP,
 * or any mailbox carrying a stored IMAP credential) is DELETED with its local
 * history and stored credential. Turning it SHARED would open it to every
 * co-member through the mailbox fence. Only workspace-engine mailboxes keep
 * their content (and become SHARED in erasureRules).
 *
 * Every FK child is deleted by an explicit rule BEFORE the parent, so counts
 * and read-back cover each table; no silent ON DELETE CASCADE does the work.
 */
export async function privateMailboxes(
  tx: Prisma.TransactionClient,
  person: ErasureIdentity,
): Promise<PrivateMailbox[]> {
  const owned = await tx.mailboxAccount.findMany({
    where: { ownerKey: { in: person.keys } },
    select: {
      id: true,
      workspaceId: true,
      provider: true,
      externalImap: { select: { mailboxId: true } },
    },
  });
  const unknown = owned.filter(
    (row) =>
      !WORKSPACE_ENGINE_PROVIDERS.includes(row.provider) &&
      !PRIVATE_PROVIDERS.includes(row.provider),
  );
  if (unknown.length)
    throw new ErasureRefusal(
      `Person owns a mailbox with an unclassified provider (${[...new Set(unknown.map((row) => row.provider))].join(', ')}); classify it before erasure.`,
    );
  return owned
    .filter((row) => PRIVATE_PROVIDERS.includes(row.provider) || row.externalImap)
    .map(({ id, workspaceId, provider }) => ({ id, workspaceId, provider }));
}

export function privateMailboxRules(mailboxes: PrivateMailbox[]): ErasureRule[] {
  if (!mailboxes.length) return [];
  const ids = Prisma.join(mailboxes.map((row) => row.id));
  const messages = Prisma.sql`SELECT id FROM email_messages WHERE "mailboxAccountId" IN (${ids})`;
  const approvals = Prisma.sql`SELECT id FROM standing_approvals WHERE "mailboxId" IN (${ids})`;
  const inbox = Prisma.sql`SELECT id FROM agent_inbox_items WHERE "messageId" IN (${messages})`;
  const rules: ErasureRule[] = [];
  const remove = (table: string, column: string, where: Prisma.Sql, action: string) =>
    rules.push({ table, column, action, where });
  const history = 'DELETE private connected-account history';
  rules.push({
    table: 'cleanup_batches',
    column: 'agentInboxItemId',
    action: 'NULL link to deleted private-account inbox item',
    where: Prisma.sql`"agentInboxItemId" IN (${inbox})`,
    set: Prisma.sql`"agentInboxItemId" = NULL`,
  });
  remove('agent_inbox_items', 'messageId', Prisma.sql`"messageId" IN (${messages})`, history);
  remove(
    'email_engagement_events',
    'emailMessageId',
    Prisma.sql`"emailMessageId" IN (${messages})`,
    history,
  );
  remove(
    'standing_approval_uses',
    'messageId,approvalId',
    Prisma.sql`"messageId" IN (${messages}) OR "approvalId" IN (${approvals})`,
    history,
  );
  rules.push({
    table: 'unsubscribe_tokens',
    column: 'messageId',
    action: 'NULL link to deleted private-account message',
    where: Prisma.sql`"messageId" IN (${messages})`,
    set: Prisma.sql`"messageId" = NULL`,
  });
  remove('email_messages', 'mailboxAccountId', Prisma.sql`"mailboxAccountId" IN (${ids})`, history);
  remove('standing_approvals', 'mailboxId', Prisma.sql`"mailboxId" IN (${ids})`, history);
  remove(
    'mail_rule_forwards',
    'ruleId',
    Prisma.sql`"ruleId" IN (SELECT id FROM mail_rules WHERE "mailboxId" IN (${ids}))`,
    history,
  );
  for (const [table, column] of [
    ['external_imap_accounts', 'mailboxId'],
    ['calendar_device_keys', 'mailboxId'],
    ['mail_signatures', 'mailboxAccountId'],
    ['mail_vacation_settings', 'mailboxAccountId'],
    ['mail_contacts', 'mailboxAccountId'],
    ['snoozed_threads', 'mailboxId'],
    ['scheduled_sends', 'mailboxId'],
    ['outbound_attachments', 'mailboxId'],
    ['mail_rules', 'mailboxId'],
    ['agent_mailboxes', 'mailboxAccountId'],
    ['mailbox_grants', 'mailboxAccountId'],
    ['space_mailboxes', 'mailboxAccountId'],
  ])
    remove(
      table,
      column,
      Prisma.sql`${identifier(column)} IN (${ids})`,
      table === 'external_imap_accounts'
        ? 'DELETE stored private-account credential'
        : 'DELETE private connected-account data',
    );
  remove('mailbox_accounts', 'id', Prisma.sql`id IN (${ids})`, 'DELETE private connected account');
  return rules;
}

/** Provider-side revocation cannot run from inside the DB transaction. */
export function privateMailboxSteps(mailboxes: PrivateMailbox[]) {
  const action: Record<string, string> = {
    gmail:
      'Unlink the Google identity from the person in the Keycloak broker and revoke the Email-Ops OAuth grant at Google',
    microsoft:
      'Unlink the Microsoft identity from the person in the Keycloak broker and revoke the Email-Ops app consent at Microsoft Entra',
    external_imap:
      'Stored IMAP/SMTP credential deleted; tell the person to rotate that provider password or app password',
  };
  return mailboxes.map((mailbox) => ({
    system: `Private provider (${mailbox.provider})`,
    action: action[mailbox.provider] ?? action.external_imap,
    workspaceId: mailbox.workspaceId,
    reference: mailbox.id,
  }));
}
