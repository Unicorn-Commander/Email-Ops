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
import { MailboxAccountsController } from './mailbox-accounts.controller';
import { MailboxAccountsService } from './mailbox-accounts.service';
import { ProvisioningPolicyService } from '../provisioning/provisioning-policy.service';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { MailSignaturesService } from './mail-signatures.service';
import { MailContactsService } from './mail-contacts.service';
import { MailVacationService } from './mail-vacation.service';
import { TEST_DATABASE_URL } from '../../test/test-db';

/**
 * EO-ROLE-FLOOR-1 send-back B1/B2: the mailbox SETTINGS doors are mail writes.
 * A VIEWER with a SHARED mailbox grant must not turn on an auto-responder
 * (that texts the viewer's words to every inbound sender) and must not touch
 * per-mailbox signatures (HTML that every MEMBER composes with). Real HTTP +
 * real guards against the verify DB; the vacation/signature services are fakes
 * so a WRITE that reached the handler would be loud AND provably absent.
 *
 * Removing any @RequireWorkspaceRole(WorkspaceRole.MEMBER) decorator on
 * setVacation / createSignature / updateSignature / setDefaultSignature /
 * deleteSignature turns the matching VIEWER test red. Fictional data only.
 */
const DB_URL = TEST_DATABASE_URL;

describe('EO-ROLE-FLOOR-1 mailbox settings: viewers are read-only (integration)', () => {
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

  const vacationFake = {
    get: jest.fn(async () => {
      bump('vacationGet');
      return { enabled: false, subject: '', body_html: '' };
    }),
    upsert: jest.fn(async () => {
      bump('vacationUpsert');
      return { enabled: true, subject: 'Out of office', synced: true };
    }),
  } as unknown as MailVacationService;

  const signaturesFake = {
    list: jest.fn(async () => {
      bump('signatureList');
      return [];
    }),
    create: jest.fn(async () => {
      bump('signatureCreate');
      return { id: 'sig-1', name: 'work', html: '<p>hi</p>' };
    }),
    update: jest.fn(async () => {
      bump('signatureUpdate');
      return { id: 'sig-1', name: 'work2' };
    }),
    setDefault: jest.fn(async () => {
      bump('signatureSetDefault');
      return { id: 'sig-1', is_default: true };
    }),
    delete: jest.fn(async () => {
      bump('signatureDelete');
      return { id: 'sig-1', deleted: true };
    }),
  } as unknown as MailSignaturesService;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: ws, slug: `mb-floor-${tag}`, displayName: 'Mailbox floor workspace' },
    });
    viewer = await prisma.user.create({
      data: {
        id: randomUUID(),
        email: `mb-viewer-${tag}@role-floor.test`,
        username: `mb-viewer-${tag}`,
        keycloakId: randomUUID(),
      },
    });
    member = await prisma.user.create({
      data: {
        id: randomUUID(),
        email: `mb-member-${tag}@role-floor.test`,
        username: `mb-member-${tag}`,
        keycloakId: randomUUID(),
      },
    });
    await prisma.membership.createMany({
      data: [
        {
          userKey: viewer.keycloakId,
          workspaceId: ws,
          role: WorkspaceRole.VIEWER,
          status: MembershipStatus.ACTIVE,
        },
        {
          userKey: member.keycloakId,
          workspaceId: ws,
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
        },
      ],
    });
    const config = new ConfigService({
      JWT_SECRET: 'mb-floor-tests-only',
      EMAIL_OPS_TENANCY_ENABLED: 'true',
    });
    auth = new AuthService(new JwtService({ secret: 'mb-floor-tests-only' }), prisma);
    const mod = await Test.createTestingModule({
      controllers: [MailboxAccountsController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: MembershipService, useValue: new MembershipService(prisma, config) },
        { provide: PatService, useValue: new PatService(prisma) },
        { provide: MailboxAccountsService, useValue: {} },
        { provide: ProvisioningPolicyService, useValue: {} },
        { provide: MailProviderPort, useValue: {} },
        { provide: MailContactsService, useValue: {} },
        { provide: MailSignaturesService, useValue: signaturesFake },
        { provide: MailVacationService, useValue: vacationFake },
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
    for (const [name, value] of Object.entries({
      DATABASE_URL: prev.db,
      ADMIN_DATABASE_URL: prev.admin,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(calls)) delete calls[k];
  });

  async function call(user: any, method: string, path: string, body?: unknown) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    return fetch(origin + `/workspaces/${ws}/mailboxes/${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  const vacationBody = {
    enabled: true,
    subject: 'Out of office',
    body_html: '<p>Back Monday.</p>',
  };

  it('VIEWER PUT vacation = 403 (fixed message) before the vacation service', async () => {
    const res = await call(viewer, 'PUT', `${mailboxId}/vacation`, vacationBody);
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    expect(calls['vacationUpsert']).toBeUndefined();
  });

  it('MEMBER PUT vacation = 200 (unchanged path)', async () => {
    const res = await call(member, 'PUT', `${mailboxId}/vacation`, vacationBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: true });
    expect(calls['vacationUpsert']).toBe(1);
  });

  it.each([
    [
      'POST',
      `${mailboxId}/signatures`,
      'createSignature',
      'signatureCreate',
      { name: 'work', html: '<p>hi</p>' },
    ],
    [
      'PATCH',
      `${mailboxId}/signatures/sig-1`,
      'updateSignature',
      'signatureUpdate',
      { name: 'work2' },
    ],
    [
      'POST',
      `${mailboxId}/signatures/sig-1/default`,
      'setDefaultSignature',
      'signatureSetDefault',
      undefined,
    ],
    ['DELETE', `${mailboxId}/signatures/sig-1`, 'deleteSignature', 'signatureDelete', undefined],
  ] as const)(
    'VIEWER %s signatures route (%s) = 403 before the signature service',
    async (method, path, _handler, counter, body) => {
      const res = await call(viewer, method, path, body);
      expect(res.status).toBe(403);
      expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
      expect(calls[counter]).toBeUndefined();
    },
  );

  it('MEMBER POST signatures (create) still reaches the service = 201', async () => {
    const res = await call(member, 'POST', `${mailboxId}/signatures`, {
      name: 'work',
      html: '<p>hi</p>',
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: 'sig-1' });
    expect(calls['signatureCreate']).toBe(1);
  });

  it('VIEWER GET vacation + signatures = 200 (reads stay open)', async () => {
    const vac = await call(viewer, 'GET', `${mailboxId}/vacation`);
    expect(vac.status).toBe(200);
    expect(calls['vacationGet']).toBe(1);
    const sigs = await call(viewer, 'GET', `${mailboxId}/signatures`);
    expect(sigs.status).toBe(200);
    expect(calls['signatureList']).toBe(1);
  });
});
