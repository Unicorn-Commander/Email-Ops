/**
 * The control-plane contract (lane 4) end to end over loopback HTTP, plus the
 * one member-removal function proven by credentials that worked before and are
 * refused after. Hermetic: an in-memory database with transaction rollback and
 * a fake Davis; no real network, no database. Fictional people at example.com.
 */
import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  INestApplication,
  NotFoundException,
  RequestMethod,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { PrismaService } from '../prisma/prisma.service';
import { CalendarBridgeClient, CalendarBridgeError } from '../calendar/calendar-bridge.client';
import { ApprovalSessionService } from '../approvals/approval-session.service';
import { ApprovalTokensService } from '../approvals/approval-tokens.service';
import { PatService } from '../auth/pat.service';
import { WorkspacesController } from '../workspaces/workspaces.controller';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { MemberRemovalService } from './member-removal.service';
import {
  OpsCenterServiceJwtGuard,
  ProvisioningEnabledGuard,
  ProvisioningJtiStore,
} from './workspace-provisioning.auth';
import { WorkspaceProvisioningController } from './workspace-provisioning.controller';
import { WorkspaceProvisioningService } from './workspace-provisioning.service';

// Fixture secrets only (>= 32 bytes), never real credentials.
const SERVICE_SECRET = 'fixture-ops-center-service-secret-0123456789';
const APPROVAL_SECRET = 'fixture-approval-signing-secret-0123456789';

// ── an in-memory Prisma with just the surface these paths use ───────────────

type Row = Record<string, any>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    if (key === 'userKey_workspaceId') return matches(row, cond);
    const value = row[key];
    if (cond === null) return value === null || value === undefined;
    if (cond instanceof Date) return value?.getTime() === cond.getTime();
    if (typeof cond === 'object') {
      if ('in' in cond && !(cond.in as unknown[]).includes(value)) return false;
      if ('not' in cond) {
        if (cond.not === null ? value === null || value === undefined : value === cond.not) {
          return false;
        }
      }
      if ('gt' in cond && !(value > cond.gt)) return false;
      if ('equals' in cond && value !== cond.equals) return false;
      return true;
    }
    return value === cond;
  });
}

class FakeDb {
  tables: Record<string, Row[]> = {
    workspace: [],
    membership: [],
    user: [],
    calendarDeviceKey: [],
    approvalSession: [],
    personalAccessToken: [],
  };
  creates: Record<string, number> = {};

  snapshot() {
    return JSON.stringify(this.tables, (_k, v) => v);
  }

  client(): any {
    const db = this;
    const model = (name: string) => ({
      findUnique: async ({ where, include }: any) => db.withIncludes(db.find(name, where), include),
      findFirst: async ({ where, include }: any = {}) =>
        db.withIncludes(db.find(name, where), include),
      findMany: async ({ where }: any = {}) =>
        db.tables[name].filter((row) => matches(row, where)).map((row) => ({ ...row })),
      count: async ({ where }: any = {}) => db.tables[name].filter((r) => matches(r, where)).length,
      create: async ({ data }: any) => {
        db.creates[name] = (db.creates[name] ?? 0) + 1;
        const row = {
          createdAt: new Date(),
          updatedAt: new Date(),
          revokedAt: null,
          ...(name === 'personalAccessToken' ? { id: randomUUID() } : {}),
          ...data,
        };
        if (name === 'workspace' && db.tables.workspace.some((w) => w.id === row.id)) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        db.tables[name].push(row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = db.tables[name].find((r) => matches(r, where));
        if (!row) throw new Error(`${name} not found`);
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: any) => {
        const rows = db.tables[name].filter((r) => matches(r, where));
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      },
      delete: async ({ where }: any) => {
        const index = db.tables[name].findIndex((r) => matches(r, where));
        if (index < 0) throw new Error(`${name} not found`);
        return db.tables[name].splice(index, 1)[0];
      },
    });
    const client: any = Object.fromEntries(Object.keys(db.tables).map((n) => [n, model(n)]));
    client.$executeRaw = async () => 0;
    client.$queryRaw = async () => [];
    const transact = async (fn: (tx: any) => Promise<unknown>) => {
      const before = JSON.parse(JSON.stringify(db.tables), (_k, v) =>
        typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v) : v,
      );
      try {
        return await fn(client);
      } catch (error) {
        db.tables = before; // rollback
        throw error;
      }
    };
    client.$transaction = transact;
    client.withWorkspace = (_ws: string, _uid: unknown, fn: any) => transact(fn);
    return client;
  }

