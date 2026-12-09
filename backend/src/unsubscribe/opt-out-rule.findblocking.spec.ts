import { EmailMessageCategory, OptOutCategory, SuppressedRecipientReason } from '@prisma/client';
import { findBlockingSuppression } from './opt-out-rule';

/**
 * EO-UNSUB-S1: findBlockingSuppression reads both tables inside the given
 * transaction and returns the first blocker. Recipient lists carry To, Cc and
 * Bcc addresses together; every one of them is checked. The function is
 * exported and called from nowhere yet (S3 wires it in).
 */
describe('findBlockingSuppression: To, Cc and Bcc recipients (EO-UNSUB-S1)', () => {
  const workspaceId = 'workspace-fictional-555';
  const TO = 'to-recipient@example.test';
  const CC = 'Cc.Recipient@Example.test';
  const BCC = ' bcc-recipient@example.test ';

  function makeTx(rows: {
    optOuts?: { email: string; category: OptOutCategory }[];
    suppressions?: { email: string; reason: SuppressedRecipientReason }[];
  }) {
    const seen: { table: string; where: unknown }[] = [];
    const tx = {
      recipientOptOut: {
        findMany: jest.fn().mockImplementation(({ where }: any) => {
          seen.push({ table: 'recipient_opt_outs', where });
          return Promise.resolve((rows.optOuts ?? []).filter((row) => where.email.in.includes(row.email)));
        }),
      },
      suppressedRecipient: {
        findMany: jest.fn().mockImplementation(({ where }: any) => {
          seen.push({ table: 'suppressed_recipients', where });
          return Promise.resolve((rows.suppressions ?? []).filter((row) => where.email.in.includes(row.email)));
        }),
      },
    };
    return { tx: tx as never, seen };
  }

  it('queries both tables in one transaction with the normalized To/Cc/Bcc set', async () => {
    const { tx, seen } = makeTx({});
    await findBlockingSuppression(tx, workspaceId, [TO, CC, BCC], EmailMessageCategory.PRODUCT);
    expect(seen).toHaveLength(2);
    expect(seen[0].table).toBe('recipient_opt_outs');
    expect(seen[0].where).toEqual({
      workspaceId,
      email: { in: [TO, CC.toLowerCase(), BCC.trim().toLowerCase()] },
    });
    expect(seen[1].table).toBe('suppressed_recipients');
    expect(seen[1].where).toEqual({
      workspaceId,
      email: { in: [TO, CC.toLowerCase(), BCC.trim().toLowerCase()] },
    });
  });

  it('an opt-out on the Bcc recipient blocks a PRODUCT send', async () => {
    const { tx } = makeTx({
      optOuts: [{ email: BCC.trim().toLowerCase(), category: OptOutCategory.PRODUCT }],
    });
    const blocker = await findBlockingSuppression(
      tx,
      workspaceId,
      [TO, CC, BCC],
      EmailMessageCategory.PRODUCT,
    );
    expect(blocker).toEqual({
      table: 'recipient_opt_outs',
      email: BCC.trim().toLowerCase(),
      detail: { category: OptOutCategory.PRODUCT },
    });
  });

  it('an opt-out on the Cc recipient blocks an UNSPECIFIED send', async () => {
    const { tx } = makeTx({
      optOuts: [{ email: CC.toLowerCase(), category: OptOutCategory.PRODUCT }],
    });
    const blocker = await findBlockingSuppression(
      tx,
      workspaceId,
      [TO, CC, BCC],
      EmailMessageCategory.UNSPECIFIED,
    );
    expect(blocker).not.toBeNull();
    expect(blocker!.email).toBe(CC.toLowerCase());
  });

  it('an opt-out on the To recipient does not block a SERVICE send', async () => {
    const { tx } = makeTx({
      optOuts: [{ email: TO, category: OptOutCategory.PRODUCT }],
    });
    await expect(
      findBlockingSuppression(tx, workspaceId, [TO, CC, BCC], EmailMessageCategory.SERVICE),
    ).resolves.toBeNull();
  });

  it('a BOUNCED suppression on the Cc recipient blocks a SERVICE send', async () => {
    const { tx } = makeTx({
      suppressions: [{ email: CC.toLowerCase(), reason: SuppressedRecipientReason.BOUNCED }],
    });
    const blocker = await findBlockingSuppression(
      tx,
      workspaceId,
      [TO, CC, BCC],
      EmailMessageCategory.SERVICE,
    );
    expect(blocker).toEqual({
      table: 'suppressed_recipients',
      email: CC.toLowerCase(),
      detail: { reason: SuppressedRecipientReason.BOUNCED },
    });
  });

  it('a legacy UNSUBSCRIBED suppression on the To recipient blocks PRODUCT but not SERVICE', async () => {
    const { tx } = makeTx({
      suppressions: [{ email: TO, reason: SuppressedRecipientReason.UNSUBSCRIBED }],
    });
    const product = await findBlockingSuppression(
      tx,
      workspaceId,
      [TO, CC, BCC],
      EmailMessageCategory.PRODUCT,
    );
    expect(product).toEqual({
      table: 'suppressed_recipients',
      email: TO,
      detail: { reason: SuppressedRecipientReason.UNSUBSCRIBED },
    });
    await expect(
      findBlockingSuppression(tx, workspaceId, [TO, CC, BCC], EmailMessageCategory.SERVICE),
    ).resolves.toBeNull();
  });

  it('the hard block wins: BOUNCED is reported alongside a Bcc opt-out', async () => {
    const { tx } = makeTx({
      optOuts: [{ email: BCC.trim().toLowerCase(), category: OptOutCategory.PRODUCT }],
      suppressions: [{ email: TO, reason: SuppressedRecipientReason.BOUNCED }],
    });
    const blocker = await findBlockingSuppression(
      tx,
      workspaceId,
      [TO, CC, BCC],
      EmailMessageCategory.SERVICE,
    );
    expect(blocker).toEqual({
      table: 'suppressed_recipients',
      email: TO,
      detail: { reason: SuppressedRecipientReason.BOUNCED },
    });
  });

  it('no rows: delivered for every category', async () => {
    const { tx } = makeTx({});
    for (const category of [
      EmailMessageCategory.PRODUCT,
      EmailMessageCategory.UNSPECIFIED,
      EmailMessageCategory.SERVICE,
    ]) {
      await expect(
        findBlockingSuppression(tx, workspaceId, [TO, CC, BCC], category),
      ).resolves.toBeNull();
    }
  });

  it('a recipient not in any table does not block', async () => {
    const { tx } = makeTx({
      optOuts: [{ email: 'other-person@example.test', category: OptOutCategory.PRODUCT }],
      suppressions: [{ email: 'other-person@example.test', reason: SuppressedRecipientReason.MANUAL }],
    });
    await expect(
      findBlockingSuppression(tx, workspaceId, [TO, CC, BCC], EmailMessageCategory.PRODUCT),
    ).resolves.toBeNull();
  });

  it('an empty recipient list reads nothing', async () => {
    const { tx, seen } = makeTx({
      optOuts: [{ email: TO, category: OptOutCategory.PRODUCT }],
    });
    await expect(
      findBlockingSuppression(tx, workspaceId, [], EmailMessageCategory.PRODUCT),
    ).resolves.toBeNull();
    await expect(
      findBlockingSuppression(tx, workspaceId, ['  '], EmailMessageCategory.PRODUCT),
    ).resolves.toBeNull();
    expect(seen).toHaveLength(0);
  });
});
