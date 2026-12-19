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
import { ConnectedAccountsController } from './connected-accounts.controller';
import { ConnectedAccountsService } from './connected-accounts.service';
import { TEST_DATABASE_URL } from '../../test/test-db';

/**
 * EO-VIEWER-WRITE-FIX-1 (F-1): POST :provider/cleanup/execute stages a WRITE
 * to the customer's mailbox and POST :provider/organize moves messages — but
 * the only checks were resolveAndAuthorize (membership only) + the cleaner
 * SKU, so a workspace VIEWER could stage cleanup and organize. Both now sit
 * under WorkspaceMembershipGuard with a @RequireWorkspaceRole(MEMBER) floor:
 * a VIEWER (or a caller with no membership) gets a 403 before the service is
 * ever called; the handler runs in the same workspace the floor was checked
 * in (req.workspaceId, stashed by the guard).
 *
 * Real HTTP + real guards against the verify DB; the cleaner service is
 * faked with call counters. UC_ENTITLEMENT_MODE=open so the SKU gate passes
 * and the test isolates the role floor. Fictional data only.
 */
const DB_URL = TEST_DATABASE_URL;

describe('EO-VIEWER-WRITE-FIX-1 F-1: cleanup/execute + organize are floored to MEMBER (integration)', () => {
  let prisma: PrismaService;
  let app: INestApplication;
  let origin: string;
  let auth: AuthService;
  const ws = randomUUID();
  const tag = randomUUID().slice(0, 8);
  let member: any;
  let viewer: any;
  let stranger: any;
  const prev = {
    db: process.env.DATABASE_URL,
    admin: process.env.ADMIN_DATABASE_URL,
    sku: process.env.UC_ENTITLEMENT_MODE,
  };
  const service = {
    executeCleanup: jest.fn(async () => ({ status: 'staged', batchId: 'batch-f1' })),
    organize: jest.fn(async () => ({ ok: true, moved: 0 })),
    unsubscribe: jest.fn(async () => ({ status: 'pending', staged: true })),
    planCleanup: jest.fn(async () => ({ protected: [], safe: [] })),
    getInboxStats: jest.fn(async () => ({ available: true, provider: 'gmail' })),
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    process.env.UC_ENTITLEMENT_MODE = 'open';
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: ws, slug: `f1-${tag}`, displayName: 'F-1 test workspace' },
    });
    const mkUser = (who: string) =>
      prisma.user.create({
        data: {
          id: randomUUID(),
          email: `${who}-${tag}@f1.example.test`,
          username: `${who}-${tag}`,
          keycloakId: randomUUID(),
        },
      });
    member = await mkUser('member');
    viewer = await mkUser('viewer');
    stranger = await mkUser('stranger');
    await prisma.membership.createMany({
      data: [
        {
          userKey: member.keycloakId,
          workspaceId: ws,
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
          isDefault: true,
        },
        {
          userKey: viewer.keycloakId,
          workspaceId: ws,
          role: WorkspaceRole.VIEWER,
          status: MembershipStatus.ACTIVE,
        },
      ],
    });
    const config = new ConfigService({
      JWT_SECRET: 'f1-tests-only',
      EMAIL_OPS_TENANCY_ENABLED: 'true',
    });
    auth = new AuthService(new JwtService({ secret: 'f1-tests-only' }), prisma);
    const mod = await Test.createTestingModule({
      controllers: [ConnectedAccountsController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: MembershipService, useValue: new MembershipService(prisma, config) },
        { provide: PatService, useValue: new PatService(prisma) },
        { provide: ConnectedAccountsService, useValue: service },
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
      await prisma.user.deleteMany({
        where: { id: { in: [member?.id, viewer?.id, stranger?.id] } },
      });
      await prisma.$disconnect();
    }
    for (const [name, value] of Object.entries({
      DATABASE_URL: prev.db,
      ADMIN_DATABASE_URL: prev.admin,
      UC_ENTITLEMENT_MODE: prev.sku,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(() => {
    service.executeCleanup.mockClear();
    service.organize.mockClear();
    service.unsubscribe.mockClear();
    service.planCleanup.mockClear();
    service.getInboxStats.mockClear();
  });

  async function call(user: any, path: string, body?: unknown) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    return fetch(origin + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  }

  async function get(user: any, path: string, workspaceHeader?: string) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (workspaceHeader) headers['X-Workspace-Id'] = workspaceHeader;
    return fetch(origin + path, { method: 'GET', headers });
  }

  it('MEMBER, no header = 201 and the write is staged (the happy path is intact)', async () => {
    const res = await call(member, '/connected-accounts/gmail/cleanup/execute', {
      mode: 'trash',
      plan: { protected: [], safe: [] },
    });
    // Nest's default POST status is 201 Created (the route sets no @HttpCode).
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ status: 'staged', batchId: 'batch-f1' });
    expect(service.executeCleanup).toHaveBeenCalledTimes(1);
  });

  it('VIEWER, no header = 403 with the fixed role-floor message, execute never staged', async () => {
    const res = await call(viewer, '/connected-accounts/gmail/cleanup/execute', {
      mode: 'trash',
      plan: { protected: [], safe: [] },
    });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    expect(service.executeCleanup).not.toHaveBeenCalled();
  });

  it('VIEWER, no header = 403 with the fixed role-floor message, organize never writes', async () => {
    const res = await call(viewer, '/connected-accounts/gmail/organize', { archive: true });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    expect(service.organize).not.toHaveBeenCalled();
  });

  it('EO238 W1: VIEWER, no header = 403 with the fixed role-floor message, unsubscribe never staged', async () => {
    const res = await call(viewer, '/connected-accounts/gmail/unsubscribe', {
      senderGroup: ['promo@example.test'],
    });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    expect(service.unsubscribe).not.toHaveBeenCalled();
  });

  it('EO238 W1: MEMBER, no header = 201 and unsubscribe is staged in the guarded workspace', async () => {
    const res = await call(member, '/connected-accounts/gmail/unsubscribe', {
      senderGroup: ['promo@example.test'],
    });
    expect(res.status).toBe(201);
    expect(service.unsubscribe).toHaveBeenCalledTimes(1);
    expect(service.unsubscribe).toHaveBeenCalledWith(
      expect.anything(),
      'gmail',
      ['promo@example.test'],
      ws,
    );
  });

  it('EO238 W3: VIEWER, no header = 403 on cleanup/plan (engine compute), planCleanup never called', async () => {
    const res = await call(viewer, '/connected-accounts/gmail/cleanup/plan', { criteria: {} });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    expect(service.planCleanup).not.toHaveBeenCalled();
  });

  it('EO238 W3: MEMBER, no header = 201 on cleanup/plan, pinned to the guarded workspace', async () => {
    const res = await call(member, '/connected-accounts/gmail/cleanup/plan', { criteria: {} });
    expect(res.status).toBe(201);
    expect(service.planCleanup).toHaveBeenCalledWith(expect.anything(), 'gmail', {}, ws);
  });

  it('EO238 W3: stats is a read, so a VIEWER still gets 200', async () => {
    const res = await get(viewer, '/connected-accounts/gmail/stats');
    expect(res.status).toBe(200);
    expect(service.getInboxStats).toHaveBeenCalledTimes(1);
  });

  it('EO238 W3: stats honours X-Workspace-Id: a header naming a workspace the caller is not in = 403', async () => {
    const res = await get(member, '/connected-accounts/gmail/stats', randomUUID());
    expect(res.status).toBe(403);
    expect(service.getInboxStats).not.toHaveBeenCalled();
    const own = await get(member, '/connected-accounts/gmail/stats', ws);
    expect(own.status).toBe(200);
  });

  it('zero membership, no header = 403 no_workspace_access, nothing is staged', async () => {
    const res = await call(stranger, '/connected-accounts/gmail/cleanup/execute', {
      mode: 'trash',
      plan: { protected: [], safe: [] },
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('no_workspace_access');
    expect(service.executeCleanup).not.toHaveBeenCalled();
  });
});
