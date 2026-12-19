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
 * EO-VIEWER-WRITE-FIX-1 (F-3): POST :provider/analyze spends engine compute on
 * the customer's mailbox and GET :provider/cleanup/:batchId/archive-download
 * mints a presigned URL to the customer's cleanup archive, but the only checks
 * were resolveAndAuthorize (membership only) + the cleaner SKU, so a workspace
 * VIEWER could run analyses and mint archive URLs. Both now sit under
 * WorkspaceMembershipGuard with a @RequireWorkspaceRole(MEMBER) floor: a
 * VIEWER (or a caller with no membership) gets a 403 before the service is
 * ever called; the handlers run in the same workspace the floor was checked
 * in (req.workspaceId, stashed by the guard).
 *
 * Real HTTP + real guards against the verify DB; the cleaner service is faked
 * with call counters. UC_ENTITLEMENT_MODE=open so the SKU gate passes and the
 * test isolates the role floor. Fictional data only.
 */
const DB_URL = TEST_DATABASE_URL;

describe('EO-VIEWER-WRITE-FIX-1 F-3: analyze + archive-download are floored to MEMBER (integration)', () => {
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
    analyzeInbox: jest.fn(async () => ({ unread: 3 })),
    getArchiveDownloadUrl: jest.fn(async () => ({ url: 'https://archive.example.test/presigned' })),
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    process.env.UC_ENTITLEMENT_MODE = 'open';
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: ws, slug: `f3-${tag}`, displayName: 'F-3 test workspace' },
    });
    const mkUser = (who: string) =>
      prisma.user.create({
        data: {
          id: randomUUID(),
          email: `${who}-${tag}@f3.example.test`,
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
      JWT_SECRET: 'f3-tests-only',
      EMAIL_OPS_TENANCY_ENABLED: 'true',
    });
    auth = new AuthService(new JwtService({ secret: 'f3-tests-only' }), prisma);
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
    service.analyzeInbox.mockClear();
    service.getArchiveDownloadUrl.mockClear();
  });

  async function call(user: any, method: 'GET' | 'POST', path: string) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    return fetch(origin + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
  }

  it('MEMBER, no header: analyze runs and the archive URL is minted (happy path intact)', async () => {
    const analyze = await call(member, 'POST', '/connected-accounts/gmail/analyze');
    expect(analyze.status).toBe(201);
    expect(await analyze.json()).toEqual({ unread: 3 });
    expect(service.analyzeInbox).toHaveBeenCalledTimes(1);
    const download = await call(
      member,
      'GET',
      '/connected-accounts/gmail/cleanup/batch-f3/archive-download',
    );
    expect(download.status).toBe(200);
    expect(await download.json()).toEqual({ url: 'https://archive.example.test/presigned' });
    expect(service.getArchiveDownloadUrl).toHaveBeenCalledTimes(1);
  });

  it('VIEWER, no header = 403 with the fixed role-floor message, no analysis, no URL', async () => {
    const analyze = await call(viewer, 'POST', '/connected-accounts/gmail/analyze');
    expect(analyze.status).toBe(403);
    expect((await analyze.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    const download = await call(
      viewer,
      'GET',
      '/connected-accounts/gmail/cleanup/batch-f3/archive-download',
    );
    expect(download.status).toBe(403);
    expect((await download.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    expect(service.analyzeInbox).not.toHaveBeenCalled();
    expect(service.getArchiveDownloadUrl).not.toHaveBeenCalled();
  });

  it('zero membership, no header = 403 no_workspace_access, no analysis, no URL', async () => {
    const analyze = await call(stranger, 'POST', '/connected-accounts/gmail/analyze');
    expect(analyze.status).toBe(403);
    expect((await analyze.json()).error).toBe('no_workspace_access');
    const download = await call(
      stranger,
      'GET',
      '/connected-accounts/gmail/cleanup/batch-f3/archive-download',
    );
    expect(download.status).toBe(403);
    expect((await download.json()).error).toBe('no_workspace_access');
    expect(service.analyzeInbox).not.toHaveBeenCalled();
    expect(service.getArchiveDownloadUrl).not.toHaveBeenCalled();
  });
});
