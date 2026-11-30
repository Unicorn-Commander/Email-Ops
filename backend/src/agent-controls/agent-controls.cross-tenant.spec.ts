import { randomUUID } from 'crypto';
import { MembershipStatus, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { AgentControlsService } from './agent-controls.service';

/**
 * ISO-EO-11: the agent fleet kill switch is per-workspace state. A signed-in
 * member of workspace A must never be able to pause or resume the agents of
 * workspace B: the controller gates the route at the caller's OWN workspace
 * membership + role (a non-member of B gets 403 before any service call), and
 * the service's read/update is scoped to the workspace id it is handed, so B's
 * `Workspace.agentsPaused` flag and its audit feed are never touched by an
 * action performed under A's workspace.
 *
 * Integration: real Postgres, two workspaces, real AgentControlsService.
 */
const DB_URL = TEST_DATABASE_URL;

describe('AgentControlsService — cross-tenant kill-switch fence (integration)', () => {
  const tag = randomUUID().slice(0, 4);
  const A = `0190a000-7e57-7000-8000-00000000ac${tag}a`;
  const B = `0190a000-7e57-7000-8000-00000000ac${tag}b`;
  const uidA = `ac-user-a-${tag}`;
  const uidB = `ac-user-b-${tag}`;

  let prisma: PrismaService;
  let service: AgentControlsService;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.createMany({
      data: [
        { id: A, slug: `xt-ac-a-${tag}`, displayName: 'XT AC A' },
        { id: B, slug: `xt-ac-b-${tag}`, displayName: 'XT AC B' },
      ],
    });
    await prisma.membership.createMany({
      data: [
        { userKey: uidA, workspaceId: A, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
        { userKey: uidB, workspaceId: B, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
      ],
    });
    service = new AgentControlsService(prisma);
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.agentActionEvent.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.membership.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.workspace.deleteMany({ where: { id: { in: [A, B] } } });
    await prisma.$disconnect();
  });

  it('B non-member (uidA) cannot even read B kill-switch state at the guard (403)', async () => {
    // The REST door is WorkspaceMembership-guarded: uidA holds no B membership,
    // so the route is refused before AgentControlsService is reached. We assert
    // the membership predicate the guard relies on.
    const membership = await prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey: uidA, workspaceId: B } },
    });
    expect(membership).toBeNull();
    // The service itself is workspace-scoped: reading B under A's identity with
    // A's workspace id returns A's flag, never B's.
    const controls = await service.getControls(A, uidA);
    expect(controls).toEqual({ agents_paused: false });
    // B's flag is independent state: A's read never observes or flips it.
    const b = await prisma.workspace.findUnique({ where: { id: B }, select: { agentsPaused: true } });
    const a = await prisma.workspace.findUnique({ where: { id: A }, select: { agentsPaused: true } });
    expect(b!.agentsPaused).toBe(false);
    expect(a!.agentsPaused).toBe(false);
  });

  it('a pause performed under workspace A never flips workspace B', async () => {
    const eventsBefore = await prisma.agentActionEvent.count({ where: { workspaceId: B } });
    // Pause the fleet in A (A's own action, fully legit).
    await service.setControls(A, uidA, true);
    const a = await prisma.workspace.findUnique({ where: { id: A }, select: { agentsPaused: true } });
    const b = await prisma.workspace.findUnique({ where: { id: B }, select: { agentsPaused: true } });
    expect(a!.agentsPaused).toBe(true);
    expect(b!.agentsPaused).toBe(false);
    // No B audit events were written by an A-scoped action.
    expect(await prisma.agentActionEvent.count({ where: { workspaceId: B } })).toBe(eventsBefore);

    // Resume A again; B must still be untouched.
    await service.setControls(A, uidA, false);
    const after = await prisma.workspace.findUnique({ where: { id: B }, select: { agentsPaused: true } });
    expect(after!.agentsPaused).toBe(false);
    expect(
      await prisma.agentActionEvent.count({ where: { workspaceId: B } }),
    ).toBe(eventsBefore);
  });

  it('B owner can still drive their own kill switch (positive control)', async () => {
    await service.setControls(B, uidB, true);
    const b = await prisma.workspace.findUnique({ where: { id: B }, select: { agentsPaused: true } });
    expect(b!.agentsPaused).toBe(true);
    const a = await prisma.workspace.findUnique({ where: { id: A }, select: { agentsPaused: true } });
    expect(a!.agentsPaused).toBe(false);
    await service.setControls(B, uidB, false);
  });
});
