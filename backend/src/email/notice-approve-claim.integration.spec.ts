/**
 * EO-STATUS-GUARD-1 (S2) on REAL Postgres: approveAgentInboxItem's
 * NON-CALENDAR NOTICE branch claims PENDING → APPROVED conditionally, the
 * same way the calendar branch (EO-TWICE-F7) and the mail branch claim.
 *
 *   - two concurrent approvals of the same PENDING non-calendar NOTICE: both
 *     resolve (approve is idempotent — the loser returns the current view),
 *     the item is APPROVED, and exactly ONE APPROVED audit row is recorded
 *     (a bare flip on main would flip twice and audit twice).
 *
 * Deterministic: Postgres row locking serializes the two claims — one
 * updateMany matches, the other sees count 0 and returns the current view.
 * Fictional example.com data only.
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

describe('approveAgentInboxItem non-calendar NOTICE claim (EO-STATUS-GUARD-1 S2, real Postgres)', () => {
  let prisma: PrismaService;
  let service: EmailService;
  let user: User;
  const workspaceId = randomUUID();
  const ucUid = `sg1-notice-${randomUUID()}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    user = await prisma.user.create({
      data: {
        id: randomUUID(),
        keycloakId: ucUid,
        email: `sg1-notice-${randomUUID()}@example.com`,
        username: `sg1-notice-${randomUUID()}`,
      },
    });
    await prisma.workspace.create({
      data: { id: workspaceId, slug: `sg1-notice-${workspaceId}`, displayName: 'SG1 notice fixture' },
    });
    await prisma.membership.create({
      data: {
        userKey: ucUid,
        workspaceId,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
      },
    });
    service = new EmailService(prisma, {} as never, {} as never, {} as never);
  });

  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: workspaceId } }); // cascades items
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  });

  it('two concurrent approvals: both resolve, item APPROVED, exactly ONE APPROVED audit', async () => {
    const row = await prisma.agentInboxItem.create({
      data: {
        workspaceId,
        kind: AgentInboxKind.NOTICE,
        draftedBy: 'fictional-notice-agent',
        summary: 'Fictional notice',
        // No calendar payload: this takes the NON-calendar NOTICE branch.
        payload: {},
      },
    });

    const options = {
      note: null,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.OWNER,
    };
    const results = await Promise.all([
      service.approveAgentInboxItem(workspaceId, ucUid, row.id, options),
      service.approveAgentInboxItem(workspaceId, ucUid, row.id, options),
    ]);

    // Both resolve: the loser of the claim is an idempotent no-op (current view),
    // never an error — approving an already-approved draft keeps working.
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result).not.toBeNull();
      expect(result?.inbox.state).toBe('approved'); // wire form is lower-case
    }

    const after = await prisma.agentInboxItem.findUnique({ where: { id: row.id } });
    expect(after?.state).toBe(AgentInboxState.APPROVED);
    expect(after?.reviewedByUcUid).toBe(ucUid);

    // Exactly ONE APPROVED audit row (the loser returned before its audit).
    const audits = await prisma.agentActionEvent.findMany({
      where: { workspaceId, kind: AgentActionKind.APPROVED },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toBe('Fictional notice');
    expect(audits[0].actorUcUid).toBe(ucUid);
  });
});
