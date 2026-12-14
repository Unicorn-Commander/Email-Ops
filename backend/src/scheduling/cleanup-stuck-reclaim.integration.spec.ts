/**
 * EO-STATUS-GUARD-1C (P3-a) on REAL Postgres: a CLEANUP inbox item stranded
 * APPROVED with reviewedAt null (a process death during the native bulk move,
 * or a failed final stamp/audit tx after the #216 claim) is reclaimed by the
 * scheduling sweep once the claim is older than the SAME window the stuck
 * cleanup-BATCH sweep uses (CLEANUP_STUCK_CLAIM_MINUTES, default 30): back to
 * PENDING with an audit line, workspace-scoped, exactly once.
 *
 *   - an item older than the window goes back to PENDING once (a second sweep
 *     finds nothing left to reclaim: still PENDING, still one audit line);
 *   - a fresh claim (younger than the window) is left alone;
 *   - a COMPLETED approval (reviewedAt stamped) and a stuck EMAIL item are
 *     out of scope for this sweep.
 *
 * Fictional example.com data only. Rows are aged with raw SQL (updatedAt is
 * Prisma-managed), so the sweep's window is exercised deterministically.
 */
import { randomUUID } from 'crypto';
import {
  AgentActionKind,
  AgentInboxKind,
  AgentInboxState,
  MembershipStatus,
  User,
  WorkspaceRole,
} from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import {
  STUCK_APPROVED_CLEANUP_BATCH_MINUTES_ENV,
  stuckApprovedCleanupItemReason,
  SchedulingService,
} from './scheduling.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { EmailService } from '../email/email.service';

