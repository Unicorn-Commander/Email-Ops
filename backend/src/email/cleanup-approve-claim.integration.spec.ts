/**
 * EO-STATUS-GUARD-1 (S3) on REAL Postgres: the CLEANUP approve flips
 * (legacy batch + native bulk-triage) claim PENDING → APPROVED conditionally.
 *
 *   - native path: two concurrent approvals of the same PENDING native CLEANUP
 *     item — the claim is WON in the authorize tx before any James move runs,
 *     so exactly ONE APPROVED audit row is recorded and only the winner runs
 *     the moves (a bare flip on main would double the audit).
 *
 *   - native path (reviewer P2-1): a reject that lands while the James move is
 *     in flight loses to the claim: the item ends APPROVED with exactly ONE
 *     APPROVED audit (the executed cleanup IS audited), zero REJECTED audits,
 *     and the reject never stamps REJECTED over the approval. The move is
 *     gated so the overlap is deterministic.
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
import { ConflictException } from '@nestjs/common';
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

  it('native (P2-1): a reject landing while the James move runs loses to the claim', async () => {
    const service = new EmailService(prisma, {} as never, {} as never, {} as never);
    const row = await prisma.agentInboxItem.create({
      data: {
        workspaceId,
        kind: AgentInboxKind.CLEANUP,
        draftedBy: 'fictional-native-cleaner-2',
        summary: 'Trash 1 thread in your inbox',
        payload: { native: true, thread_ids: ['thr-x'], action: 'TRASH' },
      },
    });

    // Gate the James move: it signals on entry (the move only runs AFTER the
    // authorize tx, so the PENDING → APPROVED claim is already committed) and
    // parks until released — the reject below overlaps the in-flight move
    // deterministically, which timing alone cannot guarantee.
    let releaseMove!: () => void;
    let signalMoveEntered!: () => void;
    const moveEntered = new Promise<void>((resolve) => (signalMoveEntered = resolve));
    service.moveThreadToFolderAcrossMailboxes = async () => {
      signalMoveEntered();
      await new Promise<void>((resolve) => (releaseMove = resolve));
      return { moved: true, lane: 'external' };
    };

    const approvePromise = service.approveAgentInboxItem(workspaceId, ucUid, row.id);
    await moveEntered; // claim committed; approve parked inside the James move

    let rejectOutcome: unknown;
    try {
      rejectOutcome = await service.rejectAgentInboxItem(workspaceId, ucUid, row.id, 'late');
    } catch (error) {
      rejectOutcome = error;
    }

    releaseMove();
    const approved = await approvePromise;

    // The reject lost to the claim: it either reads the winner's APPROVED row
    // or 409s — but it must never stamp REJECTED over the approval.
    if (rejectOutcome instanceof Error) {
      expect(rejectOutcome).toBeInstanceOf(ConflictException);
    } else {
      expect(rejectOutcome).not.toBeNull();
      expect((rejectOutcome as { inbox: { state: string } }).inbox.state).toBe('approved');
    }

    // The executed cleanup IS audited, exactly once, by the winner.
    expect(approved).not.toBeNull();
    expect(approved?.inbox.state).toBe('approved');
    const after = await prisma.agentInboxItem.findUnique({ where: { id: row.id } });
    expect(after?.state).toBe(AgentInboxState.APPROVED);
    expect(after?.reviewedByUcUid).toBe(ucUid);

    const approvedAudits = await prisma.agentActionEvent.findMany({
      where: {
        workspaceId,
        kind: AgentActionKind.APPROVED,
        agentKey: 'fictional-native-cleaner-2',
      },
    });
    expect(approvedAudits).toHaveLength(1);
    expect(approvedAudits[0].detail).toBe('native cleanup TRASH: 1/1 thread(s) moved in James');
    const rejectedAudits = await prisma.agentActionEvent.findMany({
      where: {
        workspaceId,
        kind: AgentActionKind.REJECTED,
        agentKey: 'fictional-native-cleaner-2',
      },
    });
    expect(rejectedAudits).toHaveLength(0);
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
