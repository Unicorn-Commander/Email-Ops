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
 * EO-VIEWER-WRITE-FIX-1 (F-0): the buffered assistant fallback — the no-
 * workspace POST /assistant/chat the cockpit uses when no active workspace is
 * resolved (frontend/components/mail/AgentChat.tsx:205-215; it sends no
 * X-Workspace-Id) — used to resolve to the BOOTSTRAP default workspace: a
 * customer whose membership is in their OWN workspace, and not the bootstrap
 * one, got 403 "Not a member of the requested workspace." The guard now
 * falls back to the caller's own default ACTIVE membership (the isDefault one
 * else the first — the same choice the cockpit makes,
 * ActiveWorkspaceProvider.tsx) when no path param, header or claim is present.
 *
 *   - MEMBER of own workspace, NOT of the bootstrap, no header -> 200, engine runs
 *   - zero membership, no header -> 403 (no_workspace_access), engine never called
 *   - VIEWER of own workspace, no header -> 403 (the MEMBER floor), engine never called
 *   - explicit X-Workspace-Id / a bootstrap member keep the old behavior
 *
 * Real HTTP + real guards against the verify DB; the engine is faked with a
 * call counter. Fictional data only.
 */
const DB_URL = TEST_DATABASE_URL;

describe('EO-VIEWER-WRITE-FIX-1 F-0: unaddressed assistant chat resolves the caller own workspace (integration)', () => {
  let prisma: PrismaService;
  let app: INestApplication;
  let origin: string;
  let auth: AuthService;
  const bootstrapWs = randomUUID();
  const ownWs = randomUUID();
  // A SECOND workspace the member belongs to, which is NOT their default: the
  // only way to prove the X-Workspace-Id header actually WINS over the default
  // (sending the default as the header would be indistinguishable).
  const secondWs = randomUUID();
  const tag = randomUUID().slice(0, 8);
  let member: any;
  let viewer: any;
  let stranger: any;
  let bootstrapMember: any;
  const prev = {
    db: process.env.DATABASE_URL,
    admin: process.env.ADMIN_DATABASE_URL,
    dws: process.env.DEFAULT_WORKSPACE_ID,
  };
  const engine = { chat: jest.fn(async () => 'engine reply') };

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    process.env.DEFAULT_WORKSPACE_ID = bootstrapWs;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.createMany({
      data: [
        {
          id: bootstrapWs,
          slug: `bootstrap-f0-${tag}`,
          displayName: 'Bootstrap F-0 test workspace',
        },
        { id: ownWs, slug: `own-f0-${tag}`, displayName: 'Own F-0 test workspace' },
        { id: secondWs, slug: `second-f0-${tag}`, displayName: 'Second F-0 test workspace' },
      ],
    });
    const mkUser = (who: string) =>
      prisma.user.create({
        data: {
          id: randomUUID(),
          email: `${who}-${tag}@f0.example.test`,
          username: `${who}-${tag}`,
          keycloakId: randomUUID(),
        },
      });
    member = await mkUser('member');
    viewer = await mkUser('viewer');
    stranger = await mkUser('stranger');
    bootstrapMember = await mkUser('bootstrap');
    await prisma.membership.createMany({
      data: [
        {
          userKey: member.keycloakId,
          workspaceId: ownWs,
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
          isDefault: true,
        },
        {
          userKey: member.keycloakId,
          workspaceId: secondWs,
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
        },
        {
          userKey: viewer.keycloakId,
          workspaceId: ownWs,
          role: WorkspaceRole.VIEWER,
          status: MembershipStatus.ACTIVE,
        },
        {
          userKey: bootstrapMember.keycloakId,
          workspaceId: bootstrapWs,
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
          isDefault: true,
        },
      ],
    });
    const config = new ConfigService({
      JWT_SECRET: 'f0-tests-only',
      EMAIL_OPS_TENANCY_ENABLED: 'true',
      DEFAULT_WORKSPACE_ID: bootstrapWs,
    });
    auth = new AuthService(new JwtService({ secret: 'f0-tests-only' }), prisma);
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
      await prisma.membership.deleteMany({
        where: { workspaceId: { in: [bootstrapWs, ownWs, secondWs] } },
      });
      await prisma.workspace.deleteMany({ where: { id: { in: [bootstrapWs, ownWs, secondWs] } } });
      await prisma.user.deleteMany({
        where: { id: { in: [member?.id, viewer?.id, stranger?.id, bootstrapMember?.id] } },
      });
      await prisma.$disconnect();
    }
    for (const [name, value] of Object.entries({
      DATABASE_URL: prev.db,
      ADMIN_DATABASE_URL: prev.admin,
      DEFAULT_WORKSPACE_ID: prev.dws,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(() => {
    engine.chat.mockClear();
  });

  /** The cockpit's buffered fallback: no path param, no X-Workspace-Id. */
  async function chat(user: any, body: unknown, workspaceHeader?: string) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    if (workspaceHeader) headers['X-Workspace-Id'] = workspaceHeader;
    return fetch(origin + '/assistant/chat', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  it('MEMBER of own workspace, NOT of the bootstrap, no header = 200, engine runs', async () => {
    const res = await chat(member, { message: 'summarize my unread' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, response: 'engine reply' });
    expect(engine.chat).toHaveBeenCalledTimes(1);
  });

  it('zero membership, no header = 403 no_workspace_access, engine never called', async () => {
    const res = await chat(stranger, { message: 'summarize my unread' });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('no_workspace_access');
    expect(engine.chat).not.toHaveBeenCalled();
  });

  it('VIEWER of own workspace, no header = 403 with the fixed role-floor message, engine never called', async () => {
    const res = await chat(viewer, { message: 'summarize my unread' });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    expect(engine.chat).not.toHaveBeenCalled();
  });

  it('explicit X-Workspace-Id still wins: a header naming the member second workspace beats their default', async () => {
    // secondWs is a membership the member holds but is NOT their default — if
    // the header were ignored, resolution would land in ownWs and this case
    // would pass for the wrong reason. The engine runs in the header workspace.
    const res = await chat(member, { message: 'summarize my unread' }, secondWs);
    expect(res.status).toBe(200);
    expect(engine.chat).toHaveBeenCalledTimes(1);
  });

  it('explicit X-Workspace-Id naming a workspace the member is not in = 403, engine never called', async () => {
    // The header is explicit addressing, not a membership grant: naming a
    // workspace outside the member's memberships is refused (tenancy on).
    const res = await chat(member, { message: 'summarize my unread' }, bootstrapWs);
    expect(res.status).toBe(403);
    expect(engine.chat).not.toHaveBeenCalled();
  });

  it('a bootstrap member with no header = 200 (the dogfood path is unchanged)', async () => {
    const res = await chat(bootstrapMember, { message: 'summarize my unread' });
    expect(res.status).toBe(200);
    expect(engine.chat).toHaveBeenCalledTimes(1);
  });
});
