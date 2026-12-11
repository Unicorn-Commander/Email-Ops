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
import { AgentInboxController } from './agent-inbox.controller';
import { EmailService } from '../email/email.service';
import { TEST_DATABASE_URL } from '../../test/test-db';

/**
 * EO-ROLE-FLOOR-1 send-back B3 (REST half): POST agent-inbox/send-kits
 * (proposeSendKit) is a mail-campaign write. A VIEWER gets the fixed 403 from
 * the guard BEFORE the handler; the EmailService fake proves the proposal row
 * was never written. A MEMBER reaches the handler unchanged. Real HTTP + real
 * guards against the verify DB. Fictional data only.
 */
const DB_URL = TEST_DATABASE_URL;

describe('EO-ROLE-FLOOR-1 send-kit proposal door: viewers cannot propose (integration)', () => {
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
  const prev = {
    db: process.env.DATABASE_URL,
    admin: process.env.ADMIN_DATABASE_URL,
    ent: process.env.UC_ENTITLEMENT_MODE,
  };

  const emailFake = {
    proposeSendKit: jest.fn(async () => {
      bump('proposeSendKit');
      return { id: 'kit-1', state: 'PROPOSED' };
    }),
  } as unknown as EmailService;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    process.env.UC_ENTITLEMENT_MODE = 'open'; // MEMBER path: reach the fake, not the SKU gate
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: ws, slug: `kit-floor-${tag}`, displayName: 'Kit floor workspace' },
    });
    viewer = await prisma.user.create({
      data: {
        id: randomUUID(),
        email: `kit-viewer-${tag}@role-floor.test`,
        username: `kit-viewer-${tag}`,
        keycloakId: randomUUID(),
      },
    });
    member = await prisma.user.create({
      data: {
        id: randomUUID(),
        email: `kit-member-${tag}@role-floor.test`,
        username: `kit-member-${tag}`,
        keycloakId: randomUUID(),
      },
    });
    await prisma.membership.createMany({
      data: [
        { userKey: viewer.keycloakId, workspaceId: ws, role: WorkspaceRole.VIEWER, status: MembershipStatus.ACTIVE },
        { userKey: member.keycloakId, workspaceId: ws, role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE },
      ],
    });
    const config = new ConfigService({ JWT_SECRET: 'kit-floor-tests-only', EMAIL_OPS_TENANCY_ENABLED: 'true' });
    auth = new AuthService(new JwtService({ secret: 'kit-floor-tests-only' }), prisma);
    const mod = await Test.createTestingModule({
      controllers: [AgentInboxController],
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
      await prisma.membership.deleteMany({ where: { workspaceId: ws } });
      await prisma.workspace.deleteMany({ where: { id: ws } });
      await prisma.user.deleteMany({ where: { id: { in: [viewer?.id, member?.id] } } });
      await prisma.$disconnect();
    }
    for (const [name, value] of Object.entries({
      DATABASE_URL: prev.db,
      ADMIN_DATABASE_URL: prev.admin,
      UC_ENTITLEMENT_MODE: prev.ent,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(calls)) delete calls[k];
  });

  const kitBody = {
    kit_id: 'kit-1',
    title: 'Q1 outreach',
    body_template: 'Hello {{name}}',
    subjects: ['Hello'],
    recipients: ['someone@example.test'],
    from_address: 'team@example.test',
    cap_per_day: 10,
    expires_at: '2027-01-01T00:00:00.000Z',
  };

  async function call(user: any, method: string, path: string, body?: unknown) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    return fetch(origin + `/workspaces/${ws}/agent-inbox/${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  it('VIEWER POST send-kits = 403 (fixed message), no proposal written', async () => {
    const res = await call(viewer, 'POST', 'send-kits', kitBody);
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    expect(calls['proposeSendKit']).toBeUndefined();
  });

  it('MEMBER POST send-kits still reaches the handler (unchanged path)', async () => {
    const res = await call(member, 'POST', 'send-kits', kitBody);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: 'kit-1', state: 'PROPOSED' });
    expect(calls['proposeSendKit']).toBe(1);
  });
});
