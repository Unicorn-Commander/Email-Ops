import { ConflictException } from '@nestjs/common';
import { WorkspaceTxClient } from '../prisma/prisma.service';

/**
 * Per-workspace create cap, race-free (EO-165-P3c, EO167-F-2).
 *
 * A count-then-create in READ COMMITTED lets two concurrent creates both see
 * `count < cap` and both insert. This takes a transaction-scoped advisory lock
 * keyed on (kind, workspace) BEFORE counting, inside the SAME transaction as the
 * insert: a second create of the same kind in the same workspace waits for the
 * first to COMMIT, then counts the committed row. The lock is released at the
 * end of the transaction, so it covers only the create, never the engine call
 * that follows it.
 */
const CAP_MESSAGES: Record<string, (cap: number) => string> = {
  agent: (cap) => `This workspace has reached its agent limit (${cap}).`,
  mailbox: (cap) => `This workspace has reached its mailbox limit (${cap}).`,
  scheduled_send: (cap) => `This workspace has reached its limit of ${cap} pending scheduled sends`,
};

export async function assertUnderWorkspaceCap(
  tx: WorkspaceTxClient,
  kind: 'agent' | 'mailbox' | 'scheduled_send',
  workspaceId: string,
  cap: number | null | undefined,
  count: () => Promise<number>,
): Promise<void> {
  if (cap == null) return;
  const key = `${kind}-cap:${workspaceId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  if ((await count()) >= cap) {
    const message =
      CAP_MESSAGES[kind]?.(cap) ?? `This workspace has reached its ${kind} limit (${cap}).`;
    throw new ConflictException(message);
  }
}
