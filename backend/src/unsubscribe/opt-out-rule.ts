import { EmailMessageCategory, OptOutCategory, SuppressedRecipientReason } from '@prisma/client';
import { normalizeAddress } from '../email/autonomy';

// EO-UNSUB-S1: the pure block rule of design EO-UNSUB-CATEGORY-1 (3.3), plus
// its transaction-scoped reader. NO send path calls either function yet; they
// become live in S3. A product opt-out (a recipient_opt_outs row, or a legacy
// suppressed_recipients row with reason UNSUBSCRIBED) blocks PRODUCT and
// UNSPECIFIED sends only. A hard block (BOUNCED, COMPLAINT, MANUAL) blocks
// every category and wins over an opt-out.

/** A product opt-out row as read from recipient_opt_outs. */
export interface OptOutRow {
  email: string;
  category: OptOutCategory;
}

/** A block-everything row as read from suppressed_recipients. */
export interface SuppressionRow {
  email: string;
  reason: SuppressedRecipientReason;
}

/** One blocking row with the table it came from. */
export interface BlockerRow {
  table: 'recipient_opt_outs' | 'suppressed_recipients';
  email: string;
  detail: { category?: OptOutCategory; reason?: SuppressedRecipientReason };
}

/**
 * The 3.3 truth table, exactly. `category` is the send's stored category;
 * UNSPECIFIED is checked like PRODUCT. Pure: no I/O, no clock, no randomness.
 *
 *   no rows                                              -> delivered
 *   opt-out PRODUCT (or legacy UNSUBSCRIBED suppression) -> blocked for
 *                                                            PRODUCT/UNSPECIFIED,
 *                                                            DELIVERED for SERVICE
 *   BOUNCED / COMPLAINT / MANUAL                         -> blocked for every
 *                                                            category
 *   opt-out AND hard block                               -> blocked (the hard
 *                                                            block wins)
 */
export function isBlocked(
  category: EmailMessageCategory,
  rows: { optOuts: OptOutRow[]; suppressions: SuppressionRow[] },
): boolean {
  const hasHardBlock = rows.suppressions.some(
    (row) =>
      row.reason === SuppressedRecipientReason.BOUNCED ||
      row.reason === SuppressedRecipientReason.COMPLAINT ||
      row.reason === SuppressedRecipientReason.MANUAL,
  );
  if (hasHardBlock) return true;
  if (category === EmailMessageCategory.SERVICE) return false;
  // PRODUCT and UNSPECIFIED (checked as PRODUCT): a product opt-out blocks.
  // 3.2 item 6: a legacy suppressed_recipients row with reason UNSUBSCRIBED
  // counts as a product opt-out only, so it blocks here but never for SERVICE.
  return (
    rows.optOuts.some((row) => row.category === OptOutCategory.PRODUCT) ||
    rows.suppressions.some((row) => row.reason === SuppressedRecipientReason.UNSUBSCRIBED)
  );
}

/**
 * The transaction surface this rule reads from. Structurally satisfied by a
 * Prisma TransactionClient (which S3 will pass in); kept structural so the
 * pure reader is unit-testable with a mock.
 */
export interface OptOutLookupTx {
  recipientOptOut: {
    findMany(args: unknown): Promise<{ email: string; category: OptOutCategory }[]>;
  };
  suppressedRecipient: {
    findMany(args: unknown): Promise<{ email: string; reason: SuppressedRecipientReason }[]>;
  };
}

/**
 * Read both tables inside the given transaction and return the first blocker
 * for any of the recipients (To, Cc and Bcc are all passed in), or null when
 * the send is delivered. Hard blocks win: a BOUNCED/COMPLAINT/MANUAL row
 * blocks every category, so it is reported even alongside an opt-out.
 */
export async function findBlockingSuppression(
  tx: OptOutLookupTx,
  workspaceId: string,
  recipients: string[],
  category: EmailMessageCategory,
): Promise<BlockerRow | null> {
  const emails = [
    ...new Set(recipients.map((recipient) => normalizeAddress(recipient)).filter(Boolean)),
  ];
  if (emails.length === 0) return null;

  const [optOuts, suppressions] = await Promise.all([
    tx.recipientOptOut.findMany({
      where: { workspaceId, email: { in: emails } },
      select: { email: true, category: true },
      orderBy: { createdAt: 'asc' },
    }),
    tx.suppressedRecipient.findMany({
      where: { workspaceId, email: { in: emails } },
      select: { email: true, reason: true },
      orderBy: { createdAt: 'asc' },
    }),
  ]);

  if (!isBlocked(category, { optOuts, suppressions })) return null;

  const hard = suppressions.find(
    (row) =>
      row.reason === SuppressedRecipientReason.BOUNCED ||
      row.reason === SuppressedRecipientReason.COMPLAINT ||
      row.reason === SuppressedRecipientReason.MANUAL,
  );
  if (hard) {
    return { table: 'suppressed_recipients', email: hard.email, detail: { reason: hard.reason } };
  }
  const optOut = optOuts.find((row) => row.category === OptOutCategory.PRODUCT);
  if (optOut) {
    return {
      table: 'recipient_opt_outs',
      email: optOut.email,
      detail: { category: optOut.category },
    };
  }
  // A legacy UNSUBSCRIBED suppression row counts as a product opt-out only.
  const legacy = suppressions.find((row) => row.reason === SuppressedRecipientReason.UNSUBSCRIBED);
  if (legacy) {
    return {
      table: 'suppressed_recipients',
      email: legacy.email,
      detail: { reason: legacy.reason },
    };
  }
  return null;
}
