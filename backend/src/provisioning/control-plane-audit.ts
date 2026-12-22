import { Prisma } from '@prisma/client';

/**
 * EO-MEMBER-ADD-1: one audit row for every control-plane member add and
 * removal. It holds the result code, the actor (always "control plane"), the
 * workspace and the subject (a membership key, never an address) and nothing
 * else: no email, no token, no request body. A database error here is thrown
 * to the caller: a change that cannot be audited is not answered as done.
 */
export async function recordControlPlaneAudit(
  tx: Pick<Prisma.TransactionClient, 'membershipControlPlaneAudit'>,
  entry: { workspaceId: string; action: 'ADD' | 'REMOVE'; result: string; subject: string },
): Promise<void> {
  await tx.membershipControlPlaneAudit.create({
    data: {
      workspaceId: entry.workspaceId,
      action: entry.action,
      result: entry.result,
      actor: 'control plane',
      subject: entry.subject,
    },
  });
}
