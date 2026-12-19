import { randomUUID } from 'crypto';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import {
  CleanupActionKind,
  CleanupBatchState,
  MembershipStatus,
  WorkspaceRole,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PatService } from '../auth/pat.service';
import { MembershipService } from '../common/workspace/membership.service';
import { ConnectedAccountsController } from './connected-accounts.controller';
import { ConnectedAccountsService } from './connected-accounts.service';
import { ConnectedAccountsEnginePort } from './connected-accounts.port';
import { TEST_DATABASE_URL } from '../../test/test-db';

/**
 * EO-VIEWER-WRITE-FIX-1 send-back r2: two real-HTTP cases against the verify DB.
 *
 * P2 (workspace pinning): the MEMBER floor is checked in the GUARDED workspace
 * (the X-Workspace-Id / resolved one), but executeCleanup / organize /
 * getArchiveDownloadUrl used to re-resolve the caller's OWN default inside the
 * service — a floor pass in A wrote the batch (or minted the presigned URL) in
 * B. The guarded workspace is now passed explicitly into the service; these
 * cases are RED if that reverts to the single-argument resolveWorkspace(user):
 *   - MEMBER of A (non-default) + B (default), header A: the staged batch row
 *     lands in A; with no header it still lands in B (legacy fallback intact)
 *   - archive-download pinned to A 404s on a B batch id; the A batch of the
 *     guarded workspace still gets its presigned URL; the no-header default B
 *     does NOT mint a URL for an A batch
 *
 * Class B (requester fence): undoBatch + getArchiveDownloadUrl looked the batch
 * up by id + workspace + provider only, so any MEMBER of the workspace could
 * undo / download another member's batch. The lookups now also require
 * requestedByUcUid == the caller: a batch the caller did not request answers
 * the same 404 as a nonexistent one; the requester's own path is unchanged.
 *
 * Real HTTP + real guards + the REAL cleaner service (broker, engine and
 * archive storage faked) against the verify DB; the batch rows these tests
 * observe are the assertions. UC_ENTITLEMENT_MODE=open so the SKU gate passes
 * and the tests isolate workspace pinning + the requester fence. Fictional
 * data only.
 */
const DB_URL = TEST_DATABASE_URL;

