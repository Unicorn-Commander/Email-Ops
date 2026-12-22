/**
 * The control-plane contract (lane 4) end to end over loopback HTTP, plus the
 * one member-removal function proven by credentials that worked before and are
 * refused after. Hermetic: an in-memory database with transaction rollback and
 * a fake Davis; no real network, no database. Fictional people at example.com.
 */
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  INestApplication,
  Logger,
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
import { NOT_MEMBERSHIP_SQL, runMembershipSql } from '../../test/fake-membership-sql';
import { CalendarBridgeClient, CalendarBridgeError } from '../calendar/calendar-bridge.client';
import { ApprovalSessionService } from '../approvals/approval-session.service';
import { ApprovalTokensService } from '../approvals/approval-tokens.service';
import { PatService } from '../auth/pat.service';
import { AuthService } from '../auth/auth.service';
import { KeycloakBrokerService } from '../auth/keycloak-broker.service';
import { encrypt } from '../connected-accounts/crypto';
import { WorkspacesController } from '../workspaces/workspaces.controller';
import { WorkspacesService } from '../workspaces/workspaces.service';
import { MemberAddService } from './member-add.service';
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
    invitation: [],
    mailboxGrant: [],
    agentGrant: [],
    // EO-MEMBER-ADD-1: one audit row per control-plane add or removal.
    membershipControlPlaneAudit: [],
  };
  creates: Record<string, number> = {};
  activeTransactions = 0;
  /** Set to make the next membership REVOKED write fail (a rollback test). */
  failRevokedWrite: Error | null = null;

  snapshot() {
    // The audit rows are a log of what was asked, not state a refusal may not
    // change (a refused call is audited), so they stay out of "unchanged".
    const { membershipControlPlaneAudit: _audit, ...state } = this.tables;
    return JSON.stringify(state, (_k, v) => v);
  }

  /**
   * The snapshot without the moment each membership row carries. A repeated
   * removal moves that moment forward (EOREM-1) and changes nothing else.
   */
  snapshotIgnoringRevokedMoment() {
    const { membershipControlPlaneAudit: _audit, ...state } = this.tables;
    return JSON.stringify({
      ...state,
      membership: this.tables.membership.map(({ revokedAt: _moment, ...row }) => row),
    });
  }

  member(userKey: string, workspaceId: string): Row | undefined {
    return this.tables.membership.find(
      (m) => m.userKey === userKey && m.workspaceId === workspaceId,
    );
  }

  /**
   * The raw statements of membership-revocation.ts, read by their shape (see
   * test/fake-membership-sql.ts). The SQL itself is proven on a real
   * PostgreSQL in the removed-member integration specs.
   */
  private raw(first: any, rest: any[], otherwise: unknown): unknown {
    const sql: string = Array.isArray(first) ? first.join('?') : String(first?.sql ?? '');
    if (this.failRevokedWrite && /INSERT INTO "memberships" AS m/.test(sql)) {
      const error = this.failRevokedWrite;
      this.failRevokedWrite = null;
      throw error;
    }
    const result = runMembershipSql(this.tables as any, first, rest);
    // Anything else (the owner-row lock, SELECT ... FOR UPDATE): nothing to
    // model in memory; answer as the fake always did.
    return result === NOT_MEMBERSHIP_SQL ? otherwise : result;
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
      deleteMany: async ({ where }: any = {}) => {
        const before = db.tables[name].length;
        db.tables[name] = db.tables[name].filter((r) => !matches(r, where));
        return { count: before - db.tables[name].length };
      },
    });
    const client: any = Object.fromEntries(Object.keys(db.tables).map((n) => [n, model(n)]));
    client.$executeRaw = async (first: any, ...rest: any[]) => db.raw(first, rest, 0);
    client.$queryRaw = async (first: any, ...rest: any[]) => db.raw(first, rest, []);
    const transact = async (fn: (tx: any) => Promise<unknown>) => {
      const before = JSON.parse(JSON.stringify(db.tables), (_k, v) =>
        typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(v) : v,
      );
      db.activeTransactions += 1;
      try {
        return await fn(client);
      } catch (error) {
        db.tables = before; // rollback
        throw error;
      } finally {
        db.activeTransactions -= 1;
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

function seedDeviceKey(
  db: FakeDb,
  davis: FakeDavis,
  workspaceId: string,
  appId: string,
  createdById = 'user-ada',
) {
  davis.live.add(appId);
  db.tables.calendarDeviceKey.push({
    id: `key-${appId}`,
    workspaceId,
    mailboxId: `mbx-${workspaceId}`,
    label: 'Phone',
    davisAppId: appId,
    createdById,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 86_400_000),
    revokedAt: null,
  });
}

function pushUserRow(db: FakeDb, userKey: string, isActive = true) {
  const id = `user-${userKey}`;
  db.tables.user.push({
    id,
    keycloakId: userKey,
    email: `${userKey}@example.com`,
    username: userKey.replace(/^sub-/, ''),
    isActive,
  });
  return id;
}

function pushMembership(db: FakeDb, workspaceId: string, userKey: string, role = 'MEMBER') {
  db.tables.membership.push({
    userKey,
    workspaceId,
    role,
    status: 'ACTIVE',
    createdAt: new Date(),
  });
}

function pushOwner(db: FakeDb, workspaceId: string, userKey: string, isActive = true) {
  pushUserRow(db, userKey, isActive);
  pushMembership(db, workspaceId, userKey, 'OWNER');
}

function world(env: Record<string, string> = {}) {
  const db = new FakeDb();
  const prisma = db.client() as PrismaService;
  const davis = new FakeDavis();
  const config = new ConfigService({ JWT_SECRET: APPROVAL_SECRET, ...env });
  const broker = new KeycloakBrokerService(config, {} as AuthService);
  const removal = new MemberRemovalService(
    prisma,
    davis as unknown as CalendarBridgeClient,
    config,
    broker,
  );
  const sessions = new ApprovalSessionService(prisma, new ApprovalTokensService(config));
  const pats = new PatService(prisma);
  const people = seedPeople(db);
  seedDeviceKey(db, davis, WS_A, 'davis-app-a');
  seedDeviceKey(db, davis, WS_B, 'davis-app-b');
  return { db, prisma, davis, removal, broker, sessions, pats, ...people };
}

async function credentials(w: ReturnType<typeof world>) {
  const sessionA = await w.sessions.create(WS_A, { ...w.ada, __humanSession: true } as any);
  const sessionB = await w.sessions.create(WS_B, { ...w.ada, __humanSession: true } as any);
  const mint = async (name: string, workspaceId: string) =>
    w.pats.createPat('user-ada', name, {
      scopes: ['*'],
      expiresAt: new Date(Date.now() + 86_400_000),
      workspaceId,
    } as any);
  // One token minted for each workspace (EO-TOK-2 binds a token at mint)...
  const pat = (await mint('cli-a', WS_A)).token;
  const patB = (await mint('cli-b', WS_B)).token;
  // ...and one from before the binding existed: bound to no workspace.
  const legacy = await mint('cli-legacy', WS_A);
  w.db.tables.personalAccessToken.find((row) => row.id === legacy.id)!.workspaceId = null;
  const unboundRevoked = () =>
    w.db.tables.personalAccessToken.find((row) => row.id === legacy.id)!.revokedAt !== null;
  return { sessionA, sessionB, pat, patB, unboundRevoked };
}

const NOTHING_REVOKED = {
  calendar_device_keys: 0,
  approval_sessions: 0,
  personal_access_tokens: 0,
  refresh_token: 0,
  revocation_pending: 0,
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
      revoked: {
        calendar_device_keys: 1,
        approval_sessions: 1,
        // EOREM-6: the token minted for THIS workspace goes with the membership.
        personal_access_tokens: 1,
        refresh_token: 0,
        revocation_pending: 0,
      },
    });

    // After: the workspace-bound credentials are refused.
    expect(w.davis.authenticate('davis-app-a')).toBe(false);
    await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
    // EOREM-1: the membership row is KEPT, as REVOKED, with its moment.
    expect(w.db.member('sub-ada', WS_A)).toMatchObject({ status: 'REVOKED', isDefault: false });
    expect(w.db.member('sub-ada', WS_A)!.revokedAt).toBeInstanceOf(Date);

    // Bound to another workspace: untouched.
    expect(w.davis.authenticate('davis-app-b')).toBe(true);
    await expect(w.sessions.resolve(c.sessionB)).resolves.toMatchObject({ id: 'user-ada' });
    await expect(w.pats.resolvePat(c.patB)).resolves.toMatchObject({ id: 'user-ada' });
    expect(w.db.member('sub-ada', WS_B)).toMatchObject({ status: 'ACTIVE' });

    // Unbound PAT: kept while another active membership exists.
    expect(c.unboundRevoked()).toBe(false);
  });

  it('deletes the member’s grants with the row (the cascade no longer fires)', async () => {
    const w = world();
    w.db.tables.mailboxGrant.push(
      { id: 'g1', workspaceId: WS_A, memberKey: 'sub-ada', mailboxAccountId: 'mbx-1' },
      { id: 'g2', workspaceId: WS_B, memberKey: 'sub-ada', mailboxAccountId: 'mbx-2' },
      { id: 'g3', workspaceId: WS_A, memberKey: 'sub-grace', mailboxAccountId: 'mbx-1' },
    );
    w.db.tables.agentGrant.push({
      id: 'a1',
      workspaceId: WS_A,
      memberKey: 'sub-ada',
      agentId: 'x',
    });
    await w.removal.remove(WS_A, 'sub-ada');
    expect(w.db.tables.mailboxGrant.map((g) => g.id).sort()).toEqual(['g2', 'g3']);
    expect(w.db.tables.agentGrant).toEqual([]);
  });

  // EOREM-4.
  it('revokes the pending invitations to the person in the same transaction', async () => {
    const w = world();
    w.db.tables.invitation.push(
      { id: 'i1', workspaceId: WS_A, email: 'ADA@example.com', status: 'PENDING' },
      { id: 'i2', workspaceId: WS_B, email: 'ada@example.com', status: 'PENDING' },
      { id: 'i3', workspaceId: WS_A, email: 'grace@example.com', status: 'PENDING' },
    );
    // A refused removal (the last owner) rolls its invitation revoke back.
    const before = w.db.snapshot();
    await expect(
      w.removal.remove(WS_A, 'sub-grace', { protectLastOwner: true }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(w.db.snapshot()).toBe(before);

    await w.removal.remove(WS_A, 'sub-ada');
    expect(w.db.tables.invitation.map((i) => [i.id, i.status])).toEqual([
      ['i1', 'REVOKED'],
      ['i2', 'PENDING'],
      ['i3', 'PENDING'],
    ]);
  });

  it('revokes the unbound token with the last membership', async () => {
    const w = world();
    const c = await credentials(w);
    await w.removal.remove(WS_A, 'sub-ada');
    expect(c.unboundRevoked()).toBe(false);
    await expect(w.pats.resolvePat(c.patB)).resolves.toMatchObject({ id: 'user-ada' });

    const last = await w.removal.remove(WS_B, 'sub-ada');
    expect(last.revoked).toEqual({
      calendar_device_keys: 1,
      approval_sessions: 1,
      // The token minted for workspace B and the unbound one.
      personal_access_tokens: 2,
      refresh_token: 0,
      revocation_pending: 0,
    });
    expect(c.unboundRevoked()).toBe(true);
    await expect(w.pats.resolvePat(c.patB)).resolves.toBeNull();
    expect(w.davis.authenticate('davis-app-b')).toBe(false);
    await expect(w.sessions.resolve(c.sessionB)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('does not count a suspended membership elsewhere as keeping the unbound token', async () => {
    const w = world();
    const c = await credentials(w);
    w.db.tables.membership.find((m) => m.userKey === 'sub-ada' && m.workspaceId === WS_B)!.status =
      'SUSPENDED';
    const result = await w.removal.remove(WS_A, 'sub-ada');
    // Every live token of the person: the two bound ones and the unbound one.
    expect(result.revoked.personal_access_tokens).toBe(3);
    expect(c.unboundRevoked()).toBe(true);
    await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
  });

  it('does not count a REVOKED membership elsewhere as keeping the unbound token', async () => {
    const w = world();
    const c = await credentials(w);
    await w.removal.remove(WS_B, 'sub-ada'); // the row in B stays, REVOKED
    expect(c.unboundRevoked()).toBe(false);
    const result = await w.removal.remove(WS_A, 'sub-ada');
    expect(result.revoked.personal_access_tokens).toBe(2);
    expect(c.unboundRevoked()).toBe(true);
  });

  it('revokes the unbound token at once when this app does not enforce membership', async () => {
    const w = world({ EMAIL_OPS_TENANCY_ENABLED: 'false' });
    const c = await credentials(w);
    const result = await w.removal.remove(WS_A, 'sub-ada');
    expect(result.revoked.personal_access_tokens).toBe(3);
    expect(c.unboundRevoked()).toBe(true);
    await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
    // Still nothing bound to the other workspace is touched.
    expect(w.davis.authenticate('davis-app-b')).toBe(true);
  });

  it('never brings a revoked credential back when the person is added again', async () => {
    const w = world();
    const c = await credentials(w);
    await w.removal.remove(WS_A, 'sub-ada');
    await w.removal.remove(WS_B, 'sub-ada');
    // Added again: the kept rows return to ACTIVE.
    for (const workspaceId of [WS_A, WS_B]) {
      Object.assign(w.db.member('sub-ada', workspaceId)!, { status: 'ACTIVE', revokedAt: null });
    }
    expect(w.davis.authenticate('davis-app-a')).toBe(false);
    await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
    await expect(w.pats.resolvePat(c.patB)).resolves.toBeNull();
    expect(c.unboundRevoked()).toBe(true);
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

  // EOREM-1 changed this contract. It used to be "a no-op for an unknown
  // subject and for a repeat": the row was deleted, so there was nothing left
  // to do. The row now stays, so an unknown subject gets a REVOKED row (their
  // next sign-in must not create a membership the control plane just refused)
  // and a repeat moves the moment forward. No credential is revoked twice.
  it('for an unknown subject and for a repeat: revokes no credential, leaves the REVOKED row', async () => {
    const w = world();
    await credentials(w);
    expect(await w.removal.remove(WS_A, 'sub-nobody')).toEqual({
      removed: false,
      revoked: {
        calendar_device_keys: 0,
        approval_sessions: 0,
        personal_access_tokens: 0,
        refresh_token: 0,
        revocation_pending: 0,
      },
    });
    expect(w.db.member('sub-nobody', WS_A)).toMatchObject({
      role: 'VIEWER',
      status: 'REVOKED',
      isDefault: false,
    });
    expect(w.db.member('sub-nobody', WS_A)!.revokedAt).toBeInstanceOf(Date);
    expect(w.db.member('sub-nobody', WS_B)).toBeUndefined();

    await w.removal.remove(WS_A, 'sub-ada');
    const first = w.db.member('sub-ada', WS_A)!.revokedAt as Date;
    const before = w.db.snapshotIgnoringRevokedMoment();
    const davisCalls = w.davis.revoked.length;
    const repeat = await w.removal.remove(WS_A, 'sub-ada');
    expect(repeat).toEqual({ removed: false, revoked: { ...NOTHING_REVOKED } });
    expect(w.db.snapshotIgnoringRevokedMoment()).toBe(before);
    expect(w.davis.revoked.length).toBe(davisCalls);
    expect(w.db.member('sub-ada', WS_A)!.status).toBe('REVOKED');
    expect((w.db.member('sub-ada', WS_A)!.revokedAt as Date).getTime()).toBeGreaterThanOrEqual(
      first.getTime(),
    );
  });

  it('says what it will revoke before the removal, and nothing after', async () => {
    const w = world();
    await credentials(w);
    await expect(w.removal.plan(WS_A, 'sub-ada')).resolves.toEqual({
      member: true,
      calendar_device_keys: 1,
      approval_sessions: 1,
      personal_access_tokens: 1,
      refresh_token: 0,
    });
    await w.removal.remove(WS_A, 'sub-ada');
    // The REVOKED row is not a member.
    await expect(w.removal.plan(WS_A, 'sub-ada')).resolves.toEqual({
      member: false,
      calendar_device_keys: 0,
      approval_sessions: 0,
      personal_access_tokens: 0,
      refresh_token: 0,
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
      const expected = {
        calendar_device_keys: 1,
        approval_sessions: 1,
        // No active membership anywhere: every live token of the person.
        personal_access_tokens: 3,
        refresh_token: 0,
      };
      await expect(w.removal.plan(WS_A, 'sub-ada')).resolves.toEqual({
        member: false,
        ...expected,
      });

      await expect(w.removal.remove(WS_A, 'sub-ada')).resolves.toEqual({
        removed: false,
        revoked: { ...expected, revocation_pending: 0 },
      });
      expect(w.davis.authenticate('davis-app-a')).toBe(false);
      await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
      // EOREM-1: no row here before, a REVOKED row at the lowest role after.
      expect(w.db.member('sub-ada', WS_A)).toMatchObject({ role: 'VIEWER', status: 'REVOKED' });

      // Another workspace: untouched.
      expect(w.davis.authenticate('davis-app-b')).toBe(true);
      await expect(w.sessions.resolve(c.sessionB)).resolves.toMatchObject({ id: 'user-ada' });
      expect(w.db.member('sub-ada', WS_B)).toBeUndefined();

      // The second call revokes nothing more.
      const before = w.db.snapshotIgnoringRevokedMoment();
      const davisCalls = w.davis.revoked.length;
      await expect(w.removal.remove(WS_A, 'sub-ada')).resolves.toEqual({
        removed: false,
        revoked: { ...NOTHING_REVOKED },
      });
      expect(w.db.snapshotIgnoringRevokedMoment()).toBe(before);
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
        personal_access_tokens: 1,
        refresh_token: 0,
      });
      await expect(w.removal.remove(WS_A, 'sub-ada')).resolves.toEqual({
        removed: false,
        revoked: {
          calendar_device_keys: 1,
          approval_sessions: 1,
          personal_access_tokens: 1,
          refresh_token: 0,
          revocation_pending: 0,
        },
      });
      expect(w.davis.authenticate('davis-app-a')).toBe(false);
      await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
      // The token bound to this workspace is gone; the unbound one and the one
      // bound to the other workspace stay.
      await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
      expect(c.unboundRevoked()).toBe(false);
      await expect(w.pats.resolvePat(c.patB)).resolves.toMatchObject({ id: 'user-ada' });
      expect(w.davis.authenticate('davis-app-b')).toBe(true);
      await expect(w.sessions.resolve(c.sessionB)).resolves.toMatchObject({ id: 'user-ada' });
      expect(w.db.member('sub-ada', WS_B)).toMatchObject({ status: 'ACTIVE' });
    });

    it('tenancy off: the unbound token goes too, the other workspace stays untouched', async () => {
      const w = world({ EMAIL_OPS_TENANCY_ENABLED: 'false' });
      const c = await credentials(w);
      dropRow(w, WS_A);
      const expected = {
        calendar_device_keys: 1,
        approval_sessions: 1,
        personal_access_tokens: 3,
        refresh_token: 0,
      };
      await expect(w.removal.plan(WS_A, 'sub-ada')).resolves.toEqual({
        member: false,
        ...expected,
      });
      await expect(w.removal.remove(WS_A, 'sub-ada')).resolves.toEqual({
        removed: false,
        revoked: { ...expected, revocation_pending: 0 },
      });
      expect(w.davis.authenticate('davis-app-a')).toBe(false);
      await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
      expect(c.unboundRevoked()).toBe(true);
      expect(w.davis.authenticate('davis-app-b')).toBe(true);
      await expect(w.sessions.resolve(c.sessionB)).resolves.toMatchObject({ id: 'user-ada' });

      const before = w.db.snapshotIgnoringRevokedMoment();
      await expect(w.removal.remove(WS_A, 'sub-ada')).resolves.toEqual({
        removed: false,
        revoked: { ...NOTHING_REVOKED },
      });
      expect(w.db.snapshotIgnoringRevokedMoment()).toBe(before);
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
    const before = w.db.snapshot();
    await expect(
      w.removal.remove(WS_A, 'sub-grace', { protectLastOwner: true }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(w.db.snapshot()).toBe(before);
    expect(w.db.member('sub-grace', WS_A)).toMatchObject({ status: 'ACTIVE', role: 'OWNER' });
    await expect(w.removal.remove(WS_A, 'sub-grace')).resolves.toMatchObject({ removed: true });
    expect(w.db.member('sub-grace', WS_A)).toMatchObject({ status: 'REVOKED' });
  });

  it('leaves the last usable owner only; an admin alone is removable', async () => {
    const w = world();
    pushUserRow(w.db, 'sub-solo-admin');
    pushMembership(w.db, WS_B, 'sub-solo-admin', 'ADMIN');

    await expect(
      w.removal.remove(WS_B, 'sub-solo-admin', { protectLastOwner: true }),
    ).resolves.toMatchObject({ removed: true });
    expect(w.db.member('sub-solo-admin', WS_B)).toMatchObject({ status: 'REVOKED', role: 'ADMIN' });
  });

  it('does not protect a last owner whose user account is deactivated', async () => {
    const w = world();
    pushOwner(w.db, WS_B, 'sub-inactive-owner', false);

    await expect(
      w.removal.remove(WS_B, 'sub-inactive-owner', { protectLastOwner: true }),
    ).resolves.toMatchObject({ removed: true });
    expect(w.db.member('sub-inactive-owner', WS_B)).toMatchObject({
      status: 'REVOKED',
      role: 'OWNER',
    });
  });

  it('does not protect a last owner membership with no matching user', async () => {
    const w = world();
    pushMembership(w.db, WS_B, 'sub-no-user-owner', 'OWNER');

    await expect(
      w.removal.remove(WS_B, 'sub-no-user-owner', { protectLastOwner: true }),
    ).resolves.toMatchObject({ removed: true });
    expect(w.db.member('sub-no-user-owner', WS_B)).toMatchObject({
      status: 'REVOKED',
      role: 'OWNER',
    });
  });

  it('protects a usable owner when the only other owner is deactivated', async () => {
    const w = world();
    pushOwner(w.db, WS_B, 'sub-usable-owner');
    pushOwner(w.db, WS_B, 'sub-retired-owner', false);
    const before = w.db.snapshot();

    await expect(
      w.removal.remove(WS_B, 'sub-usable-owner', { protectLastOwner: true }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(w.db.snapshot()).toBe(before);
    expect(w.db.member('sub-usable-owner', WS_B)).toMatchObject({
      status: 'ACTIVE',
      role: 'OWNER',
    });
  });

  it('protects a usable owner when the only other owner has no user row', async () => {
    const w = world();
    pushOwner(w.db, WS_B, 'sub-usable-owner');
    pushMembership(w.db, WS_B, 'sub-orphan-owner', 'OWNER');
    const before = w.db.snapshot();

    await expect(
      w.removal.remove(WS_B, 'sub-usable-owner', { lastOwnerConflict409: true }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(w.db.snapshot()).toBe(before);
    expect(w.db.member('sub-usable-owner', WS_B)).toMatchObject({
      status: 'ACTIVE',
      role: 'OWNER',
    });
  });

  it('stamps a Davis-confirmed key when the locked last-owner re-check refuses', async () => {
    const w = world();
    w.db.tables.calendarDeviceKey = [];
    w.davis.live.clear();
    pushOwner(w.db, WS_B, 'sub-p8-owner');
    pushOwner(w.db, WS_B, 'sub-p8-second');
    seedDeviceKey(w.db, w.davis, WS_B, 'davis-p8', 'user-sub-p8-owner');

    const originalRevoke = w.davis.revokeKey.bind(w.davis);
    w.davis.revokeKey = async (appId: string) => {
      const result = await originalRevoke(appId);
      const second = w.db.tables.user.find((row) => row.keycloakId === 'sub-p8-second')!;
      second.isActive = false;
      return result;
    };

    await expect(
      w.removal.remove(WS_B, 'sub-p8-owner', { lastOwnerConflict409: true }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(w.db.member('sub-p8-owner', WS_B)).toMatchObject({ status: 'ACTIVE', role: 'OWNER' });
    expect(w.db.tables.user.find((row) => row.keycloakId === 'sub-p8-second')!.isActive).toBe(
      false,
    );
    expect(w.davis.authenticate('davis-p8')).toBe(false);
    const key = w.db.tables.calendarDeviceKey.find((row) => row.davisAppId === 'davis-p8')!;
    expect(key.revokedAt).toBeInstanceOf(Date);
  });

  it('a failed stamp after the locked refusal still answers 409 LAST_ADMIN and logs no secret', async () => {
    const w = world();
    w.db.tables.calendarDeviceKey = [];
    w.davis.live.clear();
    pushOwner(w.db, WS_B, 'sub-p8-owner');
    pushOwner(w.db, WS_B, 'sub-p8-second');
    seedDeviceKey(w.db, w.davis, WS_B, 'davis-p8', 'user-sub-p8-owner');

    const originalRevoke = w.davis.revokeKey.bind(w.davis);
    w.davis.revokeKey = async (appId: string) => {
      const result = await originalRevoke(appId);
      w.db.tables.user.find((row) => row.keycloakId === 'sub-p8-second')!.isActive = false;
      return result;
    };
    // The stamp is the only device-key write on the refusal path: make it fail,
    // with a message that must never reach the log.
    const fixtureSecret = randomUUID();
    (w.prisma as any).calendarDeviceKey.updateMany = async () => {
      throw Object.assign(new Error(`connection lost password=${fixtureSecret}`), {
        code: 'P1017',
      });
    };
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const err = await w.removal
        .remove(WS_B, 'sub-p8-owner', { lastOwnerConflict409: true })
        .catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject({ statusCode: 409, code: 'LAST_ADMIN' });
      expect(w.db.member('sub-p8-owner', WS_B)).toMatchObject({ status: 'ACTIVE', role: 'OWNER' });
      expect(w.davis.authenticate('davis-p8')).toBe(false);
      // The stamp did not land; its failure is logged by kind, never by message.
      const key = w.db.tables.calendarDeviceKey.find((row) => row.davisAppId === 'davis-p8')!;
      expect(key.revokedAt).toBeNull();
      const stampLogs = warn.mock.calls.filter(([line]) => String(line).includes('stamp failed'));
      expect(stampLogs).toHaveLength(1);
      expect(String(stampLogs[0][0])).toContain(`workspace=${WS_B} keys=1 error=Error code=P1017`);
      const logged = JSON.stringify(warn.mock.calls);
      // Boolean assertions: even a failing test must not print the fixture secret.
      expect(logged.includes(fixtureSecret)).toBe(false);
      expect(logged.includes('davis-p8')).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('the app’s own member screen uses the same function and rule', async () => {
    const w = world();
    const c = await credentials(w);
    const workspaces = new WorkspacesService(w.prisma, {} as any, w.removal);
    await expect(workspaces.removeMember(WS_A, w.grace as any, 'sub-ada')).resolves.toBe(true);
    expect(w.davis.authenticate('davis-app-a')).toBe(false);
    await expect(w.sessions.resolve(c.sessionA)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(w.davis.authenticate('davis-app-b')).toBe(true);
    await expect(w.pats.resolvePat(c.pat)).resolves.toBeNull();
    await expect(w.pats.resolvePat(c.patB)).resolves.toMatchObject({ id: 'user-ada' });
    expect(c.unboundRevoked()).toBe(false);
    // A second DELETE answers "no such member" (the controller's 404), and the
    // confirm step no longer finds one either.
    await expect(workspaces.removeMember(WS_A, w.grace as any, 'sub-ada')).resolves.toBe(false);
    await expect(workspaces.removalPlan(WS_A, w.grace as any, 'sub-ada')).resolves.toBeNull();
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

describe('member removal Keycloak refresh-token revocation', () => {
  let previousKey: string | undefined;
  let fetchStub: jest.SpyInstance;
  let logs: jest.SpyInstance[];
  const fixtureToken = randomUUID();
  const fixtureClientSecret = randomUUID();
  const previousStamp = new Date('2025-01-01T00:00:00Z');

  beforeEach(() => {
    previousKey = process.env.CONNECTED_ACCOUNT_ENC_KEY;
    process.env.CONNECTED_ACCOUNT_ENC_KEY = Buffer.alloc(32, 7).toString('base64');
    fetchStub = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    logs = (['warn', 'error', 'log', 'debug', 'verbose'] as const).map((method) =>
      jest.spyOn(Logger.prototype, method).mockImplementation(() => undefined),
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (previousKey === undefined) delete process.env.CONNECTED_ACCOUNT_ENC_KEY;
    else process.env.CONNECTED_ACCOUNT_ENC_KEY = previousKey;
  });

  function storedWorld() {
    const w = world({
      KEYCLOAK_URL: 'https://identity.example.com',
      KEYCLOAK_REALM: 'fixture',
      KEYCLOAK_CLIENT_ID: 'fixture-broker',
      KEYCLOAK_CLIENT_SECRET: fixtureClientSecret,
      KEYCLOAK_TIMEOUT_MS: '60000',
      EMAIL_OPS_TENANCY_ENABLED: 'true',
    });
    const user = w.db.tables.user.find((row) => row.id === w.ada.id)!;
    user.kcRefreshTokenEnc = encrypt({ refresh_token: fixtureToken });
    user.kcRefreshUpdatedAt = previousStamp;
    return { ...w, user };
  }

  function expectNoSecrets(result: unknown, ...secrets: string[]) {
    const output = JSON.stringify([result, ...logs.map((log) => log.mock.calls)]);
    for (const secret of [fixtureToken, fixtureClientSecret, ...secrets]) {
      // Boolean assertions prevent even a failing test from printing credentials.
      expect(output.includes(secret)).toBe(false);
    }
  }

  it('plans one per-user token, clears it atomically, and revokes once after commit', async () => {
    const w = storedWorld();
    const encrypted = w.user.kcRefreshTokenEnc;
    const before = w.db.snapshot();
    expect((await w.removal.plan(WS_A, 'sub-ada')).refresh_token).toBe(1);
    expect(w.db.snapshot() === before).toBe(true);
    expect(fetchStub).not.toHaveBeenCalled();
    fetchStub.mockImplementation(async (url: string, init: RequestInit) => {
      expect(w.db.activeTransactions).toBe(0);
      expect(w.user.kcRefreshTokenEnc === null).toBe(true);
      expect(w.user.kcRefreshUpdatedAt > previousStamp).toBe(true);
      // Committed before the realm call: the row is REVOKED (kept, EOREM-1).
      expect(w.db.member('sub-ada', WS_A)).toMatchObject({ status: 'REVOKED' });
      expect(url).toBe(
        'https://identity.example.com/realms/fixture/protocol/openid-connect/revoke',
      );
      expect(init.method).toBe('POST');
      expect(init.redirect).toBe('manual');
      expect(init.headers).toEqual({ 'Content-Type': 'application/x-www-form-urlencoded' });
      const body = init.body as URLSearchParams;
      expect(body.get('token') === fixtureToken).toBe(true);
      expect(body.get('client_secret') === fixtureClientSecret).toBe(true);
      expect(body.get('client_id')).toBe('fixture-broker');
      expect(body.get('token_type_hint')).toBe('refresh_token');
      return new Response(null, { status: 204 });
    });
    const result = await w.removal.remove(WS_A, 'sub-ada');
    expect(result).toMatchObject({
      removed: true,
      revoked: { refresh_token: 1, revocation_pending: 0 },
    });
    expect(fetchStub.mock.calls.length).toBe(1);
    expect(w.db.member('sub-ada', WS_B)).toMatchObject({ status: 'ACTIVE' });
    expect((await w.removal.plan(WS_B, 'sub-ada')).refresh_token).toBe(0);
    await w.removal.remove(WS_B, 'sub-ada');
    expect(fetchStub.mock.calls.length).toBe(1);
    expectNoSecrets(result, encrypted);
  });

  it.each([302, 400, 503])(
    'keeps removal committed and reports pending on HTTP %i',
    async (status) => {
      const w = storedWorld();
      const encrypted = w.user.kcRefreshTokenEnc;
      fetchStub.mockResolvedValue(new Response(fixtureToken, { status }));
      const result = await w.removal.remove(WS_A, 'sub-ada');
      expect(result).toMatchObject({
        removed: true,
        revoked: { refresh_token: 1, revocation_pending: 1 },
      });
      expect(w.user.kcRefreshTokenEnc === null).toBe(true);
      expect(fetchStub.mock.calls.length).toBe(1);
      expect(logs[0].mock.calls).toEqual([
        [`Keycloak revocation pending: user=user-ada status=${status}`],
      ]);
      expectNoSecrets(result, encrypted);
    },
  );

  it('does not log a network exception or undo removal', async () => {
    const w = storedWorld();
    const encrypted = w.user.kcRefreshTokenEnc;
    fetchStub.mockRejectedValue(new Error(fixtureToken));
    const result = await w.removal.remove(WS_A, 'sub-ada');
    expect(result).toMatchObject({ removed: true, revoked: { revocation_pending: 1 } });
    expect(w.user.kcRefreshTokenEnc === null).toBe(true);
    expect(logs[0].mock.calls).toEqual([['Keycloak revocation pending: user=user-ada status=0']]);
    expectNoSecrets(result, encrypted);
  });

  it('aborts at five seconds regardless of the refresh timeout setting', async () => {
    jest.useFakeTimers();
    const w = storedWorld();
    const encrypted = w.user.kcRefreshTokenEnc;
    let signal: AbortSignal | undefined;
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    fetchStub.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          signal = init.signal!;
          signal.addEventListener('abort', () => reject(new Error(fixtureToken)), { once: true });
          started();
        }),
    );
    const pending = w.removal.remove(WS_A, 'sub-ada');
    await requestStarted;
    await jest.advanceTimersByTimeAsync(4999);
    expect(signal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(signal?.aborted).toBe(true);
    expect(result).toMatchObject({ removed: true, revoked: { revocation_pending: 1 } });
    expectNoSecrets(result, encrypted);
  });

  it('re-reads a rotated token once inside the transaction and clears and revokes it', async () => {
    const w = storedWorld();
    const encrypted = w.user.kcRefreshTokenEnc;
    const newerToken = randomUUID();
    const newer = encrypt({ refresh_token: newerToken });
    const newerStamp = new Date(previousStamp.getTime() + 1000);
    const findUnique = w.prisma.user.findUnique.bind(w.prisma.user);
    const reread = jest.spyOn(w.prisma.user, 'findUnique').mockImplementation((args: any) => {
      expect(w.db.activeTransactions).toBe(1);
      return findUnique(args);
    });
    const updateMany = w.prisma.user.updateMany.bind(w.prisma.user);
    const clear = jest.spyOn(w.prisma.user, 'updateMany').mockImplementationOnce((args: any) => {
      expect(w.db.activeTransactions).toBe(1);
      w.user.kcRefreshTokenEnc = newer;
      w.user.kcRefreshUpdatedAt = newerStamp;
      return updateMany(args);
    });
    fetchStub.mockImplementation(async (_url: string, init: RequestInit) => {
      expect(w.db.activeTransactions).toBe(0);
      expect(w.user.kcRefreshTokenEnc === null).toBe(true);
      expect((init.body as URLSearchParams).get('token') === newerToken).toBe(true);
      return new Response(null, { status: 204 });
    });
    const result = await w.removal.remove(WS_A, 'sub-ada');
    expect(w.user.kcRefreshTokenEnc === null).toBe(true);
    expect(w.user.kcRefreshUpdatedAt > newerStamp).toBe(true);
    expect(result).toMatchObject({
      removed: true,
      revoked: { refresh_token: 1, revocation_pending: 0 },
    });
    expect(reread.mock.calls.length).toBe(1);
    expect(clear.mock.calls.length).toBe(2);
    expect(fetchStub.mock.calls.length).toBe(1);
    expect(logs[0].mock.calls.length).toBe(0);
    expectNoSecrets(result, encrypted, newer, newerToken);
  });

  it('reports pending after two lost clear races without revoking either stale token', async () => {
    const w = storedWorld();
    const encrypted = w.user.kcRefreshTokenEnc;
    const rotatedTokens = [randomUUID(), randomUUID()];
    const rotated = rotatedTokens.map((token) => encrypt({ refresh_token: token }));
    const reread = jest.spyOn(w.prisma.user, 'findUnique');
    const updateMany = w.prisma.user.updateMany.bind(w.prisma.user);
    let rotations = 0;
    const clear = jest.spyOn(w.prisma.user, 'updateMany').mockImplementation((args: any) => {
      expect(w.db.activeTransactions).toBe(1);
      w.user.kcRefreshTokenEnc = rotated[rotations];
      rotations += 1;
      w.user.kcRefreshUpdatedAt = new Date(previousStamp.getTime() + rotations * 1000);
      return updateMany(args);
    });
    const result = await w.removal.remove(WS_A, 'sub-ada');
    expect(result).toMatchObject({
      removed: true,
      revoked: { refresh_token: 0, revocation_pending: 1 },
    });
    expect(w.user.kcRefreshTokenEnc === rotated[1]).toBe(true);
    expect(w.user.kcRefreshUpdatedAt).toEqual(new Date(previousStamp.getTime() + 2000));
    expect(w.db.member('sub-ada', WS_A)).toMatchObject({ status: 'REVOKED' });
    expect(reread.mock.calls.length).toBe(1);
    expect(clear.mock.calls.length).toBe(2);
    expect(fetchStub.mock.calls.length).toBe(0);
    expect(logs[0].mock.calls).toEqual([['Keycloak revocation pending: user=user-ada status=0']]);
    expectNoSecrets(result, encrypted, ...rotated, ...rotatedTokens);
  });

  it('makes no revoke call when there is no stored token', async () => {
    const w = world();
    const result = await w.removal.remove(WS_A, 'sub-ada');
    expect(result.revoked.refresh_token).toBe(0);
    expect(result.revoked.revocation_pending).toBe(0);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  // The membership write is no longer a delete (EOREM-1): fail the REVOKED write.
  it('rolls back the clear and does not revoke when the membership write fails', async () => {
    const w = storedWorld();
    const before = w.db.snapshot();
    w.db.failRevokedWrite = new Error('fixture rollback');
    await expect(w.removal.remove(WS_A, 'sub-ada')).rejects.toThrow('fixture rollback');
    expect(w.db.snapshot() === before).toBe(true);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('reports pending without leaking malformed ciphertext', async () => {
    const w = storedWorld();
    w.user.kcRefreshTokenEnc = 'fixture-malformed-ciphertext';
    const result = await w.removal.remove(WS_A, 'sub-ada');
    expect(result).toMatchObject({
      removed: true,
      revoked: { refresh_token: 1, revocation_pending: 1 },
    });
    expect(w.user.kcRefreshTokenEnc === null).toBe(true);
    expect(fetchStub).not.toHaveBeenCalled();
    expectNoSecrets(result, 'fixture-malformed-ciphertext');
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
      personal_access_tokens: 1,
      refresh_token: 0,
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
  [
    'POST',
    `/${WS_A}/members`,
    { subject: 'sub-ada', role: 'member', eventAt: '2026-01-01T00:00:00Z' },
  ],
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
      { provide: KeycloakBrokerService, useValue: w.broker },
      WorkspaceProvisioningService,
      MemberRemovalService,
      MemberAddService,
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
      'POST :workspaceId/members',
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

  // EOREM-3: the workspace POST carries an `owner`; it must never bring a
  // removed owner back. It cannot: the owner is validated and dropped, and
  // this route writes no membership at all.
  it('POST with a removed owner never reinstates them (the route writes no membership)', async () => {
    const { w } = started;
    await w.removal.remove(WS_A, 'sub-grace');
    const before = JSON.stringify(w.db.tables.membership);
    const replay = await started.call('POST', '', {
      org_id: ORG,
      owner: { subject: 'sub-grace', email: 'grace@example.com' },
    });
    expect(replay).toMatchObject({ status: 201, body: { workspace_id: WS_A } });
    const fresh = await started.call('POST', '', {
      ...CONTRACT_BODY,
      owner: { subject: 'sub-grace', email: 'grace@example.com' },
    });
    expect(fresh.status).toBe(201);
    expect(JSON.stringify(w.db.tables.membership)).toBe(before);
    expect(w.db.member('sub-grace', WS_A)).toMatchObject({ status: 'REVOKED' });
    expect(w.db.member('sub-grace', fresh.body.workspace_id)).toBeUndefined();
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
    expect(started.w.db.member('sub-ada', WS_A)).toMatchObject({ status: 'REVOKED' });

    // A repeat revokes nothing more; only the REVOKED moment may move forward.
    const before = started.w.db.snapshotIgnoringRevokedMoment();
    expect((await started.call('DELETE', `/${WS_A}/members/sub-ada`)).status).toBe(204);
    expect(started.w.db.snapshotIgnoringRevokedMoment()).toBe(before);
    // An unknown subject: 204, no credential touched, and a REVOKED row so
    // that their first sign-in cannot create the membership (EOREM-1).
    const rows = started.w.db.tables.membership.length;
    expect((await started.call('DELETE', `/${WS_A}/members/sub-nobody`)).status).toBe(204);
    expect(started.w.db.tables.membership.length).toBe(rows + 1);
    expect(started.w.db.member('sub-nobody', WS_A)).toMatchObject({
      role: 'VIEWER',
      status: 'REVOKED',
    });
    started.w.db.tables.membership = started.w.db.tables.membership.filter(
      (m) => m.userKey !== 'sub-nobody',
    );
    expect(started.w.db.snapshotIgnoringRevokedMoment()).toBe(before);
    expect((await started.call('DELETE', '/ws-unknown/members/sub-ada')).status).toBe(404);
  });

  // C11: an orphaned workspace answers 409 with code LAST_ADMIN, and nothing
  // moves. In this world sub-grace is the only active OWNER of WS_A, and the
  // Davis key below belongs to GRACE, so a revoked key cannot hide behind a
  // key owned by someone else.
  it('DELETE member: the sole active owner is a 409 with code LAST_ADMIN and state unchanged', async () => {
    const { w } = started;
    seedDeviceKey(w.db, w.davis, WS_A, 'davis-app-grace', 'user-grace');
    const before = w.db.snapshot();
    const res = await started.call('DELETE', `/${WS_A}/members/sub-grace`);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      statusCode: 409,
      code: 'LAST_ADMIN',
      message: 'An organization must keep at least one active owner.',
    });
    expect(w.db.snapshot()).toBe(before);
    expect(w.db.member('sub-grace', WS_A)).toMatchObject({ role: 'OWNER', status: 'ACTIVE' });
    expect(w.davis.authenticate('davis-app-grace')).toBe(true);
    // A repeat is the same refusal, never a quiet 204.
    expect(await started.call('DELETE', `/${WS_A}/members/sub-grace`)).toMatchObject({
      status: 409,
      body: {
        statusCode: 409,
        code: 'LAST_ADMIN',
        message: 'An organization must keep at least one active owner.',
      },
    });
    // Leave the world exactly as the tests after this one seeded it.
    w.davis.live.delete('davis-app-grace');
    w.db.tables.calendarDeviceKey = w.db.tables.calendarDeviceKey.filter(
      (k) => k.id !== 'key-davis-app-grace',
    );
  });

  // Review fix 1: the last-owner refusal happens before the Davis revoke, so
  // a refused DELETE revokes nothing anywhere and the owner's own key lives.
  it('DELETE member: the last-owner refusal performs no Davis revoke at all', async () => {
    const { w } = started;
    seedDeviceKey(w.db, w.davis, WS_A, 'davis-app-grace', 'user-grace');
    const revokedCalls = w.davis.revoked.length;
    const res = await started.call('DELETE', `/${WS_A}/members/sub-grace`);
    expect(res.status).toBe(409);
    expect(w.davis.revoked.length).toBe(revokedCalls);
    expect(w.davis.authenticate('davis-app-grace')).toBe(true);
    expect(
      w.db.tables.calendarDeviceKey.find((k) => k.id === 'key-davis-app-grace')?.revokedAt,
    ).toBeNull();
    // Leave the world exactly as the tests after this one seeded it.
    w.davis.live.delete('davis-app-grace');
    w.db.tables.calendarDeviceKey = w.db.tables.calendarDeviceKey.filter(
      (k) => k.id !== 'key-davis-app-grace',
    );
  });

  it('DELETE member: an owner goes when another active owner remains', async () => {
    const { w } = started;
    pushOwner(w.db, WS_A, 'sub-harbor-owner');
    const removed = await started.call('DELETE', `/${WS_A}/members/sub-grace`);
    expect(removed.status).toBe(204);
    expect(w.db.member('sub-grace', WS_A)).toMatchObject({
      role: 'OWNER',
      status: 'REVOKED',
      isDefault: false,
    });
    expect(w.db.member('sub-grace', WS_A)!.revokedAt).toBeInstanceOf(Date);
    expect(w.db.member('sub-harbor-owner', WS_A)).toMatchObject({
      role: 'OWNER',
      status: 'ACTIVE',
    });
    expect(w.db.member('sub-ada', WS_A)).toMatchObject({ status: 'ACTIVE' });
    expect(w.db.member('sub-ada', WS_B)).toMatchObject({ status: 'ACTIVE' });
    expect(w.davis.authenticate('davis-app-a')).toBe(true);
  });

  it('DELETE member: an optional eventAt stamps the later of it and now', async () => {
    const { w } = started;
    const stamp = (key: string) => (w.db.member(key, WS_A)!.revokedAt as Date).getTime();

    // No body, an empty body, a null eventAt: "now".
    for (const body of [undefined, {}, { eventAt: null }]) {
      const startedAt = Date.now();
      expect((await started.call('DELETE', `/${WS_A}/members/sub-ada`, body)).status).toBe(204);
      expect(stamp('sub-ada')).toBeGreaterThanOrEqual(startedAt);
    }
    // An old eventAt never moves the moment back.
    const current = stamp('sub-ada');
    const old = await started.call('DELETE', `/${WS_A}/members/sub-ada`, {
      eventAt: '2020-01-01T00:00:00Z',
    });
    expect(old.status).toBe(204);
    expect(stamp('sub-ada')).toBeGreaterThanOrEqual(current);
    // One ahead of the clock (within five seconds: clock skew) is kept as given.
    const ahead = new Date(Date.now() + 3_000).toISOString();
    expect(
      (await started.call('DELETE', `/${WS_A}/members/sub-ada`, { eventAt: ahead })).status,
    ).toBe(204);
    expect(stamp('sub-ada')).toBe(new Date(ahead).getTime());
    // A field this app does not know never turns a removal into a 400. Grace
    // is the only active OWNER; C11 would refuse her removal, so give the
    // workspace a second owner first.
    pushOwner(w.db, WS_A, 'sub-harbor-owner');
    const withExtra = await started.call('DELETE', `/${WS_A}/members/sub-grace`, {
      eventAt: new Date().toISOString().replace('Z', '+00:00'),
      email: 'grace@example.com',
      reason: 'offboarded',
    });
    expect(withExtra.status).toBe(204);
    expect(w.db.member('sub-grace', WS_A)).toMatchObject({ status: 'REVOKED' });
  });

  it.each([
    ['a date without a time', '2026-11-28'],
    ['a time without a zone', '2026-11-28T10:00:00'],
    ['a loose date string', '11/28/2026 10:00'],
    ['a number', 1795000000000],
    ['a digit string', '2'],
    ['an impossible day', '2026-02-31T00:00:00Z'],
    ['an impossible offset', '2026-11-28T10:00:00+99:99'],
    ['an empty string', ''],
    // Far-future margins: this table is built at collection time, so a margin
    // of seconds (or minutes) can be gone before the case runs on a slow CI
    // runner, and the removal would answer 204 instead of the 400 asserted.
    ['more than five seconds ahead', new Date(Date.now() + 60 * 60_000).toISOString()],
    ['minutes ahead', new Date(Date.now() + 10 * 60_000).toISOString()],
  ])('DELETE member: eventAt as %s is a 400 and removes nobody', async (_label, eventAt) => {
    const before = started.w.db.snapshot();
    const res = await started.call('DELETE', `/${WS_A}/members/sub-ada`, { eventAt });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('eventAt');
    expect(started.w.db.snapshot()).toBe(before);
    expect(started.w.db.member('sub-ada', WS_A)).toMatchObject({ status: 'ACTIVE' });
  });

  it('DELETE member: a body that is not a JSON object is a 400', async () => {
    const before = started.w.db.snapshot();
    expect((await started.call('DELETE', `/${WS_A}/members/sub-ada`, [])).status).toBe(400);
    expect(started.w.db.snapshot()).toBe(before);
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
    expect(w.db.member('sub-ada', WS_A)).toMatchObject({ status: 'REVOKED' });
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
