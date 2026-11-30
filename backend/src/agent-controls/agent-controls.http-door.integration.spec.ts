import { randomUUID } from 'crypto';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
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
 * EO-ISO-FU-1b: the agent-controls HTTP door refuses a non-member with 403
 * before any service call. The cross-tenant spec exercises the guard directly;
 * this one goes through the real Nest app + real JwtAuthGuard +
 * WorkspaceMembershipGuard over HTTP, the exact entry point the controller uses.
 *
 * A member of workspace A (OWNER) hitting `workspaces/:B/agent-controls` under
 * their own identity must get 403 from the guard before the handler or service
 * runs. B's kill switch is never read, flipped, or audited.
 *
 * Integration: real Postgres, two workspaces, real Nest app, real guards.
 */
const DB_URL = TEST_DATABASE_URL;

describe('agent-controls HTTP door — non-member gets 403 (integration)', () => {
  const tag = randomUUID().slice(0, 4);
  const A = `0190a000-7e57-7000-8000-00000000ac${tag}a`;
  const B = `0190a000-7e57-7000-8000-00000000ac${tag}b`;
  const uidA = `ac-http-user-a-${tag}`;

  let prisma: PrismaService;
  let app: INestApplication;
  let origin: string;
  let auth: AuthService;
  let userA: User;
  const prev = {
    db: process.env.DATABASE_URL,
    admin: process.env.ADMIN_DATABASE_URL,
    ent: process.env.UC_ENTITLEMENT_MODE,
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    process.env.UC_ENTITLEMENT_MODE = 'open';
    prisma = new PrismaService();
    await prisma.$connect();
    const config = new ConfigService({
      JWT_SECRET: 'agent-controls-http-door-test',
      EMAIL_OPS_TENANCY_ENABLED: 'true',
    });
    auth = new AuthService(new JwtService({ secret: 'agent-controls-http-door-test' }), prisma);
    await prisma.workspace.createMany({
      data: [
        { id: A, slug: `ac-http-a-${tag}`, displayName: 'AC HTTP A' },
        { id: B, slug: `ac-http-b-${tag}`, displayName: 'AC HTTP B' },
      ],
    });
    await prisma.user.createMany({
      data: [{ id: `local-${uidA}`, keycloakId: uidA, email: `${uidA}@ac-http.test`, username: uidA }],
    });
    await prisma.membership.createMany({
      data: [
        { userKey: uidA, workspaceId: A, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
      ],
    });
    const service = new AgentControlsService(prisma);
    const membership = new MembershipService(prisma, config);
    const guard = new WorkspaceMembershipGuard(membership);
    const mod = await Test.createTestingModule({
      controllers: [AgentControlsController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        WorkspaceMembershipGuard,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: MembershipService, useValue: membership },
        { provide: PatService, useValue: new PatService(prisma) },
        { provide: PrismaService, useValue: prisma },
        { provide: AgentControlsService, useValue: service },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
    userA = (await prisma.user.findUnique({ where: { id: `local-${uidA}` } }))!;
  });

  afterAll(async () => {
    await app?.close();
    if (prisma) {
      await prisma.agentActionEvent.deleteMany({ where: { workspaceId: { in: [A, B] } } });
      await prisma.membership.deleteMany({ where: { workspaceId: { in: [A, B] } } });
      await prisma.workspace.deleteMany({ where: { id: { in: [A, B] } } });
      await prisma.user.deleteMany({ where: { keycloakId: { in: [uidA] } } });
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

  it('a non-member hitting B agent-controls over HTTP gets 403; B is untouched', async () => {
    const token = (await auth.generateTokenForUser(userA)).access_token;
    // A's OWNER identity hitting B's agent-controls GET: the guard 403s before
    // the handler or service run.
    const resp = await fetch(`${origin}/workspaces/${B}/agent-controls`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(resp.status).toBe(403);
    // B's kill switch was never read, flipped, or audited.
    expect(
      await prisma.workspace.findUnique({ where: { id: B }, select: { agentsPaused: true } }),
    ).toMatchObject({ agentsPaused: false });
    expect(await prisma.agentActionEvent.count({ where: { workspaceId: B } })).toBe(0);
    // The same door opens for A's own member: GET A's agent-controls returns 200.
    const respA = await fetch(`${origin}/workspaces/${A}/agent-controls`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(respA.status).toBe(200);
    const body = await respA.json();
    expect(body).toEqual({ agents_paused: false });
  });

  it('a non-member hitting B agent-activity over HTTP gets 403', async () => {
    const token = (await auth.generateTokenForUser(userA)).access_token;
    const resp = await fetch(`${origin}/workspaces/${B}/agent-activity`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(resp.status).toBe(403);
    expect(await prisma.agentActionEvent.count({ where: { workspaceId: B } })).toBe(0);
  });
});
