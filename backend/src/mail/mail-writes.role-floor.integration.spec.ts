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
import { SchedulingController } from '../scheduling/scheduling.controller';
import { SchedulingService } from '../scheduling/scheduling.service';
import { MailRulesController } from '../mail-rules/mail-rules.controller';
import { MailRulesService } from '../mail-rules/mail-rules.service';
import { MailTriageController } from '../mail-triage/mail-triage.controller';
import { SenderPolicyService } from '../mail-triage/sender-policy.service';
import { TrustedCorrespondentsController } from '../trusted-correspondents/trusted-correspondents.controller';
import { TrustedCorrespondentsService } from '../trusted-correspondents/trusted-correspondents.service';
import { EmailService } from '../email/email.service';
import { TEST_DATABASE_URL } from '../../test/test-db';

/**
 * EO-ROLE-FLOOR-TESTS-1 (T2): every MEMBER role floor commit c3c517e added to
 * the mail surface gets its own VIEWER-403 / MEMBER-not-403 row.
 *
 * mail.role-floor.integration.spec.ts mounts MailController only and covers
 * compose / drafts-create / thread-read (plus folder GET reads). This sibling
 * mounts the OTHER FOUR controllers (Scheduling, MailRules, MailTriage,
 * TrustedCorrespondents) together with MailController and table-pins the
 * remaining 22 @RequireWorkspaceRole(WorkspaceRole.MEMBER) routes: a VIEWER
 * gets the fixed floor 403 BEFORE any service method runs (call counter), and
 * a MEMBER passes the gate (the success status below; the upload route has no
 * multipart file in this spec, so passing the gate shows as the handler's own
 * 400 "field file is required", never 403).
 *
 * Real HTTP + real JwtAuthGuard + real WorkspaceMembershipGuard against the
 * verify DB (users + memberships); every service is a call-counting fake, so
 * nothing here reaches a mail engine or writes a row. Fictional data only.
 */
const DB_URL = TEST_DATABASE_URL;
const MB = 'mb-shared-1';
const HOUR_AHEAD = new Date(Date.now() + 3_600_000).toISOString();
const COMPOSE_BODY = { to_address: 'someone@example.test', subject: 's', body: 'b' };

type FloorRow = {
  /** Route identity: METHOD + path under /workspaces/:workspaceId (PR body). */
  route: string;
  method: string;
  path: string;
  body?: unknown;
  /** Fake service method the MEMBER call must reach exactly once. */
  serviceCall: string;
  /** Status a MEMBER gets AFTER passing the floor (floor removed => same). */
  memberStatus: number;
};

