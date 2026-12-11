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
import { MailController } from './mail.controller';
import { EmailService } from '../email/email.service';
import { TEST_DATABASE_URL } from '../../test/test-db';

/**
 * EO-ROLE-FLOOR-1 (the mail door, end-to-end): a VIEWER is read-only on mail.
 *
 * Real HTTP + real JwtAuthGuard + real WorkspaceMembershipGuard against the
 * verify DB (users + memberships), with the EmailService faked so a WRITE that
 * reached the handler would be loud (call counter) AND provably absent from
 * the DB (zero emailMessage rows in the workspace). A MEMBER composing to a
 * SHARED mailbox in scope still gets 201 — the send-as / mailbox-scope rules
 * are untouched by this change.
 *
 * Fictional data only (example.test).
 */
const DB_URL = TEST_DATABASE_URL;

describe('EO-ROLE-FLOOR-1 mail door: viewers are read-only (integration)', () => {
  let prisma: PrismaService;
  let app: INestApplication;
  let origin: string;
  let auth: AuthService;
  const ws = randomUUID();
  const tag = randomUUID().slice(0, 8);
  let viewer: any;
  let member: any;
  const mailboxId = 'mb-shared-1';
  const calls: Record<string, number> = {};
  const bump = (k: string) => {
    calls[k] = (calls[k] ?? 0) + 1;
  };
  const prev = { db: process.env.DATABASE_URL, admin: process.env.ADMIN_DATABASE_URL };

  const emailFake = {
    composeEmail: jest.fn(async () => {
      bump('composeEmail');
      return { id: 'msg-1', status: 'sent', mode: 'send' };
    }),
    saveOrUpdateDraft: jest.fn(async () => {
      bump('saveOrUpdateDraft');
      return { draft_id: 'd-1', updated: false };
    }),
    setThreadReadState: jest.fn(async () => {
      bump('setThreadReadState');
      return { thread_id: 't1', read: true, updated: true };
    }),
    listMailboxInboxPage: jest.fn(async () => {
      bump('listMailboxInboxPage');
      return {
      threads: [],
      nextPageToken: null,
      hasMore: false,
      pagingMode: 'offset',
      searchSupported: true,
      reason: null,
      status: 'ok',
      liveUnavailable: false,
      };
    }),
  } as unknown as EmailService;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: ws, slug: `role-floor-${tag}`, displayName: 'Role-floor test workspace' },
    });
    viewer = await prisma.user.create({
      data: {
        id: randomUUID(),
        email: `viewer-${tag}@role-floor.test`,
        username: `viewer-${tag}`,
        keycloakId: randomUUID(),
      },
    });
    member = await prisma.user.create({
      data: {
        id: randomUUID(),
        email: `member-${tag}@role-floor.test`,
        username: `member-${tag}`,
        keycloakId: randomUUID(),
      },
    });
    await prisma.membership.createMany({
      data: [
        { userKey: viewer.keycloakId, workspaceId: ws, role: WorkspaceRole.VIEWER, status: MembershipStatus.ACTIVE },
        { userKey: member.keycloakId, workspaceId: ws, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE },
      ],
    });
    const config = new ConfigService({ JWT_SECRET: 'role-floor-tests-only', EMAIL_OPS_TENANCY_ENABLED: 'true' });
    auth = new AuthService(new JwtService({ secret: 'role-floor-tests-only' }), prisma);
    const mod = await Test.createTestingModule({
      controllers: [MailController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: MembershipService, useValue: new MembershipService(prisma, config) },
        { provide: PatService, useValue: new PatService(prisma) },
        { provide: EmailService, useValue: emailFake },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    if (prisma) {
      await prisma.emailMessage.deleteMany({ where: { workspaceId: ws } });
      await prisma.membership.deleteMany({ where: { workspaceId: ws } });
      await prisma.workspace.deleteMany({ where: { id: ws } });
      await prisma.user.deleteMany({ where: { id: { in: [viewer?.id, member?.id] } } });
      await prisma.$disconnect();
    }
    for (const [name, value] of Object.entries({ DATABASE_URL: prev.db, ADMIN_DATABASE_URL: prev.admin })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  // EO-ROLE-FLOOR-1 send-back B5: fresh counter per case, so the MEMBER
  // compose assertion is independent of the VIEWER cases (a removed decorator
  // turns the VIEWER tests red on their OWN counter, and never skews this one).
  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(calls)) delete calls[k];
  });

  async function call(user: any, method: string, path: string, body?: unknown) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    return fetch(origin + `/workspaces/${ws}/mail/${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  it('VIEWER POST compose = 403 (fixed message), no compose call, no message row', async () => {
    const res = await call(viewer, 'POST', `${mailboxId}/compose`, {
      to_address: 'someone@example.test',
      subject: 'viewer tries to send',
      body: 'b',
    });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    expect(calls['composeEmail']).toBeUndefined();
    expect(await prisma.emailMessage.count({ where: { workspaceId: ws } })).toBe(0);
  });

  it('VIEWER POST drafts = 403 before the draft service is touched', async () => {
    const res = await call(viewer, 'POST', `${mailboxId}/drafts`, {
      to_address: 'someone@example.test',
      subject: 'viewer tries to draft',
      body: 'b',
    });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    expect(calls['saveOrUpdateDraft']).toBeUndefined();
  });

  it('VIEWER PUT read = 403 before the read-state service is touched', async () => {
    const res = await call(viewer, 'PUT', `${mailboxId}/threads/t-1/read`, { read: true });
    expect(res.status).toBe(403);
    expect(calls['setThreadReadState']).toBeUndefined();
  });

  it('VIEWER GET threads = 200 (reads stay open)', async () => {
    const res = await call(viewer, 'GET', `${mailboxId}/threads`);
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out).toMatchObject({ threads: [], count: 0, status: 'ok' });
    expect(calls['listMailboxInboxPage']).toBe(1);
  });

  it('MEMBER POST compose to the SHARED mailbox in scope = 201 (unchanged path)', async () => {
    const res = await call(member, 'POST', `${mailboxId}/compose`, {
      to_address: 'someone@example.test',
      subject: 'member sends',
      body: 'b',
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: 'msg-1', status: 'sent' });
    expect(calls['composeEmail']).toBe(1);
  });
});
