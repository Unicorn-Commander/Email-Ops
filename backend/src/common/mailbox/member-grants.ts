import { BadRequestException } from '@nestjs/common';
import { MailboxOwnerKind, MembershipStatus } from '@prisma/client';
import { WorkspaceTxClient } from '../../prisma/prisma.service';

/**
 * EO-VIS-1: per-person grants on SHARED/AGENT mailboxes and on agents.
 *
 * The resolver (resolveMailboxScope) reads these rows; this file owns the
 * writes. A grant on a HUMAN mailbox is refused here and ignored by the
 * resolver, so no grant can ever open a coworker's private mailbox.
 */

/** The membership key a caller's grants hang off, or null when not a member. */
export async function memberKeyFor(
  tx: WorkspaceTxClient,
  workspaceId: string,
  ucUid: string | null | undefined,
): Promise<string | null> {
  const key = ucUid?.trim();
  // Same duck-typing as the resolver: a client without the identity models
  // (a hermetic unit fake) has no membership to grant to.
  if (!key || !tx.membership?.findUnique) return null;
  const user = await tx.user?.findFirst({
    where: { OR: [{ keycloakId: key }, { id: key }] },
    select: { id: true, keycloakId: true },
  });
  // Same tiebreak as the resolver: the keycloakId row is canonical.
  const ordered = [
    ...new Set([user?.keycloakId ?? key, key, user?.id].filter(Boolean)),
  ] as string[];
  for (const userKey of ordered) {
    const row = await tx.membership.findUnique({
      where: { userKey_workspaceId: { userKey, workspaceId } },
      select: { userKey: true, status: true },
    });
    // EOREM-7: a REVOKED row is a removal on record, not a member. It decides
    // alone (no fall through to a legacy row), and nothing is granted to it:
    // the row stays after a removal, so a grant written here would wait for
    // the person and come back with them.
    if (row) return row.status === MembershipStatus.REVOKED ? null : row.userKey;
  }
  return null;
}

/**
 * Grant the creator of a SHARED/AGENT mailbox or an agent access to it, so the
 * person who made it can use it. No membership (worker/system path): no grant.
 */
export async function grantToCreator(
  tx: WorkspaceTxClient,
  workspaceId: string,
  ucUid: string | null | undefined,
  target: { mailboxAccountId: string; ownerKind: string } | { agentId: string },
): Promise<void> {
  const memberKey = await memberKeyFor(tx, workspaceId, ucUid);
  if (!memberKey) return;
  if ('agentId' in target) {
    await tx.agentGrant.upsert({
      where: {
        workspaceId_memberKey_agentId: { workspaceId, memberKey, agentId: target.agentId },
      },
      create: { workspaceId, memberKey, agentId: target.agentId, grantedByKey: memberKey },
      update: {},
    });
    return;
  }
  if (target.ownerKind === MailboxOwnerKind.HUMAN) return;
  await tx.mailboxGrant.upsert({
    where: {
      workspaceId_memberKey_mailboxAccountId: {
        workspaceId,
        memberKey,
        mailboxAccountId: target.mailboxAccountId,
      },
    },
    create: {
      workspaceId,
      memberKey,
      mailboxAccountId: target.mailboxAccountId,
      grantedByKey: memberKey,
    },
    update: {},
  });
}

export interface MemberGrantSet {
  mailboxIds: string[];
  agentIds: string[];
}

/**
 * Replace one member's grants with exactly `next` (REPLACE semantics, like the
 * Space PUT). 400 on an id outside the workspace or on a HUMAN mailbox.
 */
export async function replaceMemberGrants(
  tx: WorkspaceTxClient,
  workspaceId: string,
  memberKey: string,
  next: MemberGrantSet,
  grantedByKey: string | null,
): Promise<MemberGrantSet> {
  const mailboxIds = [...new Set(next.mailboxIds)];
  const agentIds = [...new Set(next.agentIds)];
  const mailboxes = mailboxIds.length
    ? await tx.mailboxAccount.findMany({
        where: { workspaceId, id: { in: mailboxIds } },
        select: { id: true, ownerKind: true },
      })
    : [];
  if (mailboxes.length !== mailboxIds.length) {
    throw new BadRequestException('mailbox_ids must reference mailboxes in this workspace.');
  }
  if (mailboxes.some((m) => m.ownerKind === MailboxOwnerKind.HUMAN)) {
    throw new BadRequestException(
      'A personal (HUMAN) mailbox cannot be granted: it is private to its owner.',
    );
  }
  const agents = agentIds.length
    ? await tx.agent.findMany({
        where: { workspaceId, id: { in: agentIds } },
        select: { id: true },
      })
    : [];
  if (agents.length !== agentIds.length) {
    throw new BadRequestException('agent_ids must reference agents in this workspace.');
  }

  await tx.mailboxGrant.deleteMany({
    where: { workspaceId, memberKey, mailboxAccountId: { notIn: mailboxIds } },
  });
  await tx.agentGrant.deleteMany({
    where: { workspaceId, memberKey, agentId: { notIn: agentIds } },
  });
  if (mailboxIds.length) {
    await tx.mailboxGrant.createMany({
      data: mailboxIds.map((mailboxAccountId) => ({
        workspaceId,
        memberKey,
        mailboxAccountId,
        grantedByKey,
      })),
      skipDuplicates: true,
    });
  }
  if (agentIds.length) {
    await tx.agentGrant.createMany({
      data: agentIds.map((agentId) => ({ workspaceId, memberKey, agentId, grantedByKey })),
      skipDuplicates: true,
    });
  }
  return readMemberGrants(tx, workspaceId, memberKey);
}

export async function readMemberGrants(
  tx: WorkspaceTxClient,
  workspaceId: string,
  memberKey: string,
): Promise<MemberGrantSet> {
  const [mb, ag] = await Promise.all([
    tx.mailboxGrant.findMany({
      where: { workspaceId, memberKey },
      select: { mailboxAccountId: true },
      orderBy: { createdAt: 'asc' },
    }),
    tx.agentGrant.findMany({
      where: { workspaceId, memberKey },
      select: { agentId: true },
      orderBy: { createdAt: 'asc' },
    }),
  ]);
  return { mailboxIds: mb.map((r) => r.mailboxAccountId), agentIds: ag.map((r) => r.agentId) };
}
