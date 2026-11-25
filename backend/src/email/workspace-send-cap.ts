import { HttpException, HttpStatus, Logger } from '@nestjs/common';
import { EmailMessageStatus, type Prisma } from '@prisma/client';

/** EO-ABUSE-1b: error code on the 429 a workspace gets over its rolling 24 h send cap. */
export const WORKSPACE_SEND_CAP_CODE = 'workspace_daily_send_cap_exceeded';
const DEFAULT_WORKSPACE_DAILY_SEND_CAP = 500;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const logger = new Logger('WorkspaceSendCap');

/** EO_WORKSPACE_DAILY_SEND_CAP: unset/invalid = 500, 0 = no cap. */
export function workspaceDailySendCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.EO_WORKSPACE_DAILY_SEND_CAP;
  if (raw === undefined || raw.trim() === '') return DEFAULT_WORKSPACE_DAILY_SEND_CAP;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_WORKSPACE_DAILY_SEND_CAP;
}

export function countRecipients(m: {
  toAddress?: string | null;
  toAddresses?: string[] | null;
  ccAddresses?: string[] | null;
  bccAddresses?: string[] | null;
}): number {
  const all = [
    m.toAddress,
    ...(m.toAddresses ?? []),
    ...(m.ccAddresses ?? []),
    ...(m.bccAddresses ?? []),
  ];
  return new Set(all.filter((a): a is string => !!a).map((a) => a.trim().toLowerCase())).size;
}

/**
 * Refuse (429, nothing sent) when `incoming` recipients would take the workspace
 * past the cap over the trailing 24 h. Call inside the staging tx BEFORE the row
 * is created / the approval is claimed, so a refusal leaves no partial state.
 */
export async function assertWorkspaceSendCap(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  incoming: number,
  excludeMessageId?: string,
  now: Date = new Date(),
): Promise<void> {
  const cap = workspaceDailySendCap();
  if (cap === 0) return;
  const since = new Date(now.getTime() - WINDOW_MS);
  const rows = await tx.emailMessage.findMany({
    where: {
      workspaceId,
      direction: 'SENT',
      status: {
        in: [
          EmailMessageStatus.QUEUED,
          EmailMessageStatus.SENT,
          EmailMessageStatus.DELIVERED,
          EmailMessageStatus.BOUNCED,
          EmailMessageStatus.UNKNOWN_OUTCOME,
        ],
      },
      ...(excludeMessageId ? { id: { not: excludeMessageId } } : {}),
      OR: [{ sentAt: { gte: since } }, { sentAt: null, createdAt: { gte: since } }],
    },
    select: { toAddress: true, toAddresses: true, ccAddresses: true, bccAddresses: true },
    // Every counted row has >= 1 recipient, so cap rows already prove "over".
    take: cap,
  });
  const used = rows.reduce((total, r) => total + countRecipients(r), 0);
  if (used + incoming > cap) {
    logger.warn(
      `workspace ${workspaceId} send cap: ${used} recipients in 24h + ${incoming} incoming > ${cap}`,
    );
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: WORKSPACE_SEND_CAP_CODE,
        message: `This workspace has reached its daily send limit (${cap} recipients per rolling 24 hours). Nothing was sent.`,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
