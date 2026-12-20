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
import { SpacesController } from './spaces/spaces.controller';
import { SpacesService } from './spaces/spaces.service';
import { CalendarController } from './calendar/calendar.controller';
import { CalendarDevicesController } from './calendar/calendar-devices.controller';
import { CalendarService } from './calendar/calendar.service';
import { CalendarDevicesService } from './calendar/calendar-devices.service';
import { CalendarCoreClient } from './calendar/core.client';
import { TEST_DATABASE_URL } from '../test/test-db';

/**
 * EO-VIEWER-WRITE-FIX-1 (F-2): the calendar-devices POST/DELETE, calendar
 * POST/PATCH/DELETE (calendars + events) and spaces POST/PATCH/DELETE +
 * PUT mailboxes/agents routes sit under WorkspaceMembershipGuard but had NO
 * role floor — a workspace VIEWER could enroll/revoke device keys, create /
 * patch / delete calendars and events, and create / rename / delete spaces.
  * Every one of those handlers now carries @RequireWorkspaceRole(MEMBER): a
  * VIEWER (or a caller with no membership) gets a 403 before the service is
  * ever called. EO-WRITEGATE-FIX-1 (EW-4) extends the same floor to the three
  * calendar feed-link writes (POST feed-links, POST rotate, DELETE feed-link):
  * a VIEWER minting an externally readable feed URL is a shared-data write.
 *
 * Real HTTP + real guards against the verify DB; the spaces / calendar /
 * device services are faked with call counters. Fictional data only.
 */
const DB_URL = TEST_DATABASE_URL;