  private find(name: string, where: Row) {
    const row = this.tables[name].find((r) => matches(r, where));
    return row ? { ...row } : null;
  }

  private withIncludes(row: Row | null, include?: Row) {
    if (row && include?.user) row.user = this.tables.user.find((u) => u.id === row.userId);
    return row;
  }
}

/** Davis stand-in: a device key authenticates until it is revoked there. */
class FakeDavis {
  live = new Set<string>();
  failRevoke = false;
  /** Revokes of these app ids fail with a bridge 502. */
  failFor = new Set<string>();
  /** A key already gone at Davis answers 404 (the bridge's `not found`). */
  goneAnswers404 = false;
  revoked: string[] = [];
  isConfigured() {
    return true;
  }
  async revokeKey(appId: string) {
    if (this.failRevoke) throw new Error('bridge unavailable');
    if (this.failFor.has(appId)) throw new CalendarBridgeError(502);
    if (this.goneAnswers404 && !this.live.has(appId)) throw new CalendarBridgeError(404);
    this.live.delete(appId);
    this.revoked.push(appId);
    return { confirmed: true };
  }
  authenticate(appId: string) {
    return this.live.has(appId);
  }
}

const ORG = '0190a000-7e57-7000-8000-00000000abcd';
const WS_A = 'ws-lantern-harbor';
const WS_B = 'ws-copper-kettle';

function seedPeople(db: FakeDb) {
  const ada = {
    id: 'user-ada',
    keycloakId: 'sub-ada',
    email: 'ada@example.com',
    username: 'ada',
    isActive: true,
  };
  const grace = {
    id: 'user-grace',
    keycloakId: 'sub-grace',
    email: 'grace@example.com',
    username: 'grace',
    isActive: true,
  };
  db.tables.user.push(ada, grace);
  for (const id of [WS_A, WS_B]) {
    db.tables.workspace.push({
      id,
      slug: id,
      displayName: id,
      status: 'active',
      opsCenterOrgId: id === WS_A ? ORG : `${ORG}-b`,
    });
  }
  const member = (userKey: string, workspaceId: string, role = 'MEMBER') => ({
    userKey,
    workspaceId,
    role,
    status: 'ACTIVE',
    createdAt: new Date(),
  });
  db.tables.membership.push(
    member('sub-grace', WS_A, 'OWNER'),
    member('sub-ada', WS_A),
    member('sub-ada', WS_B),
  );
  return { ada, grace };
}

function seedDeviceKey(db: FakeDb, davis: FakeDavis, workspaceId: string, appId: string) {
  davis.live.add(appId);
  db.tables.calendarDeviceKey.push({
    id: `key-${appId}`,
    workspaceId,
    mailboxId: `mbx-${workspaceId}`,
    label: 'Phone',
    davisAppId: appId,
    createdById: 'user-ada',
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 86_400_000),
    revokedAt: null,
  });
}

function world(env: Record<string, string> = {}) {
  const db = new FakeDb();
  const prisma = db.client() as PrismaService;
  const davis = new FakeDavis();
  const config = new ConfigService({ JWT_SECRET: APPROVAL_SECRET, ...env });
  const removal = new MemberRemovalService(
    prisma,
    davis as unknown as CalendarBridgeClient,
    config,
  );
  const sessions = new ApprovalSessionService(prisma, new ApprovalTokensService(config));
  const pats = new PatService(prisma);
  const people = seedPeople(db);
  seedDeviceKey(db, davis, WS_A, 'davis-app-a');
  seedDeviceKey(db, davis, WS_B, 'davis-app-b');
  return { db, prisma, davis, removal, sessions, pats, ...people };
}

async function credentials(w: ReturnType<typeof world>) {
  const sessionA = await w.sessions.create(WS_A, w.ada as any);
  const sessionB = await w.sessions.create(WS_B, w.ada as any);
  const pat = (
    await w.pats.createPat('user-ada', 'cli', {
      scopes: ['*'],
      expiresAt: new Date(Date.now() + 86_400_000),
    } as any)
  ).token;
  return { sessionA, sessionB, pat };
}

