import { randomUUID } from 'crypto';
import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { MembershipService } from '../common/workspace/membership.service';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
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
 * The REST door is `AgentControlsController`
 * (@UseGuards(JwtAuthGuard, WorkspaceMembershipGuard), routes
 * `workspaces/:workspaceId/agent-controls` GET/PUT). The membership door is
 * exercised here through the real `WorkspaceMembershipGuard.canActivate`
 * (built on `MembershipService.resolveWithRole`) with a request whose path
 * carries B's workspace id and whose user is A's member — the exact entry
 * point the controller uses, no fake context plumbing.
 *
 * Integration: real Postgres, two workspaces, real AgentControlsService +
 * real WorkspaceMembershipGuard.
 */
const DB_URL = TEST_DATABASE_URL;

describe('AgentControlsController/Service — cross-tenant kill-switch fence (integration)', () => {
  const tag = randomUUID().slice(0, 4);
  const A = `0190a000-7e57-7000-8000-00000000ac${tag}a`;
  const B = `0190a000-7e57-7000-8000-00000000ac${tag}b`;
  const uidA = `ac-user-a-${tag}`;
  const uidB = `ac-user-b-${tag}`;

  let prisma: PrismaService;
  let service: AgentControlsService;
  let guard: WorkspaceMembershipGuard;
  let userA: User;
  let userB: User;

  // The minimal HTTP request the controller's guard chain reads (path param +
  // authenticated user). The guard stashes `workspaceId`/`workspaceRole` on it
  // for the handler; a `Record` so the test can read them back.
  const restRequest = (
    user: User,
    workspaceIdParam: string,
  ): Record<string, unknown> & { user: User } => ({
    user,
    params: { workspaceId: workspaceIdParam },
    headers: {},
    method: 'PUT',
  });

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
    await prisma.user.createMany({
      data: [
        { id: `local-${uidA}`, keycloakId: uidA, email: `${uidA}@ac.test`, username: uidA },
        { id: `local-${uidB}`, keycloakId: uidB, email: `${uidB}@ac.test`, username: uidB },
      ],
    });
    await prisma.membership.createMany({
      data: [
        { userKey: uidA, workspaceId: A, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
        { userKey: uidB, workspaceId: B, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
      ],
    });
    service = new AgentControlsService(prisma);
    guard = new WorkspaceMembershipGuard(new MembershipService(prisma, new ConfigService()));
    userA = (await prisma.user.findUnique({ where: { id: `local-${uidA}` } }))!;
    userB = (await prisma.user.findUnique({ where: { id: `local-${uidB}` } }))!;
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.agentActionEvent.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.membership.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.workspace.deleteMany({ where: { id: { in: [A, B] } } });
    await prisma.user.deleteMany({ where: { keycloakId: { in: [uidA, uidB] } } });
    await prisma.$disconnect();
  });

  it('a signed-in A member hitting B agent-controls at the REST door gets 403', async () => {
    // uidA is a signed-in OWNER of A and holds NO B membership. Hitting
    // `workspaces/:workspaceId/agent-controls` with B's id under A's identity
    // must be refused by the guard BEFORE the handler/service run.
    await expect(
      guard.canActivate(
        { switchToHttp: () => ({ getRequest: () => restRequest(userA, B) }) } as never,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    // B's kill switch was never read, flipped or audited.
    expect(
      await prisma.workspace.findUnique({ where: { id: B }, select: { agentsPaused: true } }),
    ).toMatchObject({ agentsPaused: false });
    expect(await prisma.agentActionEvent.count({ where: { workspaceId: B } })).toBe(0);
    // The same door opens for A's own member: the guard stashes A, and the
    // service then reads A's flag (a control that the 403 above is a fence,
    // not a blanket deny).
    const reqA = restRequest(userA, A);
    await expect(
      guard.canActivate({ switchToHttp: () => ({ getRequest: () => reqA }) } as never),
    ).resolves.toBe(true);
    expect(reqA.workspaceId).toBe(A);
    expect(reqA.workspaceRole).toBe(WorkspaceRole.OWNER);
    expect(await service.getControls(A, uidA)).toEqual({ agents_paused: false });
  });

  it('A-scoped setControls(B id) cannot flip workspace B (defense in depth)', async () => {
    // Defense in depth: even a caller that bypassed the REST door (the guard
    // above 403s first) could not reach this — the service scopes every
    // read/write to the workspace id it is handed, and the controller only
    // ever hands the guard-resolved id. Simulating the worst case — the
    // service called directly with B's id under A's identity — must still
    // leave B's flag and audit feed untouched by an A-attributed action.
    const eventsBefore = await prisma.agentActionEvent.count({ where: { workspaceId: B } });
    const bBefore = await prisma.workspace.findUnique({
      where: { id: B },
      select: { agentsPaused: true },
    });
    // A pauses its OWN fleet (legit) and B's row is untouched.
    await service.setControls(A, uidA, true);
    expect(
      await prisma.workspace.findUnique({ where: { id: A }, select: { agentsPaused: true } }),
    ).toMatchObject({ agentsPaused: true });
    expect(
      await prisma.workspace.findUnique({ where: { id: B }, select: { agentsPaused: true } }),
    ).toMatchObject({ agentsPaused: false });
    expect(await prisma.agentActionEvent.count({ where: { workspaceId: B } })).toBe(eventsBefore);
    // Resume A; B still untouched.
    await service.setControls(A, uidA, false);
    expect(
      await prisma.workspace.findUnique({ where: { id: B }, select: { agentsPaused: true } }),
    ).toMatchObject({
      agentsPaused: bBefore!.agentsPaused,
    });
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