describe('reclaimStuckApprovedCleanupItems (EO-STATUS-GUARD-1C P3-a, real Postgres)', () => {
  let prisma: PrismaService;
  let service: SchedulingService;
  let user: User;
  const workspaceId = randomUUID();
  const ucUid = `sg1c-reclaim-${randomUUID()}`;
  const savedEnv = process.env[STUCK_APPROVED_CLEANUP_BATCH_MINUTES_ENV];

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    delete process.env[STUCK_APPROVED_CLEANUP_BATCH_MINUTES_ENV];
    prisma = new PrismaService();
    await prisma.$connect();
    user = await prisma.user.create({
      data: {
        id: randomUUID(),
        keycloakId: ucUid,
        email: `sg1c-reclaim-${randomUUID()}@example.com`,
        username: `sg1c-reclaim-${randomUUID()}`,
      },
    });
    await prisma.workspace.create({
      data: {
        id: workspaceId,
        slug: `sg1c-reclaim-${workspaceId}`,
        displayName: 'SG1C reclaim fixture',
      },
    });
    await prisma.membership.create({
      data: {
        userKey: ucUid,
        workspaceId,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
      },
    });
    service = new SchedulingService(
      prisma,
      {} as unknown as StalwartPort,
      {} as unknown as MailProviderPort,
      {} as unknown as EmailService,
    );
  });

  afterAll(async () => {
    if (savedEnv !== undefined) process.env[STUCK_APPROVED_CLEANUP_BATCH_MINUTES_ENV] = savedEnv;
    else delete process.env[STUCK_APPROVED_CLEANUP_BATCH_MINUTES_ENV];
    await prisma.workspace.delete({ where: { id: workspaceId } }); // cascades items
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  });

  async function cleanupItem(agentKey: string, opts: { reviewedAt?: Date | null } = {}) {
    return prisma.agentInboxItem.create({
      data: {
        workspaceId,
        kind: AgentInboxKind.CLEANUP,
        draftedBy: agentKey,
        summary: 'Archive fictional threads',
        state: AgentInboxState.APPROVED,
        reviewedAt: opts.reviewedAt ?? null,
        reviewedByUcUid: opts.reviewedAt ? ucUid : null,
        payload: { native: true, thread_ids: ['thr-x'], action: 'ARCHIVE' },
      },
    });
  }

  async function ageItem(id: string, minutesAgo: number): Promise<void> {
    // UTC-safe: the column is timestamp(3) without time zone and a bound JS
    // Date can land as local wall time on some hosts, so the shift is
    // computed in SQL against the UTC clock.
    await prisma.$executeRaw`UPDATE agent_inbox_items
      SET "updatedAt" = (now() AT TIME ZONE 'utc') - (${minutesAgo} * interval '1 minute')
      WHERE id = ${id}`;
  }

  it('an item APPROVED with reviewedAt null older than the window goes back to PENDING once', async () => {
    const row = await cleanupItem('fictional-stuck-cleaner');
    await ageItem(row.id, 45); // older than the 30-minute default window

    // RED on main: reclaimStuckApprovedCleanupItems does not exist there.
    await expect(service.reclaimStuckApprovedCleanupItems()).resolves.toBe(1);

    const after = await prisma.agentInboxItem.findUnique({ where: { id: row.id } });
    expect(after?.state).toBe(AgentInboxState.PENDING);
    expect(after?.reviewedAt).toBeNull();
    expect(after?.reviewedByUcUid).toBeNull();

    const audits = await prisma.agentActionEvent.findMany({
      where: { workspaceId, kind: AgentActionKind.SEND_RECOVERED, agentKey: 'fictional-stuck-cleaner' },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toBe(stuckApprovedCleanupItemReason(30 * 60_000));

    // The reclaim happens ONCE: the second sweep has nothing left to do.
    await expect(service.reclaimStuckApprovedCleanupItems()).resolves.toBe(0);
    const again = await prisma.agentActionEvent.count({
      where: { workspaceId, kind: AgentActionKind.SEND_RECOVERED, agentKey: 'fictional-stuck-cleaner' },
    });
    expect(again).toBe(1);
    const stillPending = await prisma.agentInboxItem.findUnique({ where: { id: row.id } });
    expect(stillPending?.state).toBe(AgentInboxState.PENDING);
  });

  it('leaves a fresh claim, a completed approval, and a stuck EMAIL item alone', async () => {
    const fresh = await cleanupItem('fictional-fresh-cleaner');
    // 1 minute: inside the default 30-minute window AND inside the 5-minute
    // window a later test sets, so it is never this spec's reclaim target.
    await ageItem(fresh.id, 1);
    const completed = await cleanupItem('fictional-done-cleaner', { reviewedAt: new Date() });
    await ageItem(completed.id, 120);
    const stuckEmail = await prisma.agentInboxItem.create({
      data: {
        workspaceId,
        kind: AgentInboxKind.EMAIL,
        draftedBy: 'fictional-email-agent',
        summary: 'Fictional stuck email claim (different sweep)',
        state: AgentInboxState.APPROVED,
      },
    });
    await ageItem(stuckEmail.id, 120);

    await expect(service.reclaimStuckApprovedCleanupItems()).resolves.toBe(0);

    expect((await prisma.agentInboxItem.findUnique({ where: { id: fresh.id } }))?.state).toBe(
      AgentInboxState.APPROVED,
    );
    expect(
      (await prisma.agentInboxItem.findUnique({ where: { id: completed.id } }))?.state,
    ).toBe(AgentInboxState.APPROVED);
    expect(
      (await prisma.agentInboxItem.findUnique({ where: { id: stuckEmail.id } }))?.state,
    ).toBe(AgentInboxState.APPROVED);
  });

  it('the window is env-overridable via CLEANUP_STUCK_CLAIM_MINUTES', async () => {
    process.env[STUCK_APPROVED_CLEANUP_BATCH_MINUTES_ENV] = '5';
    const row = await cleanupItem('fictional-env-cleaner');
    await ageItem(row.id, 10); // older than 5, younger than the 30 default

    await expect(service.reclaimStuckApprovedCleanupItems()).resolves.toBe(1);
    const after = await prisma.agentInboxItem.findUnique({ where: { id: row.id } });
    expect(after?.state).toBe(AgentInboxState.PENDING);
  });
});