const NOTHING_REVOKED = {
  calendar_device_keys: 0,
  approval_sessions: 0,
  personal_access_tokens: 0,
};

// ── the one removal function ────────────────────────────────────────────────

describe('MemberRemovalService (the one removal function)', () => {
  it('revokes the credentials bound to the workspace and nothing in another one', async () => {
    const w = world();
    const c = await credentials(w);

    // Before: every credential works.
    expect(w.davis.authenticate('davis-app-a')).toBe(true);
    await expect(w.sessions.resolve(c.sessionA)).resolves.toMatchObject({ id: 'user-ada' });
    await expect(w.pats.resolvePat(c.pat)).resolves.toMatchObject({ id: 'user-ada' });

    const result = await w.removal.remove(WS_A, 'sub-ada');
    expect(result).toEqual({
      removed: true,
      revoked: { calendar_device_keys: 1, approval_sessions: 1, personal_access_tokens: 0 },
    });

    // After: the workspace-bound credentials are refused.
    expect(w.davis.authenticate('davis-app-a')).toBe(false);
    await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(
      w.db.tables.membership.some((m) => m.userKey === 'sub-ada' && m.workspaceId === WS_A),
    ).toBe(false);

    // Bound to another workspace: untouched.
    expect(w.davis.authenticate('davis-app-b')).toBe(true);
    await expect(w.sessions.resolve(c.sessionB)).resolves.toMatchObject({ id: 'user-ada' });

    // Unbound PAT: kept while another active membership exists.
    await expect(w.pats.resolvePat(c.pat)).resolves.toMatchObject({ id: 'user-ada' });
  });

  it('revokes the unbound token with the last membership', async () => {
    const w = world();
    const c = await credentials(w);
    await w.removal.remove(WS_A, 'sub-ada');
    await expect(w.pats.resolvePat(c.pat)).resolves.toMatchObject({ id: 'user-ada' });

    const last = await w.removal.remove(WS_B, 'sub-ada');
    expect(last.revoked).toEqual({
      calendar_device_keys: 1,
      approval_sessions: 1,
      personal_access_tokens: 1,
    });
    await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
    expect(w.davis.authenticate('davis-app-b')).toBe(false);
    await expect(w.sessions.resolve(c.sessionB)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('does not count a suspended membership elsewhere as keeping the unbound token', async () => {
    const w = world();
    const c = await credentials(w);
    w.db.tables.membership.find((m) => m.userKey === 'sub-ada' && m.workspaceId === WS_B)!.status =
      'SUSPENDED';
    const result = await w.removal.remove(WS_A, 'sub-ada');
    expect(result.revoked.personal_access_tokens).toBe(1);
    await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
  });

  it('revokes the unbound token at once when this app does not enforce membership', async () => {
    const w = world({ EMAIL_OPS_TENANCY_ENABLED: 'false' });
    const c = await credentials(w);
    const result = await w.removal.remove(WS_A, 'sub-ada');
    expect(result.revoked.personal_access_tokens).toBe(1);
    await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
    // Still nothing bound to the other workspace is touched.
    expect(w.davis.authenticate('davis-app-b')).toBe(true);
  });

  it('never brings a revoked credential back when the person is added again', async () => {
    const w = world();
    const c = await credentials(w);
    await w.removal.remove(WS_A, 'sub-ada');
    await w.removal.remove(WS_B, 'sub-ada');
    w.db.tables.membership.push(
      { userKey: 'sub-ada', workspaceId: WS_A, role: 'MEMBER', status: 'ACTIVE' },
      { userKey: 'sub-ada', workspaceId: WS_B, role: 'MEMBER', status: 'ACTIVE' },
    );
    expect(w.davis.authenticate('davis-app-a')).toBe(false);
    await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
    expect(w.db.tables.calendarDeviceKey.every((k) => k.revokedAt instanceof Date)).toBe(true);
  });

  it('changes nothing in this database when Davis cannot confirm a revoke', async () => {
    const w = world();
    const c = await credentials(w);
    w.davis.failRevoke = true;
    const before = w.db.snapshot();
    await expect(w.removal.remove(WS_A, 'sub-ada')).rejects.toBeInstanceOf(BadGatewayException);
    expect(w.db.snapshot()).toBe(before);
    await expect(w.sessions.resolve(c.sessionA)).resolves.toMatchObject({ id: 'user-ada' });
    // Retry once Davis is back.
    w.davis.failRevoke = false;
    await expect(w.removal.remove(WS_A, 'sub-ada')).resolves.toMatchObject({ removed: true });
  });

  it('is a no-op for an unknown subject and for a repeat', async () => {
    const w = world();
    await credentials(w);
    expect(await w.removal.remove(WS_A, 'sub-nobody')).toEqual({
      removed: false,
      revoked: { calendar_device_keys: 0, approval_sessions: 0, personal_access_tokens: 0 },
    });
    await w.removal.remove(WS_A, 'sub-ada');
    const before = w.db.snapshot();
    const davisCalls = w.davis.revoked.length;
    expect((await w.removal.remove(WS_A, 'sub-ada')).removed).toBe(false);
    expect(w.db.snapshot()).toBe(before);
    expect(w.davis.revoked.length).toBe(davisCalls);
  });

  it('says what it will revoke before the removal, and nothing after', async () => {
    const w = world();
    await credentials(w);
    await expect(w.removal.plan(WS_A, 'sub-ada')).resolves.toEqual({
      member: true,
      calendar_device_keys: 1,
      approval_sessions: 1,
      personal_access_tokens: 0,
    });
    await w.removal.remove(WS_A, 'sub-ada');
    await expect(w.removal.plan(WS_A, 'sub-ada')).resolves.toMatchObject({
      member: false,
      calendar_device_keys: 0,
    });
  });

  describe('a person without a membership row here (F1)', () => {
    const dropRow = (w: ReturnType<typeof world>, workspaceId: string) => {
      w.db.tables.membership = w.db.tables.membership.filter(
        (m) => !(m.userKey === 'sub-ada' && m.workspaceId === workspaceId),
      );
    };

    it('tenancy on, no other membership: revokes one credential of each kind, removed false', async () => {
      const w = world();
      const c = await credentials(w);
      dropRow(w, WS_A);
      dropRow(w, WS_B);
      const expected = { calendar_device_keys: 1, approval_sessions: 1, personal_access_tokens: 1 };
      await expect(w.removal.plan(WS_A, 'sub-ada')).resolves.toEqual({
        member: false,
        ...expected,
      });

      await expect(w.removal.remove(WS_A, 'sub-ada')).resolves.toEqual({
        removed: false,
        revoked: expected,
      });
      expect(w.davis.authenticate('davis-app-a')).toBe(false);
      await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();

      // Another workspace: untouched.
      expect(w.davis.authenticate('davis-app-b')).toBe(true);
      await expect(w.sessions.resolve(c.sessionB)).resolves.toMatchObject({ id: 'user-ada' });

      // The second call revokes nothing more.
      const before = w.db.snapshot();
      const davisCalls = w.davis.revoked.length;
      await expect(w.removal.remove(WS_A, 'sub-ada')).resolves.toEqual({
        removed: false,
        revoked: { ...NOTHING_REVOKED },
      });
      expect(w.db.snapshot()).toBe(before);
      expect(w.davis.revoked.length).toBe(davisCalls);
    });

    it('tenancy on, another active membership: bound credentials go, the unbound token stays', async () => {
      const w = world();
      const c = await credentials(w);
      dropRow(w, WS_A);
      await expect(w.removal.plan(WS_A, 'sub-ada')).resolves.toEqual({
        member: false,
        calendar_device_keys: 1,
        approval_sessions: 1,
        personal_access_tokens: 0,
      });
      await expect(w.removal.remove(WS_A, 'sub-ada')).resolves.toEqual({
        removed: false,
        revoked: { calendar_device_keys: 1, approval_sessions: 1, personal_access_tokens: 0 },
      });
      expect(w.davis.authenticate('davis-app-a')).toBe(false);
      await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(w.pats.resolvePat(c.pat)).resolves.toMatchObject({ id: 'user-ada' });
      expect(w.davis.authenticate('davis-app-b')).toBe(true);
      await expect(w.sessions.resolve(c.sessionB)).resolves.toMatchObject({ id: 'user-ada' });
      expect(
        w.db.tables.membership.some((m) => m.workspaceId === WS_B && m.userKey === 'sub-ada'),
      ).toBe(true);
    });

    it('tenancy off: the unbound token goes too, the other workspace stays untouched', async () => {
      const w = world({ EMAIL_OPS_TENANCY_ENABLED: 'false' });
      const c = await credentials(w);
      dropRow(w, WS_A);
      const expected = { calendar_device_keys: 1, approval_sessions: 1, personal_access_tokens: 1 };
      await expect(w.removal.plan(WS_A, 'sub-ada')).resolves.toEqual({
        member: false,
        ...expected,
      });
      await expect(w.removal.remove(WS_A, 'sub-ada')).resolves.toEqual({
        removed: false,
        revoked: expected,
      });
      expect(w.davis.authenticate('davis-app-a')).toBe(false);
      await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
      expect(w.davis.authenticate('davis-app-b')).toBe(true);
      await expect(w.sessions.resolve(c.sessionB)).resolves.toMatchObject({ id: 'user-ada' });

      const before = w.db.snapshot();
      await expect(w.removal.remove(WS_A, 'sub-ada')).resolves.toEqual({
        removed: false,
        revoked: { ...NOTHING_REVOKED },
      });
      expect(w.db.snapshot()).toBe(before);
    });

    it('a retry after a failed Davis call finishes even when the row is already gone', async () => {
      const w = world();
      const c = await credentials(w);
      dropRow(w, WS_A); // e.g. deleted by an earlier attempt
      w.davis.failRevoke = true;
      await expect(w.removal.remove(WS_A, 'sub-ada')).rejects.toBeInstanceOf(BadGatewayException);
      await expect(w.sessions.resolve(c.sessionA)).resolves.toMatchObject({ id: 'user-ada' });
      w.davis.failRevoke = false;
      await expect(w.removal.remove(WS_A, 'sub-ada')).resolves.toMatchObject({
        removed: false,
        revoked: { calendar_device_keys: 1, approval_sessions: 1 },
      });
      expect(w.davis.authenticate('davis-app-a')).toBe(false);
      await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  it('protects the last owner only when asked (the app screen asks)', async () => {
    const w = world();
    await expect(
      w.removal.remove(WS_A, 'sub-grace', { protectLastOwner: true }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(w.db.tables.membership.some((m) => m.userKey === 'sub-grace')).toBe(true);
    await expect(w.removal.remove(WS_A, 'sub-grace')).resolves.toMatchObject({ removed: true });
  });

  it('the app’s own member screen uses the same function and rule', async () => {
    const w = world();
    const c = await credentials(w);
    const workspaces = new WorkspacesService(w.prisma, {} as any, w.removal);
    await expect(workspaces.removeMember(WS_A, w.grace as any, 'sub-ada')).resolves.toBe(true);
    expect(w.davis.authenticate('davis-app-a')).toBe(false);
    await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(w.davis.authenticate('davis-app-b')).toBe(true);
    await expect(w.pats.resolvePat(c.pat)).resolves.toMatchObject({ id: 'user-ada' });
    // Last-owner protection still holds on the app's own screen.
    await expect(workspaces.removeMember(WS_A, w.grace as any, 'sub-grace')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('an owner of workspace A cannot remove a member of workspace B by naming B', async () => {
    const w = world();
    const c = await credentials(w);
    const workspaces = new WorkspacesService(w.prisma, {} as any, w.removal);
    const before = w.db.snapshot();
    // Grace owns A and has no membership in B.
    await expect(workspaces.removeMember(WS_B, w.grace as any, 'sub-ada')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(workspaces.removalPlan(WS_B, w.grace as any, 'sub-ada')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(w.db.snapshot()).toBe(before);
    expect(w.davis.authenticate('davis-app-b')).toBe(true);
    await expect(w.sessions.resolve(c.sessionB)).resolves.toMatchObject({ id: 'user-ada' });
  });
});

describe('GET workspaces/:workspaceId/members/:userKey/removal (the confirm step)', () => {
  it('owner only, same guards as the member DELETE, answers plan()', async () => {
    const guardsOf = (name: 'removalPlan' | 'removeMember') =>
      Reflect.getMetadata('__guards__', WorkspacesController.prototype[name]);
    expect(guardsOf('removalPlan')).toEqual(guardsOf('removeMember'));
    expect(Reflect.getMetadata(PATH_METADATA, WorkspacesController.prototype.removalPlan)).toBe(
      ':workspaceId/members/:userKey/removal',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, WorkspacesController.prototype.removalPlan)).toBe(
      RequestMethod.GET,
    );

    const w = world();
    await credentials(w);
    const workspaces = new WorkspacesService(w.prisma, {} as any, w.removal);
    const before = w.db.snapshot();
    await expect(workspaces.removalPlan(WS_A, w.grace as any, 'sub-ada')).resolves.toEqual({
      member: true,
      calendar_device_keys: 1,
      approval_sessions: 1,
      personal_access_tokens: 0,
    });
    expect(w.db.snapshot()).toBe(before); // read-only

    // A non-owner is refused, even for their own row.
    await expect(workspaces.removalPlan(WS_A, w.ada as any, 'sub-ada')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    // No such member: 404 from the controller, as the DELETE answers.
    await expect(workspaces.removalPlan(WS_A, w.grace as any, 'sub-nobody')).resolves.toBeNull();
    const controller = new WorkspacesController(workspaces, {} as any);
    await expect(controller.removalPlan(WS_A, w.grace as any, 'sub-nobody')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

// ── the HTTP contract ───────────────────────────────────────────────────────

const ROUTES: Array<[string, string, unknown?]> = [
  ['POST', '', { org_id: ORG }],
  ['GET', `?org_id=${ORG}`],
  ['GET', ''],
  ['GET', `/${WS_A}`],
  ['PATCH', '', { org_id: ORG, status: 'active' }],
  ['PATCH', `/${WS_A}`, { state: 'active' }],
  ['DELETE', `/${WS_A}/members/sub-ada`],
];

function serviceToken(overrides: Record<string, unknown> = {}) {
  const iat = Math.floor(Date.now() / 1000);
  return jwt.sign(
    { iss: 'ops-center', aud: 'email-ops', iat, exp: iat + 60, jti: randomUUID(), ...overrides },
    SERVICE_SECRET,
    { algorithm: 'HS256' },
  );
}

async function startApp(env: Record<string, string>) {
  const w = world(env);
  const config = new ConfigService({ JWT_SECRET: APPROVAL_SECRET, ...env });
  const mod = await Test.createTestingModule({
    controllers: [WorkspaceProvisioningController],
    providers: [
      { provide: ConfigService, useValue: config },
      { provide: PrismaService, useValue: w.prisma },
      { provide: CalendarBridgeClient, useValue: w.davis },
      WorkspaceProvisioningService,
      MemberRemovalService,
      ProvisioningEnabledGuard,
      OpsCenterServiceJwtGuard,
      ProvisioningJtiStore,
    ],
  }).compile();
  const app: INestApplication = mod.createNestApplication({ logger: false });
  app.setGlobalPrefix('api/v1');
  // The same pipe as main.ts.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  await app.listen(0, '127.0.0.1');
  const origin = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const call = async (method: string, path: string, body?: unknown, token = serviceToken()) => {
    const res = await fetch(`${origin}/api/v1/provisioning/workspaces${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'POST' ? { 'idempotency-key': `${ORG}:email-ops` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  };
  return { app, call, w };
}

const ON = { PROVISIONING_ENABLED: 'true', PROVISIONING_SERVICE_JWT_SECRET: SERVICE_SECRET };

const CONTRACT_BODY = {
  org_id: '0190b111-7e57-7000-8000-00000000f00d',
  slug: 'harbor-lights',
  display_name: 'Harbor Lights',
  plan_tier: 'team',
  entitlements: ['email-ops', 'email-ops.calendar'],
  owner: { subject: 'sub-harbor-owner', email: 'owner@harbor-lights.example.com' },
  timezone: 'Europe/Lisbon',
};

describe('provisioning routes with the flag OFF', () => {
  let started: Awaited<ReturnType<typeof startApp>>;
  afterEach(async () => started?.app.close());

  it('covers every route the controller declares', () => {
    const proto = WorkspaceProvisioningController.prototype as any;
    const declared = Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor')
      .filter((name) => Reflect.getMetadata(PATH_METADATA, proto[name]) !== undefined)
      .map((name) => {
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, proto[name])];
        return `${method} ${Reflect.getMetadata(PATH_METADATA, proto[name])}`;
      })
      .sort();
    expect(declared).toEqual([
      'DELETE :workspaceId/members/:subject',
      'GET /',
      'GET :workspaceId',
      'PATCH /',
      'PATCH :workspaceId',
      'POST /',
    ]);
  });

  it.each([
    ['flag absent', {}],
    [
      'flag false',
      { PROVISIONING_ENABLED: 'false', PROVISIONING_SERVICE_JWT_SECRET: SERVICE_SECRET },
    ],
    [
      'flag on, secret under 32 bytes',
      { PROVISIONING_ENABLED: 'true', PROVISIONING_SERVICE_JWT_SECRET: 'short-secret' },
    ],
  ])('answers 404 on every route, old and new (%s)', async (_label, env) => {
    started = await startApp(env as Record<string, string>);
    const before = started.w.db.snapshot();
    for (const [method, path, body] of ROUTES) {
      const res = await started.call(method, path, body);
      expect([method, path, res.status]).toEqual([method, path, 404]);
    }
    expect(started.w.db.snapshot()).toBe(before);
  });
});

describe('provisioning routes with the flag ON', () => {
  let started: Awaited<ReturnType<typeof startApp>>;
  beforeEach(async () => {
    started = await startApp(ON);
  });
  afterEach(async () => started.app.close());

  it('POST accepts the full contract body and replays to the same workspace', async () => {
    const first = await started.call('POST', '', CONTRACT_BODY);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ status: 'active' });
    expect(first.body.workspace_id).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/);
    // owner.email is never stored.
    expect(started.w.db.snapshot()).not.toContain('owner@harbor-lights.example.com');

    const changed = await started.call('POST', '', {
      ...CONTRACT_BODY,
      display_name: 'Renamed Harbor',
      plan_tier: 'business',
    });
    expect(changed.status).toBe(201);
    expect(changed.body.workspace_id).toBe(first.body.workspace_id);
    expect(changed.body.display_name).toBe('Harbor Lights');
    expect(started.w.db.creates.workspace).toBe(1);

    // A replay is never an error, whatever the state.
    await started.call('PATCH', `/${first.body.workspace_id}`, { state: 'suspended' });
    const suspendedReplay = await started.call('POST', '', CONTRACT_BODY);
    expect(suspendedReplay.status).toBe(201);
    expect(suspendedReplay.body).toMatchObject({
      workspace_id: first.body.workspace_id,
      status: 'suspended',
    });
  });

  it('POST ignores a field the control plane adds later, and still checks the known ones', async () => {
    const res = await started.call('POST', '', {
      ...CONTRACT_BODY,
      template_set_version: 3,
      owner: { ...CONTRACT_BODY.owner, display_name: 'Harbor Owner' },
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'active' });
    expect(res.body.workspace_id).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/);
    expect(JSON.stringify(res.body)).not.toContain('template_set_version');
    expect(started.w.db.snapshot()).not.toContain('template_set_version');
    expect(started.w.db.snapshot()).not.toContain('owner@harbor-lights.example.com');

    const { org_id: _omit, ...withoutOrg } = CONTRACT_BODY;
    expect((await started.call('POST', '', withoutOrg)).status).toBe(400);
    expect((await started.call('POST', '', { ...CONTRACT_BODY, entitlements: 'all' })).status).toBe(
      400,
    );
    expect(
      (await started.call('POST', '', { ...CONTRACT_BODY, owner: { email: 42 } })).status,
    ).toBe(400);
    expect((await started.call('POST', '', [CONTRACT_BODY])).status).toBe(400);
  });

  it('GET by path id returns {workspace_id, status}; unknown and unmapped are 404', async () => {
    const ok = await started.call('GET', `/${WS_A}`);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ workspace_id: WS_A, status: 'active' });
    expect((await started.call('GET', '/ws-unknown')).status).toBe(404);
    started.w.db.tables.workspace.push({
      id: 'ws-local-only',
      slug: 'local',
      displayName: 'Local',
      status: 'active',
      opsCenterOrgId: null,
    });
    expect((await started.call('GET', '/ws-local-only')).status).toBe(404);
  });

  it('PATCH by path id sets every state and reports it', async () => {
    for (const state of ['suspended', 'archived', 'active']) {
      const res = await started.call('PATCH', `/${WS_A}`, { state });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ workspace_id: WS_A, state, status: state });
      expect((await started.call('GET', `/${WS_A}`)).body.status).toBe(state);
    }
    expect((await started.call('PATCH', `/${WS_A}`, { state: 'deleted' })).status).toBe(400);
    expect((await started.call('PATCH', '/ws-unknown', { state: 'active' })).status).toBe(404);
  });

  it('keeps the legacy query and body forms on the same handlers', async () => {
    const byQuery = await started.call('GET', `?org_id=${ORG}`);
    expect(byQuery).toMatchObject({ status: 200, body: { workspace_id: WS_A } });
    const legacyPatch = await started.call('PATCH', '', { org_id: ORG, status: 'suspended' });
    expect(legacyPatch).toMatchObject({ status: 200, body: { status: 'suspended' } });
    const legacyState = await started.call('PATCH', '', { org_id: ORG, state: 'active' });
    expect(legacyState).toMatchObject({ status: 200, body: { status: 'active' } });
  });

  it('GET without an org_id no longer lists every workspace', async () => {
    const res = await started.call('GET', '');
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(WS_B);
  });

  it('refuses a replayed service token', async () => {
    const token = serviceToken();
    expect((await started.call('GET', `/${WS_A}`, undefined, token)).status).toBe(200);
    expect((await started.call('GET', `/${WS_A}`, undefined, token)).status).toBe(401);
  });

  it('DELETE member: 204 and revokes, repeat and unknown subject 204, unknown workspace 404', async () => {
    const c = await credentials(started.w);
    const removed = await started.call('DELETE', `/${WS_A}/members/sub-ada`);
    expect(removed.status).toBe(204);
    expect(started.w.davis.authenticate('davis-app-a')).toBe(false);
    await expect(started.w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(started.w.davis.authenticate('davis-app-b')).toBe(true);

    const before = started.w.db.snapshot();
    expect((await started.call('DELETE', `/${WS_A}/members/sub-ada`)).status).toBe(204);
    expect((await started.call('DELETE', `/${WS_A}/members/sub-nobody`)).status).toBe(204);
    expect(started.w.db.snapshot()).toBe(before);
    expect((await started.call('DELETE', '/ws-unknown/members/sub-ada')).status).toBe(404);
  });

  it('DELETE member: a partial Davis failure is 502 with the DB unchanged, and a retry completes', async () => {
    const { w } = started;
    seedDeviceKey(w.db, w.davis, WS_A, 'davis-app-a2');
    await credentials(w);
    w.davis.failFor.add('davis-app-a2');
    w.davis.goneAnswers404 = true; // the strictest bridge answer for a key already revoked
    const before = w.db.snapshot();

    const failed = await started.call('DELETE', `/${WS_A}/members/sub-ada`);
    expect(failed.status).toBe(502);
    expect(JSON.stringify(failed.body)).toContain('did not finish');
    expect(JSON.stringify(failed.body)).toContain('safe to retry');
    expect(JSON.stringify(failed.body)).not.toContain('Nothing was removed');
    expect(w.db.snapshot()).toBe(before);
    // Key 1 is already revoked at Davis, key 2 is still live.
    expect(w.davis.authenticate('davis-app-a')).toBe(false);
    expect(w.davis.authenticate('davis-app-a2')).toBe(true);

    w.davis.failFor.clear();
    const retried = await started.call('DELETE', `/${WS_A}/members/sub-ada`);
    expect(retried.status).toBe(204);
    expect(
      w.db.tables.membership.some((m) => m.userKey === 'sub-ada' && m.workspaceId === WS_A),
    ).toBe(false);
    const keysA = w.db.tables.calendarDeviceKey.filter((k) => k.workspaceId === WS_A);
    expect(keysA.map((k) => k.davisAppId).sort()).toEqual(['davis-app-a', 'davis-app-a2']);
    expect(keysA.every((k) => k.revokedAt instanceof Date)).toBe(true);
    expect(w.davis.authenticate('davis-app-a2')).toBe(false);
    // Another workspace's key is untouched.
    expect(w.davis.authenticate('davis-app-b')).toBe(true);
    expect(
      w.db.tables.calendarDeviceKey.find((k) => k.davisAppId === 'davis-app-b')?.revokedAt,
    ).toBeNull();
  });

  it('DELETE member: any other bridge answer for a key is still a 502', async () => {
    const { w } = started;
    w.davis.failFor.add('davis-app-a');
    const before = w.db.snapshot();
    expect((await started.call('DELETE', `/${WS_A}/members/sub-ada`)).status).toBe(502);
    expect(w.db.snapshot()).toBe(before);
  });
});
