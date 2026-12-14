/**
 * EO-STATUS-GUARD-1C (P3-2) on REAL Postgres: the native-unsubscribe approve
 * claims PENDING → APPROVED (workspaceId in the WHERE) BEFORE the external
 * one-click POSTs run, the same shape #216 gave the CLEANUP approve (P2-1).
 *
 *   - two concurrent approvals of the same PENDING native-unsubscribe item:
 *     only the winner of the claim reaches the external lane, so the POST
 *     batch runs exactly ONCE and exactly ONE APPROVED audit row is recorded
 *     (a bare status update on main ran the POSTs for both callers and audited
 *     twice). The loser does no external work: it returns the current
 *     (APPROVED) view, or conflicts if it read the winner late — both are
 *     valid answers for the same logical event; what must NEVER happen is a
 *     second external POST or a second audit.
 *
 *   - a hard failure in the external lane releases the claim back to PENDING
 *     so the item stays actionable (the same net state as a refusal).
 *
 * Deterministic: Postgres row locking serializes the claims; the mock counts
 * the external lane entry. Fictional example.com data only.
 */
import { randomUUID } from 'crypto';
import { ConflictException } from '@nestjs/common';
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

describe('approveAgentInboxItem native-unsubscribe claim (EO-STATUS-GUARD-1C P3-2, real Postgres)', () => {
  let prisma: PrismaService;
  let user: User;
  const workspaceId = randomUUID();
  const ucUid = `sg1c-unsub-${randomUUID()}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    user = await prisma.user.create({
      data: {
        id: randomUUID(),
        keycloakId: ucUid,
        email: `sg1c-unsub-${randomUUID()}@example.com`,
        username: `sg1c-unsub-${randomUUID()}`,
      },
    });
    await prisma.workspace.create({
      data: { id: workspaceId, slug: `sg1c-unsub-${workspaceId}`, displayName: 'SG1C unsub fixture' },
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

  function unsubItemData(agentKey: string) {
    return {
      workspaceId,
      kind: AgentInboxKind.CLEANUP,
      draftedBy: agentKey,
      summary: 'Unsubscribe 1 thread in your inbox',
      payload: {
        native: true,
        action: 'UNSUBSCRIBE',
        thread_ids: ['thr-u1'],
        unsubscribe_targets: [
          {
            thread_id: 'thr-u1',
            message_id: 'msg-u1',
            mailbox: 'someone@example.com',
            sender: 'news@partner.example.com',
            subject: 'Fictional newsletter',
            one_click_url: 'https://unsubscribe.example.com/u/abc',
            rationale: 'advertised List-Unsubscribe',
          },
        ],
      },
    };
  }

  const batchResult = {
    completed: 1,
    failed: 0,
    total_attempted: 1,
    bytes_freed: 0,
    unsubscribe_results: [
      { thread_id: 'thr-u1', status: 'unsubscribed' as const, method: 'one_click' as const },
    ],
  };

  it('two concurrent approvals → the external POST lane runs ONCE, one APPROVED audit', async () => {
    const service = new EmailService(prisma, {} as never, {} as never, {} as never);
    const row = await prisma.agentInboxItem.create({ data: unsubItemData('fictional-unsub-agent') });

    const externalCalls: number[] = [];
    (service as unknown as { runNativeUnsubscribe: unknown }).runNativeUnsubscribe = jest.fn(
      async () => {
        externalCalls.push(Date.now());
        return batchResult;
      },
    );

    const settled = await Promise.allSettled([
      service.approveAgentInboxItem(workspaceId, ucUid, row.id),
      service.approveAgentInboxItem(workspaceId, ucUid, row.id),
    ]);

    // The external lane ran exactly once (RED on main: the unclaimed bare
    // update let BOTH callers reach the POSTs).
    expect(externalCalls).toHaveLength(1);

    // No caller reports a hard failure: a lost claim answers idempotently with
    // the current view, or conflicts — never with an unrelated error.
    for (const outcome of settled) {
      if (outcome.status === 'rejected') {
        expect(outcome.reason).toBeInstanceOf(ConflictException);
      } else {
        expect(outcome.value).not.toBeNull();
        expect(outcome.value?.inbox.state).toBe('approved');
      }
    }

    const after = await prisma.agentInboxItem.findUnique({ where: { id: row.id } });
    expect(after?.state).toBe(AgentInboxState.APPROVED);
    expect(after?.reviewedAt).not.toBeNull();
    expect(after?.reviewedByUcUid).toBe(ucUid);

    const audits = await prisma.agentActionEvent.findMany({
      where: { workspaceId, kind: AgentActionKind.APPROVED, agentKey: 'fictional-unsub-agent' },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toBe('native unsubscribe: 1/1 thread(s) succeeded; 0 failed');
    expect(audits[0].actorUcUid).toBe(ucUid);
  });

  it('a hard failure in the external lane releases the claim back to PENDING', async () => {
    const service = new EmailService(prisma, {} as never, {} as never, {} as never);
    const row = await prisma.agentInboxItem.create({
      data: unsubItemData('fictional-unsub-agent-2'),
    });

    (service as unknown as { runNativeUnsubscribe: unknown }).runNativeUnsubscribe = jest.fn(
      async () => {
        throw new Error('fictional provider exploded');
      },
    );

    await expect(service.approveAgentInboxItem(workspaceId, ucUid, row.id)).rejects.toThrow(
      'fictional provider exploded',
    );

    const after = await prisma.agentInboxItem.findUnique({ where: { id: row.id } });
    expect(after?.state).toBe(AgentInboxState.PENDING);
    expect(after?.reviewedAt).toBeNull();

    const audits = await prisma.agentActionEvent.findMany({
      where: { workspaceId, kind: AgentActionKind.APPROVED, agentKey: 'fictional-unsub-agent-2' },
    });
    expect(audits).toHaveLength(0);
  });
});
