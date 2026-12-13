/**
 * EO-STATUS-GUARD-1 (S8) on REAL Postgres: recordEngagementEvent claims the
 * monotonic status advance from the observed prior status.
 *
 *   - two racing webhooks for the SAME message (a Bounce → BOUNCED started
 *     first, a Delivery → DELIVERED behind it): the terminal rung must win.
 *     The unguarded blind overwrite let the later-arriving DELIVERED clobber a
 *     committed BOUNCED (a regression); the guarded loser re-reads the fresh
 *     status and holds. Final status is BOUNCED, deterministically.
 *   - a webhook whose claim misses (a racing capture advanced the message)
 *     re-reads and re-decides ONCE: it still advances to its higher rung
 *     (BOUNCED) rather than erroring or writing blind.
 *
 * Deterministic: a SELECT ... FOR UPDATE barrier parks the status UPDATEs;
 * the Postgres lock queue preserves the start order. Fictional data only.
 */
import { randomUUID } from 'crypto';
import { EmailMessageStatus } from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import type { EngagementCaptureInput } from '../email/email.types';

describe('recordEngagementEvent status claim (EO-STATUS-GUARD-1 S8, real Postgres)', () => {
  let prisma: PrismaService;
  let service: EmailService;
  const workspaceId = `sg1-engage-${randomUUID()}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: workspaceId, slug: `sg1-engage-${workspaceId}`, displayName: 'SG1 engagement fixture' },
    });
    service = new EmailService(prisma, {} as never, {} as never, {} as never);
  });

  afterAll(async () => {
    await prisma.emailEngagementEvent.deleteMany({ where: { workspaceId } });
    await prisma.emailMessage.deleteMany({ where: { workspaceId } });
    await prisma.workspace.delete({ where: { id: workspaceId } });
    await prisma.$disconnect();
  });

  async function seedMessage(status: EmailMessageStatus, ref: string): Promise<{ id: string; pmid: string }> {
    const pmid = `pmid-sg1-${ref}-${randomUUID()}`;
    const msg = await prisma.emailMessage.create({
      data: {
        workspaceId,
        contactId: `contact-sg1-${randomUUID()}`,
        threadId: `sg1-thread-${randomUUID()}`,
        externalSource: 'customer-ops',
        externalRef: ref,
        mode: 'SEND',
        status,
        direction: 'SENT',
        toAddress: 'lead@example.com',
        subject: 'Fictional engagement target',
        providerMessageId: pmid,
      },
    });
    return { id: msg.id, pmid };
  }

  function input(pmid: string, eventId: string, recordType: string, statusTarget: EmailMessageStatus): EngagementCaptureInput {
    return {
      provider: 'postmark',
      providerMessageId: pmid,
      providerEventId: eventId,
      recordType,
      normalizedKind: null,
      statusTarget,
      occurredAt: new Date(),
      raw: { fixture: true },
    };
  }

  it('racing Bounce + Delivery: the terminal BOUNCED wins (no regression)', async () => {
    const { id: msgId, pmid } = await seedMessage(EmailMessageStatus.SENT, 'race');

    // Barrier: pin the message row so BOTH status UPDATEs park on this lock;
    // the Postgres lock queue then releases them in start order (bounce first).
    let lockHeld!: () => void;
    const lockHeldAt = new Promise<void>((resolve) => (lockHeld = resolve));
    const barrier = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "email_messages" WHERE id = ${msgId} FOR UPDATE`;
        lockHeld();
        await new Promise((resolve) => setTimeout(resolve, 800));
      },
      { timeout: 20_000 },
    );

    // The Bounce starts first (and parks first on the lock); the Delivery
    // follows. Without the guard, the Delivery's blind overwrite lands LAST
    // and regresses the committed BOUNCED back to DELIVERED.
    const bounced = (async () => {
      await lockHeldAt;
      return service.recordEngagementEvent(input(pmid, `evt-sg1-bounce-${randomUUID()}`, 'Bounce', EmailMessageStatus.BOUNCED));
    })();
    await new Promise((resolve) => setTimeout(resolve, 300)); // bounce is queued on the lock
    const delivered = service.recordEngagementEvent(
      input(pmid, `evt-sg1-delivery-${randomUUID()}`, 'Delivery', EmailMessageStatus.DELIVERED),
    );

    await barrier;
    const [bounceRes, deliveryRes] = await Promise.all([bounced, delivered]);

    // Both events were captured (distinct provider event ids).
    expect(bounceRes.outcome).toBe('recorded');
    expect(deliveryRes.outcome).toBe('recorded');

    const events = await prisma.emailEngagementEvent.count({ where: { workspaceId, emailMessageId: msgId } });
    expect(events).toBe(2);

    // The terminal rung wins regardless of commit order.
    const msg = await prisma.emailMessage.findUnique({ where: { id: msgId } });
    expect(msg?.status).toBe(EmailMessageStatus.BOUNCED);
  });

  it('a missed claim re-reads and re-decides: still advances to the higher rung', async () => {
    const { id: msgId, pmid } = await seedMessage(EmailMessageStatus.QUEUED, 'rede');

    // Barrier: while the webhook's claim (WHERE status = QUEUED) is parked on
    // this lock, commit a racing capture QUEUED → SENT and release.
    let lockHeld!: () => void;
    const lockHeldAt = new Promise<void>((resolve) => (lockHeld = resolve));
    const barrier = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "email_messages" WHERE id = ${msgId} FOR UPDATE`;
        lockHeld();
        await new Promise((resolve) => setTimeout(resolve, 500));
        await tx.emailMessage.update({
          where: { id: msgId },
          data: { status: EmailMessageStatus.SENT },
        });
      },
      { timeout: 20_000 },
    );

    const resPromise = (async () => {
      await lockHeldAt;
      return service.recordEngagementEvent(
        input(pmid, `evt-sg1-bounce2-${randomUUID()}`, 'Bounce', EmailMessageStatus.BOUNCED),
      );
    })();

    await barrier;
    const res = await resPromise;

    expect(res.outcome).toBe('recorded');
    expect(res.statusAdvanced).toBe(true);
    const msg = await prisma.emailMessage.findUnique({ where: { id: msgId } });
    expect(msg?.status).toBe(EmailMessageStatus.BOUNCED);
  });
});
