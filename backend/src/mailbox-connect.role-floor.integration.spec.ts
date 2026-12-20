import { randomUUID } from 'crypto';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { MembershipStatus, WorkspaceRole } from '@prisma/client';
import { PrismaService } from './prisma/prisma.service';
import { AuthService } from './auth/auth.service';
import { JwtStrategy } from './auth/strategies/jwt.strategy';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { PatService } from './auth/pat.service';
import { MembershipService } from './common/workspace/membership.service';
import { WORKSPACE_ROLE_FLOOR_MESSAGE } from './common/workspace/workspace-role-floor.decorator';
import { MailboxAccountsController } from './mailbox-accounts/mailbox-accounts.controller';
import { MailboxAccountsService } from './mailbox-accounts/mailbox-accounts.service';
import { ProvisioningPolicyService } from './provisioning/provisioning-policy.service';
import { MailSignaturesService } from './mailbox-accounts/mail-signatures.service';
import { MailContactsService } from './mailbox-accounts/mail-contacts.service';
import { MailVacationService } from './mailbox-accounts/mail-vacation.service';
import { MailProviderPort } from './mail-provider/mail-provider.port';
import { ExternalImapController } from './external-imap/external-imap.controller';
import { ExternalImapAccounts } from './external-imap/external-imap.accounts';
import { ImapConnection } from './external-imap/imap-connection';
import { TEST_DATABASE_URL } from '../test/test-db';

/**
 * EO-WRITEGATE-FIX-1 (EW-5): POST mailboxes/connected and POST
 * external-imap/connect create mailbox rows in the workspace. The
 * mailbox-accounts comment claimed "Member-level" and the provisioning policy
 * (provisioning-policy.ts) floors mailbox creation at MEMBER, but NOTHING on
 * these two routes enforced it — an ACTIVE VIEWER could register a connected
 * account or bind an IMAP credential pair. Both now carry the same
 * @RequireWorkspaceRole(MEMBER) floor the mailbox writes use; a VIEWER (or a
 * caller with no membership) gets a 403 before the service is ever called.
 *
 * Real HTTP + real guards against the verify DB; the mailbox / provider /
 * external-imap services are faked with call counters. Fictional data only.
 */
const DB_URL = TEST_DATABASE_URL;

describe('EO-WRITEGATE-FIX-1 EW-5: mailbox connect writes are floored to MEMBER (integration)', () => {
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
    imap: process.env.EXTERNAL_IMAP_ENABLED,
    imapWs: process.env.EXTERNAL_IMAP_WORKSPACE_IDS,
  };
  const mailboxes = {
    assertCleanText: jest.fn(),
    assertValidAddress: jest.fn(),
    recordConnectRefused: jest.fn(async () => undefined),
    connectExternalMailbox: jest.fn(async () => ({ id: 'mb-ew5' })),
  };
  const mailProvider = {
    resolveOwnAddress: jest.fn(async () => 'someone@ew5.example.test'),
  };
  const imapAccounts = {
    connect: jest.fn(async () => ({ ok: true, mailboxId: 'mb-ew5-imap' })),
  };
  const imapBody = {
    host: 'imap.example.test',
    port: 993,
    username: 'someone@ew5.example.test',
    password: 'fictional-password',
    security: 'tls',
    email_address: 'someone@ew5.example.test',
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    process.env.EXTERNAL_IMAP_ENABLED = 'true';
    process.env.EXTERNAL_IMAP_WORKSPACE_IDS = ws;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: ws, slug: `ew5-${tag}`, displayName: 'EW-5 test workspace' },
    });
    const mkUser = (who: string) =>
      prisma.user.create({
        data: {
          id: randomUUID(),
          email: `${who}-${tag}@ew5.example.test`,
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
      JWT_SECRET: 'ew5-tests-only',
      EMAIL_OPS_TENANCY_ENABLED: 'true',
    });
    auth = new AuthService(new JwtService({ secret: 'ew5-tests-only' }), prisma);
    const mod = await Test.createTestingModule({
      controllers: [MailboxAccountsController, ExternalImapController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: MembershipService, useValue: new MembershipService(prisma, config) },
        { provide: PatService, useValue: new PatService(prisma) },
        { provide: MailboxAccountsService, useValue: mailboxes },
        { provide: ProvisioningPolicyService, useValue: {} },
        { provide: MailProviderPort, useValue: mailProvider },
        { provide: MailSignaturesService, useValue: {} },
        { provide: MailContactsService, useValue: {} },
        { provide: MailVacationService, useValue: {} },
        { provide: ExternalImapAccounts, useValue: imapAccounts },
        { provide: ImapConnection, useValue: {} },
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
      EXTERNAL_IMAP_ENABLED: prev.imap,
      EXTERNAL_IMAP_WORKSPACE_IDS: prev.imapWs,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(() => {
    for (const fake of [mailboxes, mailProvider, imapAccounts]) {
      for (const value of Object.values(fake)) (value as jest.Mock).mockClear();
    }
  });

  async function call(user: any, path: string, body?: unknown) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    return fetch(origin + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  }

  it('VIEWER: mailboxes/connected + external-imap/connect 403 with the floor, no service call', async () => {
    const routes: Array<[string, unknown]> = [
      [`/workspaces/${ws}/mailboxes/connected`, { provider: 'gmail' }],
      [`/workspaces/${ws}/external-imap/connect`, imapBody],
    ];
    for (const [path, body] of routes) {
      const res = await call(viewer, path, body);
      expect(res.status).toBe(403);
      expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    }
    expect(mailboxes.connectExternalMailbox).not.toHaveBeenCalled();
    expect(imapAccounts.connect).not.toHaveBeenCalled();
  });

  it('MEMBER: both connects run (self-service registration of the caller’s own mail)', async () => {
    const connected = await call(member, `/workspaces/${ws}/mailboxes/connected`, {
      provider: 'gmail',
    });
    expect(connected.status).toBe(201);
    expect(mailboxes.connectExternalMailbox).toHaveBeenCalledTimes(1);
    const imap = await call(member, `/workspaces/${ws}/external-imap/connect`, imapBody);
    expect(imap.status).toBe(201);
    expect(imapAccounts.connect).toHaveBeenCalledTimes(1);
  });

  it('zero membership: both connect routes 403 no_workspace_access, no service call', async () => {
    const connected = await call(stranger, `/workspaces/${ws}/mailboxes/connected`, {
      provider: 'gmail',
    });
    expect(connected.status).toBe(403);
    expect((await connected.json()).error).toBe('no_workspace_access');
    const imap = await call(stranger, `/workspaces/${ws}/external-imap/connect`, imapBody);
    expect(imap.status).toBe(403);
    expect((await imap.json()).error).toBe('no_workspace_access');
    expect(mailboxes.connectExternalMailbox).not.toHaveBeenCalled();
    expect(imapAccounts.connect).not.toHaveBeenCalled();
  });
});