describe('send-back r2: guarded cleanup writes stay in the guarded workspace + requester fence (integration)', () => {
  let prisma: PrismaService;
  let app: INestApplication;
  let origin: string;
  let auth: AuthService;
  const wsA = randomUUID(); // the pin target: pin's non-default membership
  const wsB = randomUUID(); // pin's default membership
  const wsX = randomUUID(); // the requester-fence workspace
  const tag = randomUUID().slice(0, 8);
  let pin: any;
  let xUser: any;
  let yUser: any;
  const prev = {
    db: process.env.DATABASE_URL,
    admin: process.env.ADMIN_DATABASE_URL,
    sku: process.env.UC_ENTITLEMENT_MODE,
  };

  const promoMessage = {
    id: 'm-1',
    sender: `Promo <promo-${tag}@example.test>`,
    subject: 'Offer',
    date: new Date().toISOString(),
    size_bytes: 100,
    labels: ['CATEGORY_PROMOTIONS'],
    is_starred: false,
  };
  const engine = {
    listMessages: jest.fn(async () => ({ messages: [promoMessage], next_token: null })),
  } as unknown as ConnectedAccountsEnginePort;
  const broker = {
    getProviderAccessToken: jest.fn(async () => 'broker-token'),
    getProviderAccessTokenOutcome: jest.fn(async () => ({ status: 'token', token: 'broker-token' })),
    unlinkBrokerIdentity: jest.fn(),
  };
  const archiveStorage = {
    bucket: 'archives',
    presignGet: jest.fn(async (bucket: string, key: string) => `https://garage.test/${bucket}/${key}`),
    deleteObject: jest.fn(),
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    process.env.UC_ENTITLEMENT_MODE = 'open';
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.createMany({
      data: [
        { id: wsA, slug: `pin-a-${tag}`, displayName: 'Pin A test workspace' },
        { id: wsB, slug: `pin-b-${tag}`, displayName: 'Pin B test workspace' },
        { id: wsX, slug: `pin-x-${tag}`, displayName: 'Fence X test workspace' },
      ],
    });
    const mkUser = (who: string) =>
      prisma.user.create({
        data: {
          id: randomUUID(),
          email: `${who}-${tag}@pin.example.test`,
          username: `${who}-${tag}`,
          keycloakId: randomUUID(),
        },
      });
    pin = await mkUser('pin');
    xUser = await mkUser('x');
    yUser = await mkUser('y');
    await prisma.membership.createMany({
      data: [
        // pin: MEMBER of A (the non-default pin target) and B (the default).
        { userKey: pin.keycloakId, workspaceId: wsA, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE },
        { userKey: pin.keycloakId, workspaceId: wsB, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE, isDefault: true },
        // x and y: both plain MEMBERs of X; x's is the default.
        { userKey: xUser.keycloakId, workspaceId: wsX, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE, isDefault: true },
        { userKey: yUser.keycloakId, workspaceId: wsX, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE },
      ],
    });
    const config = new ConfigService({
      JWT_SECRET: 'ws-pin-tests-only',
      EMAIL_OPS_TENANCY_ENABLED: 'true',
    });
    const membership = new MembershipService(prisma, config);
    const service = new ConnectedAccountsService(
      broker as never,
      membership,
      engine,
      prisma,
      archiveStorage as never,
    );
    auth = new AuthService(new JwtService({ secret: 'ws-pin-tests-only' }), prisma);
    const mod = await Test.createTestingModule({
      controllers: [ConnectedAccountsController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: MembershipService, useValue: membership },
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
      await prisma.agentInboxItem.deleteMany({ where: { workspaceId: { in: [wsA, wsB, wsX] } } });
      await prisma.cleanupBatch.deleteMany({ where: { workspaceId: { in: [wsA, wsB, wsX] } } });
      await prisma.membership.deleteMany({ where: { workspaceId: { in: [wsA, wsB, wsX] } } });
      await prisma.workspace.deleteMany({ where: { id: { in: [wsA, wsB, wsX] } } });
      await prisma.user.deleteMany({ where: { id: { in: [pin?.id, xUser?.id, yUser?.id] } } });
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

  function executeBody() {
    return {
      mode: 'trash',
      plan: {
        provider: 'gmail',
        criteria: { query: 'category:promotions' },
        counts: { reviewed: 1, safe: 1, protected: 0 },
        freesBytes: 100,
        protected: [],
        safe: [promoMessage],
        backup_query: 'category:promotions',
      },
    };
  }

  async function call(user: any, method: string, path: string, body?: unknown, workspaceHeader?: string) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (workspaceHeader) headers['X-Workspace-Id'] = workspaceHeader;
    return fetch(origin + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** A COMPLETED batch with a live 7-day archive, inserted as a fixture. */
  async function liveArchiveBatch(workspaceId: string, requestedByUcUid: string) {
    return prisma.cleanupBatch.create({
      data: {
        workspaceId,
        provider: 'gmail',
        action: CleanupActionKind.DELETE,
        mode: 'delete',
        state: CleanupBatchState.COMPLETED,
        criteria: { query: 'category:promotions' },
        plan: { provider: 'gmail', criteria: {}, counts: { reviewed: 1, safe: 1, protected: 0 }, freesBytes: 100, protected: [], safe: [], backup_query: '' },
        requestedByUcUid,
        approvedByUcUid: requestedByUcUid,
        archiveBucket: 'archives',
        archiveKey: `workspaces/${workspaceId}/archives/gmail/fixture-${tag}.eml.zip`,
        archiveExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        completedAt: new Date(),
      },
    });
  }

  describe('P2: the write lands in the guarded workspace, not the caller default', () => {
    it('MEMBER of non-default A + default B, header A: the staged batch row lands in A, not B', async () => {
      const res = await call(pin, 'POST', '/connected-accounts/gmail/cleanup/execute', executeBody(), wsA);
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.status).toBe('pending');
      expect(body.staged).toBe(true);
      const batch = await prisma.cleanupBatch.findUnique({ where: { id: body.batch_id } });
      expect(batch?.workspaceId).toBe(wsA);
      // The whole point: NOTHING landed in the caller's default workspace B.
      const inDefault = await prisma.cleanupBatch.count({ where: { workspaceId: wsB } });
      expect(inDefault).toBe(0);
    });

    it('the same call with no header keeps the legacy default: the batch lands in B', async () => {
      const res = await call(pin, 'POST', '/connected-accounts/gmail/cleanup/execute', executeBody());
      expect(res.status).toBe(201);
      const body = await res.json();
      const batch = await prisma.cleanupBatch.findUnique({ where: { id: body.batch_id } });
      expect(batch?.workspaceId).toBe(wsB);
    });

    it('archive-download pinned to the guarded A 404s on a B batch id (no cross-workspace URL)', async () => {
      const batchB = await liveArchiveBatch(wsB, pin.keycloakId);
      const res = await call(
        pin,
        'GET',
        `/connected-accounts/gmail/cleanup/${batchB.id}/archive-download`,
        undefined,
        wsA,
      );
      expect(res.status).toBe(404);
    });

    it('archive-download in the guarded workspace still mints the presigned URL for its own batch', async () => {
      const batchA = await liveArchiveBatch(wsA, pin.keycloakId);
      archiveStorage.presignGet.mockClear();
      const res = await call(
        pin,
        'GET',
        `/connected-accounts/gmail/cleanup/${batchA.id}/archive-download`,
        undefined,
        wsA,
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.expires_in_seconds).toBe(900);
      expect(body.url).toContain(batchA.archiveKey);
      expect(archiveStorage.presignGet).toHaveBeenCalledWith(
        'archives',
        batchA.archiveKey,
        900,
      );
    });

    it('archive-download with no header (default B) does not mint a URL for an A batch', async () => {
      const batchA = await liveArchiveBatch(wsA, pin.keycloakId);
      const res = await call(
        pin,
        'GET',
        `/connected-accounts/gmail/cleanup/${batchA.id}/archive-download`,
      );
      expect(res.status).toBe(404);
    });
  });

  describe('Class B: undo + archive download are fenced to the batch requester', () => {
    let batchX: any;

    beforeAll(async () => {
      // x stages a trash batch in X (the default for both x and y).
      const res = await call(xUser, 'POST', '/connected-accounts/gmail/cleanup/execute', executeBody());
      expect(res.status).toBe(201);
      batchX = await prisma.cleanupBatch.findUnique({ where: { id: (await res.json()).batch_id } });
    });

    it('another MEMBER gets the same 404 undoing a batch they did not request as for a nonexistent one', async () => {
      const res = await call(yUser, 'POST', '/connected-accounts/gmail/undo', { batchId: batchX.id });
      expect(res.status).toBe(404);
      const ghost = await call(yUser, 'POST', '/connected-accounts/gmail/undo', {
        batchId: randomUUID(),
      });
      expect(ghost.status).toBe(404);
    });

    it('the requester can still undo their own batch (honest trash answer)', async () => {
      const res = await call(xUser, 'POST', '/connected-accounts/gmail/undo', { batchId: batchX.id });
      // Nest's default POST status is 201 Created (the route sets no @HttpCode).
      expect(res.status).toBe(201);
      const body = await res.json();
      // No live archive on a staged trash batch: the honest "it is in Trash" answer.
      expect(body.status).toBe('rejected');
      expect(body.batch_id).toBe(batchX.id);
    });

    it('another MEMBER cannot mint a presigned URL for a batch they did not request', async () => {
      const live = await liveArchiveBatch(wsX, xUser.keycloakId);
      const denied = await call(
        yUser,
        'GET',
        `/connected-accounts/gmail/cleanup/${live.id}/archive-download`,
      );
      expect(denied.status).toBe(404);
      const allowed = await call(
        xUser,
        'GET',
        `/connected-accounts/gmail/cleanup/${live.id}/archive-download`,
      );
      expect(allowed.status).toBe(200);
      expect((await allowed.json()).url).toContain(live.archiveKey);
    });
  });
});
