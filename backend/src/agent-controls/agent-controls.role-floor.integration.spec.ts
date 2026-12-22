import { randomUUID } from 'crypto';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { MembershipStatus, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PatService } from '../auth/pat.service';
import { MembershipService } from '../common/workspace/membership.service';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { AgentControlsController } from './agent-controls.controller';
import { AgentControlsService } from './agent-controls.service';
import { TEST_DATABASE_URL } from '../../test/test-db';

/**
 * EO-ROLE-FLOOR-TESTS-1 (T1): the agent-controls kill-switch floor, pinned.
 *
 * PUT workspaces/:id/agent-controls checks MANAGER+ INLINE in the handler
 * (agent-controls.controller.ts:60) — not via @RequireWorkspaceRole — and no
 * spec exercised it with a VIEWER or a MEMBER. This is the real HTTP door
 * (Nest app + real JwtAuthGuard + real WorkspaceMembershipGuard + the REAL
 * AgentControlsService against the verify DB): a VIEWER and a MEMBER get 403
 * with the fixed handler message and the fleet state provably unchanged
 * (Workspace.agentsPaused stays false, zero PAUSED/RESUMED audit rows); a
 * MANAGER gets 200 and the flip actually lands.
 *
 * Fictional data only (example tests).
 */
const DB_URL = TEST_DATABASE_URL;
const FLOOR_MESSAGE = 'Pausing/resuming the agent fleet requires MANAGER or above.';

describe('EO-ROLE-FLOOR-TESTS-1 T1: PUT agent-controls is MANAGER-only (integration)', () => {
  let prisma: PrismaService;
  let app: INestApplication;
  let origin: string;
  let auth: AuthService;
  const ws = randomUUID();
  const tag = randomUUID().slice(0, 8);
  let viewer: any;
  let member: any;
  let manager: any;
  const prev = {
    db: process.env.DATABASE_URL,
    admin: process.env.ADMIN_DATABASE_URL,
    ent: process.env.UC_ENTITLEMENT_MODE,
  };

  const fleetState = async () => {
    const row = await prisma.workspace.findUnique({
      where: { id: ws },
      select: { agentsPaused: true },
    });
    const events = await prisma.agentActionEvent.count({ where: { workspaceId: ws } });
    return { agentsPaused: row?.agentsPaused ?? null, events };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    process.env.UC_ENTITLEMENT_MODE = 'open';
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: ws, slug: `ac-role-floor-${tag}`, displayName: 'AC role-floor test workspace' },
    });
    const mkUser = (name: string) =>
      prisma.user.create({
        data: {
          id: randomUUID(),
          email: `${name}-${tag}@ac-role-floor.test`,
          username: `${name}-${tag}`,
          keycloakId: randomUUID(),
        },
      });
    viewer = await mkUser('viewer');
    member = await mkUser('member');
    manager = await mkUser('manager');
    await prisma.membership.createMany({
      data: [
        { userKey: viewer.keycloakId, workspaceId: ws, role: WorkspaceRole.VIEWER, status: MembershipStatus.ACTIVE },
        { userKey: member.keycloakId, workspaceId: ws, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE },
        { userKey: manager.keycloakId, workspaceId: ws, role: WorkspaceRole.MANAGER, status: MembershipStatus.ACTIVE },
      ],
    });
    const config = new ConfigService({ JWT_SECRET: 'ac-role-floor-tests-only', EMAIL_OPS_TENANCY_ENABLED: 'true' });
    auth = new AuthService(new JwtService({ secret: 'ac-role-floor-tests-only' }), prisma);
    const mod = await Test.createTestingModule({
      controllers: [AgentControlsController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        WorkspaceMembershipGuard,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: MembershipService, useValue: new MembershipService(prisma, config) },
        { provide: PatService, useValue: new PatService(prisma) },
        { provide: PrismaService, useValue: prisma },
        { provide: AgentControlsService, useValue: new AgentControlsService(prisma) },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    if (prisma) {
      await prisma.agentActionEvent.deleteMany({ where: { workspaceId: ws } });
      await prisma.membership.deleteMany({ where: { workspaceId: ws } });
      await prisma.workspace.deleteMany({ where: { id: ws } });
      await prisma.user.deleteMany({ where: { id: { in: [viewer?.id, member?.id, manager?.id] } } });
      await prisma.$disconnect();
    }
    for (const [name, value] of Object.entries({
      DATABASE_URL: prev.db,
      ADMIN_DATABASE_URL: prev.admin,
      UC_ENTITLEMENT_MODE: prev.ent,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  async function setControls(user: any, agentsPaused: boolean) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    return fetch(origin + `/workspaces/${ws}/agent-controls`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agents_paused: agentsPaused }),
    });
  }

  it('VIEWER PUT agent-controls = 403 (fixed message), fleet state unchanged', async () => {
    const res = await setControls(viewer, true);
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(FLOOR_MESSAGE);
    expect(await fleetState()).toEqual({ agentsPaused: false, events: 0 });
  });

  it('MEMBER PUT agent-controls = 403 (fixed message), fleet state unchanged', async () => {
    const res = await setControls(member, true);
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(FLOOR_MESSAGE);
    expect(await fleetState()).toEqual({ agentsPaused: false, events: 0 });
  });

  it('MANAGER PUT agent-controls = 200 and the pause lands (one PAUSED audit)', async () => {
    const res = await setControls(manager, true);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ agents_paused: true });
    expect(await fleetState()).toEqual({ agentsPaused: true, events: 1 });
  });
});