const ROWS: FloorRow[] = [
  // scheduling.controller.ts:94,117,140,161
  { route: 'PUT /mail/:mailboxId/threads/:threadId/snooze', method: 'PUT', path: `mail/${MB}/threads/t-1/snooze`, body: { until: HOUR_AHEAD }, serviceCall: 'scheduling.snoozeThread', memberStatus: 200 },
  { route: 'DELETE /mail/:mailboxId/threads/:threadId/snooze', method: 'DELETE', path: `mail/${MB}/threads/t-1/snooze`, serviceCall: 'scheduling.unsnoozeThread', memberStatus: 200 },
  { route: 'POST /mail/:mailboxId/scheduled-sends', method: 'POST', path: `mail/${MB}/scheduled-sends`, body: { to_address: 'someone@example.test', send_at: HOUR_AHEAD }, serviceCall: 'scheduling.scheduleSend', memberStatus: 201 },
  { route: 'DELETE /mail/:mailboxId/scheduled-sends/:id', method: 'DELETE', path: `mail/${MB}/scheduled-sends/s-1`, serviceCall: 'scheduling.cancelScheduledSend', memberStatus: 200 },
  // mail-rules.controller.ts:72,92,120
  { route: 'POST /mailboxes/:mailboxId/rules', method: 'POST', path: `mailboxes/${MB}/rules`, body: { name: 'r', match: {}, actions: [] }, serviceCall: 'rules.create', memberStatus: 201 },
  { route: 'PATCH /mailboxes/:mailboxId/rules/:ruleId', method: 'PATCH', path: `mailboxes/${MB}/rules/r-1`, body: { enabled: false }, serviceCall: 'rules.update', memberStatus: 200 },
  { route: 'DELETE /mailboxes/:mailboxId/rules/:ruleId', method: 'DELETE', path: `mailboxes/${MB}/rules/r-1`, serviceCall: 'rules.remove', memberStatus: 200 },
  // mail-triage.controller.ts:71,113,130
  { route: 'PUT /mail/threads/:threadId/disposition', method: 'PUT', path: 'mail/threads/t-1/disposition', body: { disposition: 'ARCHIVE' }, serviceCall: 'email.applyThreadDisposition', memberStatus: 200 },
  { route: 'POST /mail/sender-policies', method: 'POST', path: 'mail/sender-policies', body: { scope: 'ADDRESS', pattern: 'spam@example.test', kind: 'BLOCK' }, serviceCall: 'senderPolicy.set', memberStatus: 201 },
  { route: 'DELETE /mail/sender-policies/:id', method: 'DELETE', path: 'mail/sender-policies/sp-1', serviceCall: 'senderPolicy.remove', memberStatus: 200 },
  // trusted-correspondents.controller.ts:63,79
  { route: 'POST /trusted-correspondents', method: 'POST', path: 'trusted-correspondents', body: { address: 'jane@example.test' }, serviceCall: 'trusted.add', memberStatus: 201 },
  { route: 'DELETE /trusted-correspondents/:rowId', method: 'DELETE', path: 'trusted-correspondents/tc-1', serviceCall: 'trusted.remove', memberStatus: 200 },
  // mail.controller.ts:308,461,489,512,558,618,643,746,846,884
  { route: 'POST /mail/threads/bulk', method: 'POST', path: 'mail/threads/bulk', body: { action: 'archive', thread_ids: ['t-1'] }, serviceCall: 'email.applyThreadDisposition', memberStatus: 201 },
  { route: 'PUT /mail/:mailboxId/threads/:threadId/move', method: 'PUT', path: `mail/${MB}/threads/t-1/move`, body: { folder_id: 'f-1' }, serviceCall: 'email.moveThreadToCustomFolder', memberStatus: 200 },
  { route: 'PATCH /mail/:mailboxId/threads/:threadId/flags', method: 'PATCH', path: `mail/${MB}/threads/t-1/flags`, body: { flagged: true }, serviceCall: 'email.setThreadFlagState', memberStatus: 200 },
  { route: 'POST /mail/:mailboxId/folders/:folder/empty', method: 'POST', path: `mail/${MB}/folders/trash/empty`, body: { confirm: true }, serviceCall: 'email.emptyMailboxFolder', memberStatus: 201 },
  { route: 'POST /mail/:mailboxId/folders', method: 'POST', path: `mail/${MB}/folders`, body: { name: 'New folder' }, serviceCall: 'email.createMailboxFolder', memberStatus: 201 },
  { route: 'PATCH /mail/:mailboxId/folders/:folderId', method: 'PATCH', path: `mail/${MB}/folders/f-1`, body: { name: 'Renamed' }, serviceCall: 'email.renameMailboxFolder', memberStatus: 200 },
  { route: 'DELETE /mail/:mailboxId/folders/:folderId', method: 'DELETE', path: `mail/${MB}/folders/f-1`, serviceCall: 'email.deleteMailboxFolder', memberStatus: 200 },
  // No multipart file is sent, so passing the floor lands on the handler's own
  // 400 (field `file` required). A VIEWER stops at the 403 and never gets there.
  { route: 'POST /mail/:mailboxId/attachments', method: 'POST', path: `mail/${MB}/attachments`, body: {}, serviceCall: 'email.uploadAttachment', memberStatus: 400 },
  { route: 'PUT /mail/:mailboxId/drafts/:draftId', method: 'PUT', path: `mail/${MB}/drafts/d-1`, body: COMPOSE_BODY, serviceCall: 'email.saveOrUpdateDraft', memberStatus: 200 },
  { route: 'DELETE /mail/:mailboxId/drafts/:draftId', method: 'DELETE', path: `mail/${MB}/drafts/d-1`, serviceCall: 'email.deleteDraft', memberStatus: 200 },
];