describe('EO-VIEWER-WRITE-FIX-1 F-2: calendar + spaces writes are floored to MEMBER (integration)', () => {
  let prisma: PrismaService;
  let app: INestApplication;
  let origin: string;
  let auth: AuthService;
  const ws = randomUUID();
  const tag = randomUUID().slice(0, 8);
  let member: any;
  let viewer: any;
  let stranger: any;
  const prev = { db: process.env.DATABASE_URL, admin: process.env.ADMIN_DATABASE_URL };
  const spaces = {
    createSpace: jest.fn(async () => ({ id: 'space-f2' })),
    updateSpace: jest.fn(async () => ({ id: 'space-f2' })),
    deleteSpace: jest.fn(async () => true),
    setMailboxes: jest.fn(async () => ({ id: 'space-f2' })),
    setAgents: jest.fn(async () => ({ id: 'space-f2' })),
  };
  const calendar = {
    createCalendar: jest.fn(async () => ({ calendarId: 'cal-f2' })),
    updateCalendar: jest.fn(async () => ({ calendarId: 'cal-f2' })),
    deleteCalendar: jest.fn(async () => ({ ok: true })),
    createEvent: jest.fn(async () => ({ eventId: 'evt-f2' })),
    updateEvent: jest.fn(async () => ({ eventId: 'evt-f2' })),
    deleteEvent: jest.fn(async () => ({ ok: true })),
    calendarBackend: jest.fn(async () => 'legacy'),
    enrollDevice: jest.fn(async () => ({ ok: true })),
    revokeDevice: jest.fn(async () => ({ ok: true })),
    // EO-WRITEGATE-FIX-1 EW-4: the externally readable feed-link mints.
    issueFeedLink: jest.fn(async () => ({ feedId: 'feed-f2' })),
    rotateFeedLink: jest.fn(async () => ({ feedId: 'feed-f2' })),
    revokeFeedLink: jest.fn(async () => ({ ok: true })),
  };
  const devices = {
    create: jest.fn(async () => ({ id: 'dev-f2' })),
    revoke: jest.fn(async () => ({ ok: true })),
  };
  const core = { deviceStatus: jest.fn(async () => ({ items: [] })) };

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: ws, slug: `f2-${tag}`, displayName: 'F-2 test workspace' },
    });
    const mkUser = (who: string) =>
      prisma.user.create({
        data: {
          id: randomUUID(),
          email: `${who}-${tag}@f2.example.test`,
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
      JWT_SECRET: 'f2-tests-only',
      EMAIL_OPS_TENANCY_ENABLED: 'true',
    });
    auth = new AuthService(new JwtService({ secret: 'f2-tests-only' }), prisma);
    const mod = await Test.createTestingModule({
      controllers: [SpacesController, CalendarController, CalendarDevicesController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: MembershipService, useValue: new MembershipService(prisma, config) },
        { provide: PatService, useValue: new PatService(prisma) },
        { provide: SpacesService, useValue: spaces },
        { provide: CalendarService, useValue: calendar },
        { provide: CalendarDevicesService, useValue: devices },
        { provide: CalendarCoreClient, useValue: core },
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
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  beforeEach(() => {
    for (const fake of [spaces, calendar, devices, core]) {
      for (const value of Object.values(fake)) (value as jest.Mock).mockClear();
    }
  });

  async function call(
    user: any,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    return fetch(origin + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  const eventBody = {
    calendar_id: 'cal-f2',
    summary: 'F-2 test event',
    start: '2026-12-20T10:00:00Z',
    end: '2026-12-20T11:00:00Z',
  };

  it('VIEWER, no header: spaces / calendar / device writes all 403 with the floor, no service call', async () => {
    const paths: Array<[string, string, unknown, Record<string, string>?]> = [
      ['POST', `/workspaces/${ws}/spaces`, { name: 'F-2 viewer space' }, undefined],
      ['PATCH', `/workspaces/${ws}/spaces/space-f2`, { name: 'renamed' }, undefined],
      ['DELETE', `/workspaces/${ws}/spaces/space-f2`, undefined, undefined],
      ['PUT', `/workspaces/${ws}/spaces/space-f2/mailboxes`, { mailbox_ids: [] }, undefined],
      ['PUT', `/workspaces/${ws}/spaces/space-f2/agents`, { agent_ids: [] }, undefined],
      [
        'POST',
        `/workspaces/${ws}/calendar/calendars`,
        { display_name: 'F-2 viewer calendar', timezone: 'UTC' },
        undefined,
      ],
      [
        'PATCH',
        `/workspaces/${ws}/calendar/calendars/cal-f2`,
        { display_name: 'renamed' },
        { 'if-match': 'etag-1' },
      ],
      [
        'DELETE',
        `/workspaces/${ws}/calendar/calendars/cal-f2`,
        undefined,
        { 'if-match': 'etag-1' },
      ],
      ['POST', `/workspaces/${ws}/calendar/events`, eventBody, undefined],
      ['PATCH', `/workspaces/${ws}/calendar/events/evt-f2`, eventBody, undefined],
      ['DELETE', `/workspaces/${ws}/calendar/events/evt-f2`, undefined, undefined],
      [
        'POST',
        `/workspaces/${ws}/calendar/devices`,
        { label: 'F-2 viewer phone', mailboxId: 'mb-f2' },
        undefined,
      ],
      ['DELETE', `/workspaces/${ws}/calendar/devices/dev-f2`, undefined, undefined],
      // EO-WRITEGATE-FIX-1 EW-4: a VIEWER must not mint / rotate / revoke the
      // externally readable calendar feed URLs either.
      [
        'POST',
        `/workspaces/${ws}/calendar/feed-links`,
        { label: 'F-2 viewer feed', calendar_ids: ['cal-f2'], mode: 'busy' },
        undefined,
      ],
      [
        'POST',
        `/workspaces/${ws}/calendar/feed-links/feed-f2/rotate`,
        undefined,
        { 'if-match': 'etag-1' },
      ],
      [
        'DELETE',
        `/workspaces/${ws}/calendar/feed-links/feed-f2`,
        undefined,
        { 'if-match': 'etag-1' },
      ],
    ];
    for (const [method, path, body, extra] of paths) {
      const res = await call(viewer, method, path, body, extra ?? {});
      expect(res.status).toBe(403);
      expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    }
    for (const fake of [spaces, calendar, devices]) {
      for (const value of Object.values(fake)) expect(value as jest.Mock).not.toHaveBeenCalled();
    }
  });

  it('MEMBER, no header: the writes run (spaces, calendar event, device key)', async () => {
    const space = await call(member, 'POST', `/workspaces/${ws}/spaces`, {
      name: 'F-2 member space',
    });
    expect(space.status).toBe(201);
    expect(spaces.createSpace).toHaveBeenCalledTimes(1);
    const event = await call(member, 'POST', `/workspaces/${ws}/calendar/events`, eventBody);
    expect(event.status).toBe(201);
    expect(calendar.createEvent).toHaveBeenCalledTimes(1);
    const device = await call(member, 'POST', `/workspaces/${ws}/calendar/devices`, {
      label: 'F-2 member phone',
      mailboxId: 'mb-f2',
    });
    expect(device.status).toBe(201);
    expect(devices.create).toHaveBeenCalledTimes(1);
    // EO-WRITEGATE-FIX-1 EW-4: the MEMBER keeps the feed-link mint.
    const feed = await call(member, 'POST', `/workspaces/${ws}/calendar/feed-links`, {
      label: 'F-2 member feed',
      calendar_ids: ['cal-f2'],
      mode: 'busy',
    });
    expect(feed.status).toBe(201);
    expect(calendar.issueFeedLink).toHaveBeenCalledTimes(1);
  });

  it('zero membership: the writes 403 no_workspace_access, no service call', async () => {
    const space = await call(stranger, 'POST', `/workspaces/${ws}/spaces`, {
      name: 'F-2 stranger space',
    });
    expect(space.status).toBe(403);
    expect((await space.json()).error).toBe('no_workspace_access');
    const device = await call(stranger, 'POST', `/workspaces/${ws}/calendar/devices`, {
      label: 'F-2 stranger phone',
      mailboxId: 'mb-f2',
    });
    expect(device.status).toBe(403);
    expect((await device.json()).error).toBe('no_workspace_access');
    for (const fake of [spaces, devices]) {
      for (const value of Object.values(fake)) expect(value as jest.Mock).not.toHaveBeenCalled();
    }
  });
});
