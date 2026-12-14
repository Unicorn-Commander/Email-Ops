/**
 * EO-STATUS-GUARD-1 (S6) on REAL Postgres: AgentControlsService.setControls
 * claims the transition from the observed prior value.
 *
 *   - two concurrent setControls(paused=true) on an unpaused workspace: the
 *     row flips once and EXACTLY ONE PAUSED audit event is recorded (the
 *     unguarded read-then-write audited twice); the loser returns the actual
 *     current value, not a stale one.
 *   - a no-op set (requested value already current) never writes nor audits.
 *
 * Deterministic: the claim is a real Postgres row lock. Fictional data only.
 */
import { randomUUID } from 'crypto';
import { AgentActionKind, MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { AgentControlsService } from './agent-controls.service';

describe('setControls conditional claim (EO-STATUS-GUARD-1 S6, real Postgres)', () => {
  let prisma: PrismaService;
  let service: AgentControlsService;
  let user: User;
  const workspaceId = randomUUID();
  const ucUid = `sg1-controls-${randomUUID()}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    user = await prisma.user.create({
      data: {
        id: randomUUID(),
        keycloakId: ucUid,
        email: `sg1-controls-${randomUUID()}@example.com`,
        username: `sg1-controls-${randomUUID()}`,
      },
    });
    await prisma.workspace.create({
      data: {
        id: workspaceId,
        slug: `sg1-controls-${workspaceId}`,
        displayName: 'SG1 controls fixture',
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
    service = new AgentControlsService(prisma);
  });

  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: workspaceId } }); // cascades events
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  });

  it('two concurrent pauses: exactly ONE PAUSED event, truthful value', async () => {
    const results = await Promise.all([
      service.setControls(workspaceId, ucUid, true),
      service.setControls(workspaceId, ucUid, true),
    ]);

    // Both callers see the switch ended up paused.
    for (const view of results) {
      expect(view).toEqual({ agents_paused: true });
    }

    const ws = await prisma.workspace.findUnique({ where: { id: workspaceId } });
    expect(ws?.agentsPaused).toBe(true);

    const pausedEvents = await prisma.agentActionEvent.findMany({
      where: { workspaceId, kind: AgentActionKind.PAUSED },
    });
    expect(pausedEvents).toHaveLength(1);
    expect(pausedEvents[0].actorUcUid).toBe(ucUid);
    expect(pausedEvents[0].detail).toBe('All agents paused');
  });

  it('a no-op set (already current) writes nothing and audits nothing', async () => {
    // Workspace is currently paused (from the previous test).
    const before = await prisma.agentActionEvent.count({ where: { workspaceId } });

    const view = await service.setControls(workspaceId, ucUid, true);

    expect(view).toEqual({ agents_paused: true });
    const after = await prisma.agentActionEvent.count({ where: { workspaceId } });
    expect(after).toBe(before); // no new event

    // Clean up: resume so the workspace is left in a known state.
    await service.setControls(workspaceId, ucUid, false);
  });
});