describe('EO-ROLE-FLOOR-TESTS-1 T2: 22 MEMBER-floored mail routes, VIEWER 403 / MEMBER passes (integration)', () => {
  let prisma: PrismaService;
  let app: INestApplication;
  let origin: string;
  let auth: AuthService;
  const ws = randomUUID();
  const tag = randomUUID().slice(0, 8);
  let viewer: any;
  let member: any;
  const calls: Record<string, number> = {};
  const bump = (k: string) => {
    calls[k] = (calls[k] ?? 0) + 1;
  };
  const prev = { db: process.env.DATABASE_URL, admin: process.env.ADMIN_DATABASE_URL };

  // Call-counting fakes: a write that reaches a service is loud (counter),
  // and the VIEWER rows prove it never does.
  const ok = (key: string, value: unknown) =>
    jest.fn(async () => {
      bump(key);
      return value;
    });
  const emailFake = {
    applyThreadDisposition: ok('email.applyThreadDisposition', { moved: true, viewEffective: true }),
    moveThreadToCustomFolder: ok('email.moveThreadToCustomFolder', { moved: true }),
    setThreadFlagState: ok('email.setThreadFlagState', { thread_id: 't-1', flagged: true, updated: true }),
    emptyMailboxFolder: ok('email.emptyMailboxFolder', { folder: 'trash', purged: 1, updated: 1 }),
    createMailboxFolder: ok('email.createMailboxFolder', { id: 'f-new' }),
    renameMailboxFolder: ok('email.renameMailboxFolder', { updated: true }),
    deleteMailboxFolder: ok('email.deleteMailboxFolder', { deleted: true }),
    uploadAttachment: ok('email.uploadAttachment', { blob_id: 'b-1' }),
    saveOrUpdateDraft: ok('email.saveOrUpdateDraft', { draft_id: 'd-1', updated: true }),
    deleteDraft: ok('email.deleteDraft', { deleted: true }),
  } as unknown as EmailService;
  const schedulingFake = {
    snoozeThread: ok('scheduling.snoozeThread', { snoozed: true, item: null }),
    unsnoozeThread: ok('scheduling.unsnoozeThread', { unsnoozed: true }),
    scheduleSend: ok('scheduling.scheduleSend', { scheduled: true, item: null }),
    cancelScheduledSend: ok('scheduling.cancelScheduledSend', { cancelled: true }),
  } as unknown as SchedulingService;
  const rulesFake = {
    create: ok('rules.create', { id: 'r-1', name: 'r', enabled: true, priority: 100 }),
    update: ok('rules.update', { id: 'r-1', name: 'r', enabled: false, priority: 100 }),
    remove: ok('rules.remove', true),
  } as unknown as MailRulesService;
  const senderPolicyFake = {
    set: ok('senderPolicy.set', { id: 'sp-1', kind: 'BLOCK', pattern: 'spam@example.test' }),
    remove: ok('senderPolicy.remove', true),
  } as unknown as SenderPolicyService;
  const trustedFake = {
    add: ok('trusted.add', { id: 'tc-1', address: 'jane@example.test' }),
    remove: ok('trusted.remove', true),
  } as unknown as TrustedCorrespondentsService;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: ws, slug: `mail-writes-${tag}`, displayName: 'Mail-writes role-floor workspace' },
    });
    const mkUser = (name: string) =>
      prisma.user.create({
        data: {
          id: randomUUID(),
          email: `${name}-${tag}@mail-writes.test`,
          username: `${name}-${tag}`,
          keycloakId: randomUUID(),
        },
      });
    viewer = await mkUser('viewer');
    member = await mkUser('member');
    await prisma.membership.createMany({
      data: [
        { userKey: viewer.keycloakId, workspaceId: ws, role: WorkspaceRole.VIEWER, status: MembershipStatus.ACTIVE },
        { userKey: member.keycloakId, workspaceId: ws, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE },
      ],
    });
    const config = new ConfigService({ JWT_SECRET: 'mail-writes-floor-tests-only', EMAIL_OPS_TENANCY_ENABLED: 'true' });
    auth = new AuthService(new JwtService({ secret: 'mail-writes-floor-tests-only' }), prisma);
    const mod = await Test.createTestingModule({
      controllers: [
        MailController,
        SchedulingController,
        MailRulesController,
        MailTriageController,
        TrustedCorrespondentsController,
      ],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: MembershipService, useValue: new MembershipService(prisma, config) },
        { provide: PatService, useValue: new PatService(prisma) },
        { provide: EmailService, useValue: emailFake },
        { provide: SchedulingService, useValue: schedulingFake },
        { provide: MailRulesService, useValue: rulesFake },
        { provide: SenderPolicyService, useValue: senderPolicyFake },
        { provide: TrustedCorrespondentsService, useValue: trustedFake },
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
      await prisma.user.deleteMany({ where: { id: { in: [viewer?.id, member?.id] } } });
      await prisma.$disconnect();
    }
    for (const [name, value] of Object.entries({ DATABASE_URL: prev.db, ADMIN_DATABASE_URL: prev.admin })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(calls)) delete calls[k];
  });

  async function call(user: any, row: FloorRow) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    return fetch(`${origin}/workspaces/${ws}/${row.path}`, {
      method: row.method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: row.body === undefined ? undefined : JSON.stringify(row.body),
    });
  }

  // Sanity on the table itself: 22 routes, matching the c3c517e floor list
  // (scheduling 4 + mail-rules 3 + mail-triage 3 + trusted-correspondents 2 +
  // mail.controller 10). The three already pinned by mail.role-floor spec
  // (POST compose, POST drafts, PUT threads/:id/read) are intentionally absent.
  it('covers exactly the 22 untested MEMBER floors', () => {
    expect(ROWS).toHaveLength(22);
    expect(new Set(ROWS.map((r) => `${r.method} ${r.path}`.replace(/\/[0-9a-f-]{20,}/g, ''))).size).toBe(22);
  });

  for (const row of ROWS) {
    it(`VIEWER 403: ${row.route}`, async () => {
      const res = await call(viewer, row);
      expect(res.status).toBe(403);
      expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
      expect(calls[row.serviceCall]).toBeUndefined();
    });
  }

  for (const row of ROWS) {
    it(`MEMBER not 403 (${row.memberStatus}): ${row.route}`, async () => {
      const res = await call(member, row);
      expect(res.status).not.toBe(403);
      expect(res.status).toBe(row.memberStatus);
      if (row.memberStatus < 400) expect(calls[row.serviceCall]).toBe(1);
    });
  }
});
