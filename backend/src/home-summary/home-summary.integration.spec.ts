/**
 * HOME SUMMARY CONTRACT v1 — read-only /home-summary for the ops-center-home
 * caller (DESKO-128 (2), FINISHER-77, 11-21).
 *
 * Real HTTP + real Postgres + a REAL signed RS256 service token verified
 * against a fake JWKS (never a mocked validator, never a real Keycloak).
 * The fake JWKS refuses any kid it does not know, exactly like the realm's
 * certs endpoint refuses an unknown key id; a token signed by a foreign key
 * fails signature verification just like in production.
 */
import { createHash, generateKeyPairSync, randomUUID, KeyObject } from 'crypto';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { INestApplication, Logger } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import {
  AgentInboxKind,
  AgentInboxState,
  MailboxOwnerKind,
  MailboxScope,
  MembershipStatus,
  ScheduledSendState,
  WorkspaceRole,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { HomeSummaryController } from './home-summary.controller';
import { HomeSummaryService } from './home-summary.service';
import { HomeCallerGuard } from './home-caller.guard';
import { TEST_DATABASE_URL } from '../../test/test-db';

let jwksPublicKey = '';

jest.mock('jwks-rsa', () => ({
  __esModule: true,
  default: jest.fn(() => ({
    getSigningKey: (kid: string, callback: (error: Error | null, key?: any) => void) =>
      kid === 'synthetic-home-key'
        ? callback(null, { getPublicKey: () => jwksPublicKey })
        : callback(new Error('unknown kid')),
  })),
}));

const realmKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
jwksPublicKey = realmKey.publicKey.export({ format: 'pem', type: 'spki' }).toString();
const attackerKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const realmIssuer = 'https://auth.example.test/realms/uchub';
const BODY_MARKER = 'SECRET-BODY-DO-NOT-LEAK';

const configValues: Record<string, string | undefined> = {
  KEYCLOAK_URL: 'https://auth.example.test',
  KEYCLOAK_REALM: 'uchub',
  KEYCLOAK_CLIENT_ID: 'email-ops',
  HOME_SUMMARY_ENABLED: 'true',
  HOME_CALLER_CLIENT_ID: 'ops-center-home',
  FRONTEND_URL: 'https://email.example.test',
};
const config = {
  get: <T>(key: string, fallback?: T) => (configValues[key] ?? fallback) as T,
} as unknown as ConfigService;

function serviceToken(
  overrides: Record<string, unknown> = {},
  opts: { key?: string | Buffer | KeyObject; expiresIn?: string; azp?: string } = {},
): string {
  return jwt.sign(
    {
      iss: realmIssuer,
      aud: 'email-ops',
      azp: opts.azp ?? 'ops-center-home',
      typ: 'Bearer',
      preferred_username: 'service-account-ops-center-home',
      ...overrides,
    },
    opts.key ?? realmKey.privateKey,
    { algorithm: 'RS256', keyid: 'synthetic-home-key', expiresIn: opts.expiresIn ?? '5m' } as jwt.SignOptions,
  );
}

describe('GET /home-summary (ops-center-home caller, contract v1)', () => {
  let prisma: PrismaService;
  let app: INestApplication;
  let origin = '';

  const wsA = randomUUID();
  const opsOrgA = randomUUID();
  const wsB = randomUUID();
  const wsC = randomUUID();
  const suffix = randomUUID().slice(0, 8);
  const ownerEmail = `owner-${suffix}@home-summary.example`;
  const memberEmail = `member-${suffix}@home-summary.example`;
  const viewerEmail = `viewer-${suffix}@home-summary.example`;
  const outsiderEmail = `outsider-${suffix}@home-summary.example`;
  const ghostEmail = `ghost-${suffix}@home-summary.example`;
  const dupAEmail = `Dup-${suffix}@home-summary.example`;
  const dupBEmail = `dup-${suffix}@home-summary.example`;
  const memberBEmail = `memberb-${suffix}@home-summary.example`;

  const prev = { db: process.env.DATABASE_URL, admin: process.env.ADMIN_DATABASE_URL };

  /**
   * Every row this suite owns (its three workspaces and its own users), in full.
   * Scoped on purpose: other integration suites write to the same database in
   * parallel, so a whole-table count flips for reasons unrelated to this call.
   * Comparing the full rows is also stricter than a count: an UPDATE shows up.
   */
  async function ownRows() {
    const inWorkspaces = { workspaceId: { in: [wsA, wsB, wsC] } };
    const emails = [ownerEmail, memberEmail, viewerEmail, outsiderEmail, ghostEmail, dupAEmail, dupBEmail, memberBEmail];
    const [workspaces, users, memberships, inbox, scheduled, messages, mailboxes] = await Promise.all([
      prisma.workspace.findMany({ where: { id: { in: [wsA, wsB, wsC] } }, orderBy: { id: 'asc' } }),
      prisma.user.findMany({ where: { email: { in: emails } }, orderBy: { id: 'asc' } }),
      prisma.membership.findMany({ where: inWorkspaces, orderBy: [{ workspaceId: 'asc' }, { userKey: 'asc' }] }),
      prisma.agentInboxItem.findMany({ where: inWorkspaces, orderBy: { id: 'asc' } }),
      prisma.scheduledSend.findMany({ where: inWorkspaces, orderBy: { id: 'asc' } }),
      prisma.emailMessage.findMany({ where: inWorkspaces, orderBy: { id: 'asc' } }),
      prisma.mailboxAccount.findMany({ where: inWorkspaces, orderBy: { id: 'asc' } }),
    ]);
    return { workspaces, users, memberships, inbox, scheduled, messages, mailboxes };
  }

  async function seedUser(email: string, isActive = true) {
    return prisma.user.create({
      data: {
        email,
        username: email,
        keycloakId: randomUUID(),
        isActive,
      },
    });
  }

  beforeAll(async () => {
    prev.db = process.env.DATABASE_URL;
    prev.admin = process.env.ADMIN_DATABASE_URL;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.ADMIN_DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();

    await prisma.workspace.create({
      data: { id: wsA, slug: wsA, displayName: 'Home summary ws A', opsCenterOrgId: opsOrgA },
    });
    await prisma.workspace.create({ data: { id: wsB, slug: wsB, displayName: 'Home summary ws B' } });
    await prisma.workspace.create({ data: { id: wsC, slug: wsC, displayName: 'Home summary ws C' } });

    const owner = await seedUser(ownerEmail);
    const member = await seedUser(memberEmail);
    const viewer = await seedUser(viewerEmail);
    await seedUser(outsiderEmail);
    const ghost = await seedUser(ghostEmail, false);
    const dupA = await seedUser(dupAEmail);
    await seedUser(dupBEmail);
    const memberB = await seedUser(memberBEmail);

    await prisma.membership.createMany({
      data: [
        { userKey: owner.keycloakId!, workspaceId: wsA, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE, mailboxScope: MailboxScope.ALL },
        { userKey: member.keycloakId!, workspaceId: wsA, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE, mailboxScope: MailboxScope.OWNED },
        { userKey: viewer.keycloakId!, workspaceId: wsA, role: WorkspaceRole.VIEWER, status: MembershipStatus.ACTIVE },
        { userKey: ghost.keycloakId!, workspaceId: wsA, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE },
        { userKey: dupA.keycloakId!, workspaceId: wsA, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE },
        { userKey: memberB.keycloakId!, workspaceId: wsB, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE },
      ],
    });

    const mbShared = await prisma.mailboxAccount.create({
      data: { workspaceId: wsA, emailAddress: `shared-${suffix}@home-summary.example`, ownerKind: MailboxOwnerKind.SHARED },
    });
    const mbMember = await prisma.mailboxAccount.create({
      data: { workspaceId: wsA, emailAddress: `member-${suffix}@home-summary.example`, ownerKind: MailboxOwnerKind.HUMAN, ownerKey: member.keycloakId! },
    });

    // EO-VIS-1: a grant row for the OWNER (redundant since EO171-R3-8: an
    // OWNER sees every SHARED mailbox with no row).
    await prisma.mailboxGrant.create({
      data: { workspaceId: wsA, memberKey: owner.keycloakId!, mailboxAccountId: mbShared.id },
    });

    const stageMessage = (mailboxAccountId: string | null) =>
      prisma.emailMessage.create({
        data: { workspaceId: wsA, mailboxAccountId, subject: 'seeded subject', body: BODY_MARKER },
      });

    // Pending agent-inbox drafts: 2 on the shared mailbox, 1 on the member's
    // own mailbox, 1 message-less (cleanup-style, visible to every reviewer),
    // 1 staged without a mailbox (workspace-wide reviewers only).
    const staged = [
      await stageMessage(mbShared.id),
      await stageMessage(mbShared.id),
      await stageMessage(mbMember.id),
      null,
      await stageMessage(null),
    ];
    for (const message of staged) {
      await prisma.agentInboxItem.create({
        data: {
          workspaceId: wsA,
          messageId: message?.id ?? null,
          kind: message ? AgentInboxKind.EMAIL : AgentInboxKind.CLEANUP,
          state: AgentInboxState.PENDING,
        },
      });
    }
    // A decided row never counts.
    await prisma.agentInboxItem.create({
      data: { workspaceId: wsA, kind: AgentInboxKind.CLEANUP, state: AgentInboxState.APPROVED },
    });

    const future = new Date(Date.now() + 60 * 60 * 1000);
    await prisma.scheduledSend.createMany({
      data: [
        { workspaceId: wsA, mailboxId: mbShared.id, payload: {}, sendAt: future, state: ScheduledSendState.PENDING },
        { workspaceId: wsA, mailboxId: mbMember.id, payload: {}, sendAt: future, state: ScheduledSendState.PENDING },
        { workspaceId: wsA, mailboxId: mbShared.id, payload: {}, sendAt: future, state: ScheduledSendState.CANCELLED },
      ],
    });
  });

  afterAll(async () => {
    await app?.close();
    await prisma.workspace.deleteMany({ where: { id: { in: [wsA, wsB, wsC] } } });
    await prisma.user.deleteMany({
      where: { email: { in: [ownerEmail, memberEmail, viewerEmail, outsiderEmail, ghostEmail, dupAEmail, dupBEmail, memberBEmail] } },
    });
    await prisma.$disconnect();
    for (const [name, value] of Object.entries({ DATABASE_URL: prev.db, ADMIN_DATABASE_URL: prev.admin })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(async () => {
    if (!app) {
      const mod = await Test.createTestingModule({
        controllers: [HomeSummaryController],
        providers: [HomeSummaryService, HomeCallerGuard, { provide: ConfigService, useValue: config }],
      }).compile();
      app = mod.createNestApplication();
      await app.listen(0, '127.0.0.1');
      origin = await app.getUrl();
    }
  });

  async function home(params: Record<string, string>, token?: string) {
    const query = new URLSearchParams(params).toString();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${origin}/home-summary?${query}`, { headers });
    const text = await res.text();
    let body: any;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    return { status: res.status, body };
  }

  const okParams = () => ({ workspace: wsA, email: ownerEmail });

  it('valid service token + owner member -> ok with real seeded counts', async () => {
    const { status, body } = await home(okParams(), serviceToken());
    expect(status).toBe(200);
    expect(body.state).toBe('ok');
    expect(new Date(body.updatedAt).toISOString()).toBe(body.updatedAt);
    expect(body.items).toEqual([]);
    expect(body.metrics.length).toBeGreaterThan(0);
    expect(body.metrics.length).toBeLessThanOrEqual(4);
    const drafts = body.metrics.find((m: any) => m.label === 'Drafts waiting your approval');
    const scheduled = body.metrics.find((m: any) => m.label === 'Scheduled sends');
    // EO-VIS-1: the OWNER counts the 2 shared drafts + the message-less item
    // + the draft staged with no mailbox and no drafter (EO171-R3-4: an
    // OWNER/ADMIN sees it, so it is never orphaned). The member's own HUMAN
    // mailbox draft is not the OWNER's to approve; same for the member's
    // scheduled send.
    expect(drafts.value).toBe(4);
    expect(scheduled.value).toBe(1);
    for (const metric of body.metrics) {
      expect(metric.href).toMatch(/^https:\/\/email\.example\.test\//);
      expect(metric.href).not.toMatch(/localhost/);
    }
    const json = JSON.stringify(body);
    expect(json).not.toContain(ownerEmail);
    expect(json).not.toContain(BODY_MARKER);
  });

  it('resolves the workspace by the Ops-Center org id too (same answer)', async () => {
    const { status, body } = await home({ workspace: opsOrgA, email: ownerEmail }, serviceToken());
    expect(status).toBe(200);
    expect(body.state).toBe('ok');
    const drafts = body.metrics.find((m: any) => m.label === 'Drafts waiting your approval');
    expect(drafts.value).toBe(4);
  });

  it('matches the person case-insensitively and trimmed', async () => {
    const { status, body } = await home(
      { workspace: wsA, email: `  ${ownerEmail.toUpperCase()}  ` },
      serviceToken(),
    );
    expect(status).toBe(200);
    expect(body.state).toBe('ok');
  });

  it('role scoping: OWNED member sees only their mailbox; viewer sees nothing', async () => {
    const asMember = await home({ workspace: wsA, email: memberEmail }, serviceToken());
    expect(asMember.status).toBe(200);
    expect(asMember.body.state).toBe('ok');
    expect(asMember.body.metrics.find((m: any) => m.label === 'Drafts waiting your approval').value).toBe(2);
    expect(asMember.body.metrics.find((m: any) => m.label === 'Scheduled sends').value).toBe(1);

    const asViewer = await home({ workspace: wsA, email: viewerEmail }, serviceToken());
    expect(asViewer.status).toBe(200);
    expect(asViewer.body.state).toBe('empty');
    expect(asViewer.body.metrics).toEqual([]);
    expect(asViewer.body.items).toEqual([]);
  });

  it('member with nothing to show -> empty with zeroed metrics and no items', async () => {
    const { status, body } = await home({ workspace: wsB, email: memberBEmail }, serviceToken());
    expect(status).toBe(200);
    expect(body.state).toBe('empty');
    for (const metric of body.metrics) expect(metric.value).toBe(0);
    expect(body.items).toEqual([]);
  });

  it.each([
    ['non-member (active user, no membership)', outsiderEmail],
    ['deactivated user with an active membership', ghostEmail],
    ['two case-variant matches', dupAEmail],
    ['unknown email', `nobody-${suffix}@home-summary.example`],
  ])('not_member: %s -> 200 not_member with nothing', async (_name, email) => {
    const { status, body } = await home({ workspace: wsA, email }, serviceToken());
    expect(status).toBe(200);
    expect(body.state).toBe('not_member');
    expect(body.metrics).toEqual([]);
    expect(body.items).toEqual([]);
  });

  it('unknown workspace -> not_member with nothing', async () => {
    const { status, body } = await home({ workspace: wsC, email: ownerEmail }, serviceToken());
    expect(status).toBe(200);
    expect(body.state).toBe('not_member');
    expect(body.metrics).toEqual([]);
  });

  it('no token -> 401 caller_not_allowed', async () => {
    const { status, body } = await home(okParams());
    expect(status).toBe(401);
    expect(body.error).toBe('caller_not_allowed');
  });

  it('person token (verified email, web client azp) -> 401', async () => {
    const token = serviceToken(
      { preferred_username: 'someone', email: 'someone@example.test', email_verified: true },
      { azp: 'email-ops' },
    );
    const { status, body } = await home(okParams(), token);
    expect(status).toBe(401);
    expect(body.error).toBe('caller_not_allowed');
  });

  it('person-shaped token even with the home client azp -> 401 (client_credentials required)', async () => {
    const token = serviceToken({
      preferred_username: 'someone',
      email: 'someone@example.test',
      email_verified: true,
      azp: 'ops-center-home',
    });
    expect((await home(okParams(), token)).status).toBe(401);
  });

  it('measured client_credentials token (azp + client_id + service-account user, no email, no act) -> 200', async () => {
    const token = serviceToken({ client_id: 'ops-center-home' });
    const { status, body } = await home(okParams(), token);
    expect(status).toBe(200);
    expect(body.state).toBe('ok');
  });

  it('measured token plus act { client_id } -> 401 (actor claim is never the home caller)', async () => {
    const token = serviceToken({
      client_id: 'ops-center-home',
      act: { client_id: 'ops-center-home' },
    });
    const { status, body } = await home(okParams(), token);
    expect(status).toBe(401);
    expect(body.error).toBe('caller_not_allowed');
  });

  it('verified-email person token with home azp + act.client_id -> 401', async () => {
    const token = serviceToken({
      preferred_username: 'someone',
      email: 'someone@example.test',
      email_verified: true,
      azp: 'ops-center-home',
      act: { client_id: 'ops-center-home', sub: 'someone-sub' },
    });
    const { status, body } = await home(okParams(), token);
    expect(status).toBe(401);
    expect(body.error).toBe('caller_not_allowed');
  });

  it('another client (correct service-account shape) -> 401', async () => {
    const token = serviceToken(
      { preferred_username: 'service-account-other-client' },
      { azp: 'other-client' },
    );
    expect((await home(okParams(), token)).status).toBe(401);
  });

  it('bad signature (foreign key, known kid) -> 401', async () => {
    const token = serviceToken({}, { key: attackerKey.privateKey });
    expect((await home(okParams(), token)).status).toBe(401);
  });

  it('expired token -> 401', async () => {
    expect((await home(okParams(), serviceToken({}, { expiresIn: '-5m' }))).status).toBe(401);
  });

  it('feature flag off -> 404 before auth (with and without a token)', async () => {
    configValues.HOME_SUMMARY_ENABLED = 'false';
    try {
      expect((await home(okParams(), serviceToken())).status).toBe(404);
      expect((await home(okParams())).status).toBe(404);
    } finally {
      configValues.HOME_SUMMARY_ENABLED = 'true';
    }
  });

  it('service token alone never sees data: missing email or workspace -> 400', async () => {
    const noEmail = await home({ workspace: wsA }, serviceToken());
    expect(noEmail.status).toBe(400);
    const noWorkspace = await home({ email: ownerEmail }, serviceToken());
    expect(noWorkspace.status).toBe(400);
  });

  it('read-only: a full ok call changes no row counts', async () => {
    const before = await ownRows();
    // The seed is really in the snapshot, so "unchanged" is not vacuous.
    expect(before.workspaces).toHaveLength(3);
    expect(before.users).toHaveLength(8);
    expect(before.memberships).toHaveLength(6);
    expect(before.inbox).toHaveLength(6);
    expect(before.scheduled).toHaveLength(3);
    expect(before.messages).toHaveLength(4);
    expect(before.mailboxes).toHaveLength(2);
    const { status } = await home(okParams(), serviceToken());
    expect(status).toBe(200);
    expect(await ownRows()).toEqual(before);
  });

  it('audit line: azp + workspace + sha256(email)[:12] + state + ms, never the raw email', async () => {
    const spy = jest.spyOn(Logger.prototype, 'log');
    try {
      const { status } = await home(okParams(), serviceToken());
      expect(status).toBe(200);
      const hash = createHash('sha256').update(ownerEmail).digest('hex').slice(0, 12);
      const line = spy.mock.calls
        .map((call) => String(call[0]))
        .find((message) => message.includes('home_summary'));
      expect(line).toBeDefined();
      expect(line).toContain(`caller=ops-center-home`);
      expect(line).toContain(`workspace=${wsA}`);
      expect(line).toContain(`email=${hash}`);
      expect(line).toMatch(/state=ok ms=\d+/);
      const allLogged = spy.mock.calls.map((call) => String(call[0])).join('\n');
      expect(allLogged).not.toContain(ownerEmail);
    } finally {
      spy.mockRestore();
    }
  });
});
