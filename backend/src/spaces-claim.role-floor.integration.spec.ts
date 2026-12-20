import { randomUUID } from 'crypto';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { MembershipStatus, SpaceVisibility, WorkspaceRole } from '@prisma/client';
import { PrismaService } from './prisma/prisma.service';
import { AuthService } from './auth/auth.service';
import { JwtStrategy } from './auth/strategies/jwt.strategy';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { PatService } from './auth/pat.service';
import { MembershipService } from './common/workspace/membership.service';
import { WORKSPACE_ROLE_FLOOR_MESSAGE } from './common/workspace/workspace-role-floor.decorator';
import { SpacesController } from './spaces/spaces.controller';
import { SpacesService } from './spaces/spaces.service';
import { TEST_DATABASE_URL } from '../test/test-db';

/**
 * EO-WRITEGATE-FIX-1 (EW-1, claim path): PATCH workspaces/:ws/spaces/:id with
 * visibility=personal flips a TEAM space to PERSONAL and re-stamps ownerKey to
 * the CALLER — it claims the shared space (it vanishes from everyone else's
 * switcher, spaces.service.ts). The MEMBER floor stops VIEWERs, but any MEMBER
 * could still claim any TEAM space. The claim is now creator-or-admin only:
 *   - the creator is recorded in createdByKey on create (both visibilities)
 *     and never rewritten;
 *   - legacy TEAM rows (createdByKey NULL, pre-migration) have no provable
 *     creator, so only a workspace ADMIN may claim them;
 *   - every other TEAM edit (rename / recolor / reorder, → TEAM) stays
 *     member-level.
 *
 * Real HTTP + real guards + the REAL SpacesService against the verify DB.
 * Fictional data only.
 */
const DB_URL = TEST_DATABASE_URL;
const CLAIM_MESSAGE =
  'Only the space creator or a workspace admin can move a team space to personal.';

