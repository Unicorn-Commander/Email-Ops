import { Prisma } from '@prisma/client';
import { ErasureIdentity, ErasureRule, matches } from './person-erasure.rules';

const idsWhere = (column: string, ids: string[]) =>
  ids.length ? matches(column, ids) : Prisma.sql`false`;

/** Capture identities before attribution clears or parent deletes hide pending work. */
export async function pendingRules(
  tx: Prisma.TransactionClient,
  person: ErasureIdentity,
): Promise<ErasureRule[]> {
  const { keys, credentials } = person;
  const inbox = await tx.agentInboxItem.findMany({
    where: {
      state: 'PENDING',
      OR: [
        { draftedBy: { in: keys } },
        { stagedByCredential: { in: [...keys, ...credentials] } },
        { message: { actorUcUid: { in: keys } } },
        { smsMessage: { actorUcUid: { in: keys } } },
        { cleanupBatch: { requestedByUcUid: { in: keys } } },
      ],
    },
    select: { id: true, messageId: true, smsMessageId: true },
  });
  const messages = await tx.emailMessage.findMany({
    where: {
      OR: [
        { actorUcUid: { in: keys } },
        { id: { in: inbox.flatMap((row) => (row.messageId ? [row.messageId] : [])) } },
      ],
      direction: 'DRAFT',
    },
    select: { id: true },
  });
  const sms = await tx.smsMessage.findMany({
    where: {
      OR: [
        { actorUcUid: { in: keys } },
        { id: { in: inbox.flatMap((row) => (row.smsMessageId ? [row.smsMessageId] : [])) } },
      ],
      direction: 'DRAFT',
    },
    select: { id: true },
  });
  const scheduled = await tx.scheduledSend.findMany({
    where: { createdBy: { in: keys }, state: { in: ['PENDING', 'CLAIMED'] } },
    select: { id: true },
  });
  const kits = await tx.agentSendKit.findMany({
    where: {
      // S2: an erased APPROVER's authority must not outlive them either.
      OR: [{ proposedBy: { in: keys } }, { approvedBy: { in: keys } }],
      state: { in: ['PROPOSED', 'APPROVED', 'EXPIRED', 'RETURNED'] },
    },
    select: { kitId: true },
  });
  const approvals = await tx.standingApproval.findMany({
    where: {
      OR: [
        { createdBy: { in: keys } },
        { approvedBy: { in: keys } },
        { requestedBy: { in: keys } },
      ],
      revokedAt: null,
    },
    select: { id: true },
  });
  const cleanup = await tx.cleanupBatch.findMany({
    where: {
      state: 'PENDING',
      OR: [
        { requestedByUcUid: { in: keys } },
        { agentInboxItemId: { in: inbox.map((row) => row.id) } },
      ],
    },
    select: { id: true },
  });
  const requests = await tx.mailboxProvisioningRequest.findMany({
    where: { requestedByUcUid: { in: keys }, state: { in: ['PENDING', 'APPROVED'] } },
    select: { id: true },
  });
  const spaces = await tx.space.findMany({
    where: { ownerKey: { in: keys } },
    select: { id: true },
  });
  const rules: ErasureRule[] = [
    ...['space_mailboxes', 'space_agents'].map((table) => ({
      table,
      column: 'spaceId',
      action: 'DELETE personal-space link',
      where: idsWhere(
        'spaceId',
        spaces.map((row) => row.id),
      ),
    })),
    ...[
      ['email_engagement_events', 'emailMessageId'],
      ['standing_approval_uses', 'messageId'],
      ['unsubscribe_tokens', 'messageId'],
    ].map(([table, column]) => ({
      table,
      column,
      action: 'DELETE draft dependency',
      where: idsWhere(
        column,
        messages.map((row) => row.id),
      ),
    })),
    {
      table: 'scheduled_sends',
      column: 'state,payload,claimedAt',
      action: 'CANCELLED; clear payload and claim',
      where: idsWhere(
        'id',
        scheduled.map((row) => row.id),
      ),
      set: Prisma.sql`state = 'CANCELLED', payload = '{}', "claimedAt" = NULL`,
      remaining: Prisma.sql`${idsWhere(
        'id',
        scheduled.map((row) => row.id),
      )} AND (state <> 'CANCELLED' OR payload <> '{}'::jsonb OR "claimedAt" IS NOT NULL)`,
    },
    {
      table: 'agent_send_kits',
      column: 'state,expiredFromState',
      action: 'SUPERSEDED (cannot extend)',
      where: idsWhere(
        'kitId',
        kits.map((row) => row.kitId),
      ),
      set: Prisma.sql`state = 'SUPERSEDED', "expiredFromState" = NULL`,
      remaining: Prisma.sql`${idsWhere(
        'kitId',
        kits.map((row) => row.kitId),
      )} AND (state <> 'SUPERSEDED' OR "expiredFromState" IS NOT NULL)`,
    },
    {
      table: 'standing_approvals',
      column: 'revokedAt,revokedBy',
      action: 'REVOKE',
      where: idsWhere(
        'id',
        approvals.map((row) => row.id),
      ),
      set: Prisma.sql`"revokedAt" = CURRENT_TIMESTAMP, "revokedBy" = ${`erased:${person.hash}`}`,
      remaining: Prisma.sql`${idsWhere(
        'id',
        approvals.map((row) => row.id),
      )} AND "revokedAt" IS NULL`,
    },
    {
      table: 'cleanup_batches',
      column: 'state',
      action: 'CANCELED',
      where: idsWhere(
        'id',
        cleanup.map((row) => row.id),
      ),
      set: Prisma.sql`state = 'CANCELED'`,
      remaining: Prisma.sql`${idsWhere(
        'id',
        cleanup.map((row) => row.id),
      )} AND state <> 'CANCELED'`,
    },
    {
      table: 'mailbox_provisioning_requests',
      column: 'state,payload',
      action: 'CANCELED; clear payload',
      where: idsWhere(
        'id',
        requests.map((row) => row.id),
      ),
      set: Prisma.sql`state = 'CANCELED', payload = '{}'`,
      remaining: Prisma.sql`${idsWhere(
        'id',
        requests.map((row) => row.id),
      )} AND (state <> 'CANCELED' OR payload <> '{}'::jsonb)`,
    },
    {
      table: 'agent_inbox_items',
      column: '* pending',
      action: 'DELETE',
      where: idsWhere(
        'id',
        inbox.map((row) => row.id),
      ),
    },
    {
      table: 'email_messages',
      column: '* draft',
      action: 'DELETE',
      where: idsWhere(
        'id',
        messages.map((row) => row.id),
      ),
    },
    {
      table: 'sms_messages',
      column: '* draft',
      action: 'DELETE',
      where: idsWhere(
        'id',
        sms.map((row) => row.id),
      ),
    },
  ];
  // Forward targets are structured actions, not arbitrary correspondence bodies.
  const forwardMatch = Prisma.sql`a->>'type' = 'FORWARD_COPY' AND lower(a->>'value') IN (${Prisma.join(keys.map((key) => key.toLowerCase()))})`;
  const actionArray = Prisma.sql`CASE WHEN jsonb_typeof(actions) = 'array' THEN actions ELSE '[]'::jsonb END`;
  rules.push({
    table: 'mail_rules',
    column: 'actions,enabled',
    action: 'remove person forward targets; disable rule',
    where: Prisma.sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${actionArray}) a WHERE ${forwardMatch})`,
    set: Prisma.sql`actions = COALESCE((SELECT jsonb_agg(a) FROM jsonb_array_elements(${actionArray}) a WHERE NOT COALESCE((${forwardMatch}), false)), '[]'::jsonb), enabled = false`,
    key: 'id',
    final: Prisma.sql`enabled = false AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${actionArray}) a WHERE ${forwardMatch})`,
  });
  return rules;
}
