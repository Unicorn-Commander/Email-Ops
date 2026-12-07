import { BadRequestException, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { EmailMessageStatus, type Prisma } from '@prisma/client';

/** EO-ABUSE-1b: error code on the 429 a workspace gets over its rolling 24 h send cap. */
export const WORKSPACE_SEND_CAP_CODE = 'workspace_daily_send_cap_exceeded';
/** EO-ABUSE-1-N2: a single send with more recipients than the whole cap can never succeed. */
export const SEND_EXCEEDS_CAP_CODE = 'send_exceeds_daily_cap';
/**
 * EO-ABUSE-1-F3F4: waiting for the per-workspace lock timed out. Distinct from the
 * cap itself: nothing was counted against the workspace, so a scheduler retries on
 * its next tick with no deferral or backoff bump.
 */
export const SEND_CAP_LOCK_TIMEOUT_CODE = 'workspace_send_cap_lock_timeout';
const DEFAULT_WORKSPACE_DAILY_SEND_CAP = 500;
/** Longest wait for the per-workspace send-cap lock. */
export const LOCK_TIMEOUT_MS = 5000;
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
 * past the cap over the trailing 24 h. Usage = emailMessage recipients PLUS
 * mail-rule FORWARD_COPY claims (one recipient each) — one total for every send
 * path. Call inside the staging tx BEFORE the row is created / the approval is
 * claimed, so a refusal leaves no partial state.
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
  if (incoming > cap) {
    // Never deferrable (isWorkspaceSendCapError is false): fail visibly to the sender.
    throw new BadRequestException({
      statusCode: HttpStatus.BAD_REQUEST,
      code: SEND_EXCEEDS_CAP_CODE,
      message: `This message has ${incoming} recipients, more than the workspace daily send limit of ${cap}. Nothing was sent; split it into smaller sends or ask an admin to raise the limit.`,
    });
  }
  const since = new Date(now.getTime() - WINDOW_MS);
  // EO-ABUSE-1-F4: serialize the read-count-insert per workspace. The lock is
  // transaction-scoped, so it is released at commit, after the caller's insert
  // (compose) or QUEUED claim (agent-inbox approve) is visible to the next reader.
  // EO-ABUSE-1-R3-3: bounded wait, so a stuck holder cannot pin pool connections.
  // A timeout is retryable with its own code: nothing was sent, the tx rolls back.
  let previousTimeout = '0';
  try {
    const cur = await tx.$queryRaw<
      Array<{ v: string }>
    >`SELECT current_setting('lock_timeout') AS v`;
    if (typeof cur?.[0]?.v === 'string') previousTimeout = cur[0].v;
    await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`eo-send-cap:${workspaceId}`}, 0))`;
  } catch (err) {
    if (!/lock timeout|55P03/i.test(String((err as Error)?.message ?? err))) throw err;
    logger.warn(`workspace ${workspaceId} send cap lock wait timed out`);
    throw new HttpException(
      {
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        code: SEND_CAP_LOCK_TIMEOUT_CODE,
        message:
          'This workspace is busy sending right now; try again in a moment. Nothing was sent.',
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }
  // EO-ABUSE-1-NEW5: the wait bound applies to the lock only; put back whatever
  // the caller's transaction had (not a hard 0).
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${previousTimeout}, true)`;
  // EO-FWD-1 r2: FORWARD_COPY sends are mailRuleForward rows, not emailMessage
  // rows, but they are sends — count them here, under the same per-workspace
  // lock, so compose, approval and forward all see ONE total (one recipient
  // each). claimForward writes { workspaceId, createdAt = now() }, which is
  // exactly what this read counts, so the next check sees the claim.
  const forwarded = await countMailRuleForwardSends(tx, workspaceId, since);
  const rows = await tx.emailMessage.findMany({
    where: {
      workspaceId,
      // EO-ABUSE-1-F3: a staged agent draft keeps direction DRAFT after approval,
      // so the status filter (not the direction) separates sent from unsent.
      direction: { in: ['SENT', 'DRAFT'] },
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
      OR: [
        { sentAt: { gte: since } },
        { sentAt: null, createdAt: { gte: since } },
        // EO-ABUSE-1-N3: in flight (an approved old agent draft keeps its old
        // createdAt) only while its status was touched inside the window; a row
        // stuck QUEUED/UNKNOWN_OUTCOME longer than that stops counting.
        {
          sentAt: null,
          updatedAt: { gte: since },
          status: { in: [EmailMessageStatus.QUEUED, EmailMessageStatus.UNKNOWN_OUTCOME] },
        },
      ],
    },
    select: { toAddress: true, toAddresses: true, ccAddresses: true, bccAddresses: true },
    // Every counted row has >= 1 recipient, so cap rows already prove "over".
    take: cap,
  });
  const used = rows.reduce((total, r) => total + countRecipients(r), 0) + forwarded;
  if (used + incoming > cap) {
    logger.warn(
      `workspace ${workspaceId} send cap: ${used} recipients in 24h + ${incoming} incoming > ${cap}`,
    );
    throw capExceededError(
      `This workspace has reached its daily send limit (${cap} recipients per rolling 24 hours). Nothing was sent.`,
    );
  }
}

/**
 * EO-FWD-1 r2: FORWARD_COPY claims (mail_rule_forwards rows) inside the cap
 * window, one recipient each — the SAME window and the same per-workspace
 * advisory lock as the emailMessage read above, so every caller of this helper
 * (compose, approval, forward) sees one total. The `if` only covers legacy
 * in-memory tx doubles without the model; a real Prisma client always has it.
 */
async function countMailRuleForwardSends(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  since: Date,
): Promise<number> {
  if (!tx.mailRuleForward) return 0;
  return tx.mailRuleForward.count({ where: { workspaceId, createdAt: { gte: since } } });
}

function capExceededError(message: string): HttpException {
  return new HttpException(
    { statusCode: HttpStatus.TOO_MANY_REQUESTS, code: WORKSPACE_SEND_CAP_CODE, message },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

/** True for the 429 assertWorkspaceSendCap throws. */
export function isWorkspaceSendCapError(err: unknown): boolean {
  if (!(err instanceof HttpException)) return false;
  const body = err.getResponse();
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { code?: string }).code === WORKSPACE_SEND_CAP_CODE
  );
}

/** True for the 503 assertWorkspaceSendCap throws when the lock wait timed out. */
export function isSendCapLockTimeoutError(err: unknown): boolean {
  if (!(err instanceof HttpException)) return false;
  const body = err.getResponse();
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { code?: string }).code === SEND_CAP_LOCK_TIMEOUT_CODE
  );
}

/** Backoff for a send held by the cap: 30 min doubling per deferral, at most 6 h. */
export function sendCapDeferralMs(deferrals: number): number {
  return Math.min(30 * 60 * 1000 * 2 ** Math.max(0, Math.min(deferrals, 4)), 6 * 60 * 60 * 1000);
}

/** True for the permanent 400 assertWorkspaceSendCap throws when one send exceeds the whole cap. */
export function isSendExceedsCapError(err: unknown): boolean {
  if (!(err instanceof BadRequestException)) return false;
  const body = err.getResponse();
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { code?: string }).code === SEND_EXCEEDS_CAP_CODE
  );
}