describe('EO-WRITEGATE-FIX-1 EW-1: the TEAM->PERSONAL claim is creator-or-admin (integration)', () => {
  let prisma: PrismaService;
  let app: INestApplication;
  let origin: string;
  let auth: AuthService;
  let spaces: SpacesService;
  const ws = randomUUID();
  const tag = randomUUID().slice(0, 8);
  let creator: any;
  let other: any;
  let admin: any;
  let viewer: any;
  const prev = { db: process.env.DATABASE_URL, admin: process.env.ADMIN_DATABASE_URL };

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.ADMIN_DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: ws, slug: `ew1-${tag}`, displayName: 'EW-1 test workspace' },
    });
    const mkUser = (who: string) =>
      prisma.user.create({
        data: {
          id: randomUUID(),
          email: `${who}-${tag}@ew1.example.test`,
          username: `${who}-${tag}`,
          keycloakId: randomUUID(),
        },
      });
    creator = await mkUser('creator');
    other = await mkUser('other');
    admin = await mkUser('admin');
    viewer = await mkUser('viewer');
    await prisma.membership.createMany({
      data: [
        {
          userKey: creator.keycloakId,
          workspaceId: ws,
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
          isDefault: true,
        },
        {
          userKey: other.keycloakId,
          workspaceId: ws,
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
        },
        {
          userKey: admin.keycloakId,
          workspaceId: ws,
          role: WorkspaceRole.ADMIN,
          status: MembershipStatus.ACTIVE,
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
      JWT_SECRET: 'ew1-tests-only',
      EMAIL_OPS_TENANCY_ENABLED: 'true',
    });
    auth = new AuthService(new JwtService({ secret: 'ew1-tests-only' }), prisma);
    spaces = new SpacesService(prisma);
    const mod = await Test.createTestingModule({
      controllers: [SpacesController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: ConfigService, useValue: config },
        { provide: AuthService, useValue: auth },
        { provide: MembershipService, useValue: new MembershipService(prisma, config) },
        { provide: PatService, useValue: new PatService(prisma) },
        { provide: SpacesService, useValue: spaces },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    if (prisma) {
      await prisma.space.deleteMany({ where: { workspaceId: ws } });
      await prisma.membership.deleteMany({ where: { workspaceId: ws } });
      await prisma.workspace.deleteMany({ where: { id: ws } });
      await prisma.user.deleteMany({
        where: { id: { in: [creator?.id, other?.id, admin?.id, viewer?.id] } },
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

  async function patch(user: any, spaceId: string, body: unknown) {
    const token = (await auth.generateTokenForUser(user)).access_token;
    return fetch(`${origin}/workspaces/${ws}/spaces/${spaceId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function listAs(user: any): Promise<any[]> {
    const token = (await auth.generateTokenForUser(user)).access_token;
    const res = await fetch(`${origin}/workspaces/${ws}/spaces`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    return (await res.json()).items;
  }

  it('a non-creator MEMBER cannot claim a TEAM space (403, row stays TEAM)', async () => {
    const team = await spaces.createSpace(ws, creator.keycloakId, {
      name: 'EW-1 shared',
      visibility: SpaceVisibility.TEAM,
    });
    const res = await patch(other, team.id, { visibility: 'personal' });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(CLAIM_MESSAGE);
    const row = await prisma.space.findUniqueOrThrow({ where: { id: team.id } });
    expect(row.visibility).toBe(SpaceVisibility.TEAM);
    expect(row.ownerKey).toBeNull();
  });

  it('a VIEWER still gets the role-floor 403 before the service', async () => {
    const team = await spaces.createSpace(ws, creator.keycloakId, {
      name: 'EW-1 shared viewer',
      visibility: SpaceVisibility.TEAM,
    });
    const res = await patch(viewer, team.id, { visibility: 'personal' });
    expect(res.status).toBe(403);
    expect((await res.json()).message).toBe(WORKSPACE_ROLE_FLOOR_MESSAGE);
    const row = await prisma.space.findUniqueOrThrow({ where: { id: team.id } });
    expect(row.visibility).toBe(SpaceVisibility.TEAM);
  });

  it('the creator can still claim their own TEAM space (owner re-stamped, creator kept)', async () => {
    const team = await spaces.createSpace(ws, creator.keycloakId, {
      name: 'EW-1 reclaim',
      visibility: SpaceVisibility.TEAM,
    });
    const res = await patch(creator, team.id, { visibility: 'personal' });
    expect(res.status).toBe(200);
    expect((await res.json()).visibility).toBe('personal');
    const row = await prisma.space.findUniqueOrThrow({ where: { id: team.id } });
    expect(row.visibility).toBe(SpaceVisibility.PERSONAL);
    expect(row.ownerKey).toBe(creator.keycloakId);
    expect(row.createdByKey).toBe(creator.keycloakId);
  });

  it('a workspace ADMIN can claim any TEAM space, including a legacy row with no creator', async () => {
    // Legacy pre-migration TEAM row: createdByKey NULL.
    const legacy = await prisma.space.create({
      data: { workspaceId: ws, name: 'EW-1 legacy team', visibility: SpaceVisibility.TEAM },
    });
    const refused = await patch(other, legacy.id, { visibility: 'personal' });
    expect(refused.status).toBe(403);
    expect((await refused.json()).message).toBe(CLAIM_MESSAGE);
    const res = await patch(admin, legacy.id, { visibility: 'personal' });
    expect(res.status).toBe(200);
    const row = await prisma.space.findUniqueOrThrow({ where: { id: legacy.id } });
    expect(row.visibility).toBe(SpaceVisibility.PERSONAL);
    expect(row.ownerKey).toBe(admin.keycloakId);
  });

  it('member-level TEAM edits (rename) and the PERSONAL->TEAM direction are unchanged', async () => {
    const team = await spaces.createSpace(ws, creator.keycloakId, {
      name: 'EW-1 rename',
      visibility: SpaceVisibility.TEAM,
    });
    const renamed = await patch(other, team.id, { name: 'renamed by member' });
    expect(renamed.status).toBe(200);
    expect((await renamed.json()).name).toBe('renamed by member');
    const personal = await spaces.createSpace(ws, other.keycloakId, { name: 'EW-1 promote' });
    const promoted = await patch(other, personal.id, { visibility: 'team' });
    expect(promoted.status).toBe(200);
    expect((await promoted.json()).visibility).toBe('team');
  });

  /**
   * EO-SPACE-CLAIM-UI-1: SpaceView.can_make_personal is the SAME rule as the
   * EW-1 claim 403 above (one helper in SpacesService), so the manage-spaces
   * dialog can hide/disable the personal toggle instead of letting a
   * non-creator member walk into the raw 403.
   */
  describe('EO-SPACE-CLAIM-UI-1: can_make_personal mirrors the claim rule', () => {
    async function flagOf(user: any, spaceId: string): Promise<boolean> {
      const view = (await listAs(user)).find((s: any) => s.id === spaceId);
      expect(view).toBeDefined();
      return view.can_make_personal;
    }

    it('creator MEMBER true, another MEMBER false, ADMIN true on a created TEAM space', async () => {
      const team = await spaces.createSpace(ws, creator.keycloakId, {
        name: 'claim-ui team',
        visibility: SpaceVisibility.TEAM,
      });
      expect(await flagOf(creator, team.id)).toBe(true);
      expect(await flagOf(other, team.id)).toBe(false);
      expect(await flagOf(admin, team.id)).toBe(true);
      // The creator id itself never reaches the wire.
      expect(JSON.stringify(await listAs(admin))).not.toContain('createdByKey');
    });

    it('legacy TEAM space with no recorded creator: member false, admin true', async () => {
      const legacy = await prisma.space.create({
        data: { workspaceId: ws, name: 'claim-ui legacy', visibility: SpaceVisibility.TEAM },
      });
      expect(await flagOf(other, legacy.id)).toBe(false);
      expect(await flagOf(admin, legacy.id)).toBe(true);
    });

    it('own PERSONAL space is true for its owner (the flip is a no-op there)', async () => {
      const own = await spaces.createSpace(ws, other.keycloakId, { name: 'claim-ui personal' });
      expect(await flagOf(other, own.id)).toBe(true);
    });

    it('the flag agrees with the PATCH 403 for every persona', async () => {
      for (const user of [creator, other, admin]) {
        const team = await spaces.createSpace(ws, creator.keycloakId, {
          name: `claim-ui agree ${user.username}`,
          visibility: SpaceVisibility.TEAM,
        });
        const flag = await flagOf(user, team.id);
        const res = await patch(user, team.id, { visibility: 'personal' });
        expect(res.status === 200).toBe(flag);
        if (!flag) expect((await res.json()).message).toBe(CLAIM_MESSAGE);
      }
    });
  });
});
