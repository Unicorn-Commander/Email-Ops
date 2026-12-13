/**
 * EO-STATUS-GUARD-1 (S3) on REAL Postgres: the CLEANUP approve flips
 * (legacy batch + native bulk-triage) claim PENDING → APPROVED conditionally.
 *
 *   - native path: two concurrent approvals of the same PENDING native CLEANUP
 *     item both run the (idempotent) James moves, but exactly ONE APPROVED
 *     audit row is recorded — the loser of the flip returns the current view
 *     without auditing (a bare flip on main would double the audit).
 *
 *   - legacy path (barrier mock): the batch execution (approveCleanupBatch)
 *     completes, but a racing winner already flipped the item. The loser's
 *     flip must claim count 0 → return the current view WITHOUT clobbering the
 *     winner's review attribution (a bare flip on main would overwrite
 *     reviewedByUcUid).
 *
 * Deterministic: Postgres row locking serializes the claims; the mock holds
 * the winner flip committed before the loser's claim. Fictional data only.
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
import { EmailService } from './email.service';

describe('approveAgentInboxItem CLEANUP claim (EO-STATUS-GUARD-1 S3, real Postgres)', () => {
  let prisma: PrismaService;
  let user: User;
  const workspaceId = randomUUID();
  const ucUid = `sg1-cleanup-${randomUUID()}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    user = await prisma.user.create({
      data: {
        id: randomUUID(),
        keycloakId: ucUid,
        email: `sg1-cleanup-${randomUUID()}@example.com`,
        username: `sg1-cleanup-${randomUUID()}`,
      },
    });
    await prisma.workspace.create({
      data: { id: workspaceId, slug: `sg1-cleanup-${workspaceId}`, displayName: 'SG1 cleanup fixture' },
    });
    await prisma.membership.create({
      data: {
        userKey: ucUid,
        workspaceId,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
      },
    });
  });

  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: workspaceId } }); // cascades items
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  });

  it('native: two concurrent approvals → item APPROVED, exactly ONE APPROVED audit', async () => {
    const service = new EmailService(prisma, {} as never, {} as never, {} as never);
    const row = await prisma.agentInboxItem.create({
      data: {
        workspaceId,
        kind: AgentInboxKind.CLEANUP,
        draftedBy: 'fictional-native-cleaner',
        summary: 'Archive 2 threads in your inbox',
        // native: true → the native bulk-triage branch (no legacy batch).
        payload: { native: true, thread_ids: ['thr-1', 'thr-2'], action: 'ARCHIVE' },
      },
    });

    const results = await Promise.all([
      service.approveAgentInboxItem(workspaceId, ucUid, row.id),
      service.approveAgentInboxItem(workspaceId, ucUid, row.id),
    ]);

    for (const result of results) {
      expect(result).not.toBeNull();
      expect(result?.inbox.state).toBe('approved'); // wire form is lower-case
    }

    const after = await prisma.agentInboxItem.findUnique({ where: { id: row.id } });
    expect(after?.state).toBe(AgentInboxState.APPROVED);

    const audits = await prisma.agentActionEvent.findMany({
      where: { workspaceId, kind: AgentActionKind.APPROVED, agentKey: 'fictional-native-cleaner' },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toBe('native cleanup ARCHIVE: 0/2 thread(s) moved in James');
    expect(audits[0].actorUcUid).toBe(ucUid);
  });

  it('legacy: a racing winner flip survives the loser — no clobber, no audit', async () => {
    const winnerUcUid = `sg1-cleanup-winner-${randomUUID()}`;
    const row = await prisma.agentInboxItem.create({
      data: {
        workspaceId,
        kind: AgentInboxKind.CLEANUP,
        draftedBy: 'fictional-legacy-cleaner',
        summary: 'Cleanup on jmap (1 safe)',
        payload: { action: 'cleanup', provider: 'jmap', batch_id: 'batch-legacy-1' },
      },
    });

    // Barrier mock: the batch "executes", and while it does, a racing winner
    // commits its own PENDING → APPROVED flip with its own attribution. The
    // loser's claim must then match 0 rows and leave the winner's row intact.
    const connectedAccounts = {
      approveCleanupBatch: jest.fn(async () => {
        await prisma.agentInboxItem.update({
          where: { id: row.id },
          data: {
            state: AgentInboxState.APPROVED,
            reviewedByUcUid: winnerUcUid,
            reviewedAt: new Date(),
            reviewNote: 'winner',
          },
        });
        return { ok: true, status: 'completed' } as never;
      }),
    };
    const service = new EmailService(prisma, {} as never, connectedAccounts as never, {} as never);

    const result = await service.approveAgentInboxItem(workspaceId, ucUid, row.id);

    expect(result).not.toBeNull();
    expect(result?.inbox.state).toBe('approved');

    const after = await prisma.agentInboxItem.findUnique({ where: { id: row.id } });
    expect(after?.state).toBe(AgentInboxState.APPROVED);
    // The loser must NOT clobber the winner's review attribution.
    expect(after?.reviewedByUcUid).toBe(winnerUcUid);
    expect(after?.reviewNote).toBe('winner');

    // The legacy branch records no APPROVED audit; the loser must not add one.
    const audits = await prisma.agentActionEvent.findMany({
      where: { workspaceId, kind: AgentActionKind.APPROVED, agentKey: 'fictional-legacy-cleaner' },
    });
    expect(audits).toHaveLength(0);
  });
});
