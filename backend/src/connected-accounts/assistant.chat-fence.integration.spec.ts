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
import { WORKSPACE_ROLE_FLOOR_MESSAGE } from '../common/workspace/workspace-role-floor.decorator';
import { AssistantController } from './assistant.controller';
import { ConnectedAccountsEnginePort } from './connected-accounts.port';
import { TEST_DATABASE_URL } from '../../test/test-db';

/**
 * EO-CHAT-FIX-1: POST /assistant/chat spends inference compute on every turn,
 * so a signed-in identity alone must NOT reach the engine.
 *
 * Real HTTP + real JwtAuthGuard + real WorkspaceMembershipGuard against the
 * verify DB (users + memberships). The engine port is faked with a call
 * counter, so a turn that slipped past the fence is loud.
 *   - zero membership (with or without an X-Workspace-Id) -> 403, no engine call
 *   - VIEWER -> 403 (the fixed role-floor message), no engine call
 *   - MEMBER -> 200 with the engine reply; the 32 KB context cap is still a 400
 *
 * Fictional data only (example.test).
 */
const DB_URL = TEST_DATABASE_URL;

describe('EO-CHAT-FIX-1 POST /assistant/chat is fenced to workspace MEMBERs (integration)', () => {
  let prisma: PrismaService;
  let app: INestApplication;
  let origin: string;
  let auth: AuthService;
  const ws = randomUUID();
  const tag = randomUUID().slice(0, 8);
  let stranger: any;
  let viewer: any;
  let member: any;
  const prev = { db: process.env.DATABASE_URL, admin: process.env.ADMIN_DATABASE_URL };
  const engine = { chat: jest.fn(async () => 'engine reply') };

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: ws, slug: `chat-fence-${tag}`, displayName: 'Chat fence test workspace' },
    });
    const mkUser = (who: string) =>
      prisma.user.create({
        data: {
          id: randomUUID(),
          email: `${who}-${tag}@chat-fence.example.test`,
          username: `${who}-${tag}`,
          keycloakId: randomUUID(),
        },
      });
    stranger = await mkUser('stranger');
    viewer = await mkUser('viewer');
    member = await mkUser('member');
    await prisma.membership.createMany({
      data: [
        { userKey: viewer.keycloakId, workspaceId: ws, role: WorkspaceRole.VIEWER, status: MembershipStatus.ACTIVE },
        { userKey: member.keycloakId, workspaceId: ws, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE },
      ],
    });
    const config = new ConfigService({ JWT_SECRET: 'chat-fence-tests-only', EMAIL_OPS_TENANCY_ENABLED: 'true' });
    auth = new AuthService(new JwtService({ secret: 'chat-fence-tests-only' }), prisma);
    const mod = await Test.createTestingModule({
      controllers: [AssistantController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: MembershipService, useValue: new MembershipService(prisma, config) },
        { provide: PatService, useValue: new PatService(prisma) },
        { provide: ConnectedAccountsEnginePort, useValue: engine },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    if (prisma) {
      await prisma.membership.deleteMany({ where: { workspaceId: ws } });
      await prisma.workspace.deleteMany({ where: { id: ws } });
      await prisma.user.deleteMany({ where: { id: { in: [stranger?.id, viewer?.id, member?.id] } } });
      await prisma.$disconnect();
    }
    for (const [name, value] of Object.entries({ DATABASE_URL: prev.db, ADMIN_DATABASE_URL: prev.admin })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(() => {
    engine.chat.mockClear();
  });

  async function chat(user: any, body: unknown, workspaceHeader: string | null = ws) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    if (workspaceHeader) headers['X-Workspace-Id'] = workspaceHeader;
    return fetch(origin + '/assistant/chat', { method: 'POST', headers, body: JSON.stringify(body) });
  }

  it('zero membership, addressing the workspace = 403, engine never called', async () => {
    const res = await chat(stranger, { message: 'summarize my unread' });
    expect(res.status).toBe(403);
    expect(engine.chat).not.toHaveBeenCalled();
  });

  it('zero membership, no workspace addressed = 403, engine never called', async () => {
    const res = await chat(stranger, { message: 'summarize my unread' }, null);
    expect(res.status).toBe(403);
    expect(engine.chat).not.toHaveBeenCalled();
  });

  it('VIEWER = 403 with the fixed role-floor message, engine never called', async () => {
    const res = await chat(viewer, { message: 'summarize my unread' });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    expect(engine.chat).not.toHaveBeenCalled();
  });

  it('MEMBER = 200 with the engine reply', async () => {
    const res = await chat(member, { message: 'summarize my unread', context: { folder: 'inbox' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, response: 'engine reply' });
    expect(engine.chat).toHaveBeenCalledTimes(1);
    expect(engine.chat).toHaveBeenCalledWith('summarize my unread', { folder: 'inbox' });
  });

  it('MEMBER with a context over 32 KB = 400, engine never called', async () => {
    const res = await chat(member, { message: 'hi', context: { blob: 'x'.repeat(33 * 1024) } });
    expect(res.status).toBe(400);
    expect(engine.chat).not.toHaveBeenCalled();
  });
});
