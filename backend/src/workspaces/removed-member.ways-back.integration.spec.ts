import { randomUUID } from 'crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  INestApplication,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { __resetAccessListCacheForTests } from '../auth/access-list';
import { AuthService } from '../auth/auth.service';
import { PatService } from '../auth/pat.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { CalendarBridgeClient } from '../calendar/calendar-bridge.client';
import { grantToCreator, memberKeyFor } from '../common/mailbox/member-grants';
import { resolveMailboxScope } from '../common/mailbox/mailbox-scope';
import {
  BootstrapPruneRevertRecord,
  pruneForeignBootstrapMemberships,
  revertBootstrapPrune,
} from '../common/workspace/bootstrap-membership-prune';
import { MembershipService } from '../common/workspace/membership.service';
import { reviveAt } from '../common/workspace/membership-revocation';
import { PrismaService } from '../prisma/prisma.service';
import { MemberRemovalService } from '../provisioning/member-removal.service';
import {
  APP_CLOCK_BEHIND_MS,
  appClockOneYearBehind,
  background,
  Harness,
  openHarness,
  waitUntilBlockedBy,
  whileHolding,
  ZONES,
} from '../../test/removed-member-harness';
import { InvitesController } from './invites.controller';
import { WorkspacesController } from './workspaces.controller';
import { WorkspacesService } from './workspaces.service';

/**
 * EOREM-3, EOREM-5, EOREM-7 on a real PostgreSQL, as the runtime role, under
 * three session time zones: the ways back for a removed member, and nothing
 * else.
 *
 *   (a) an invitation created AFTER the removal, accepted, at the invitation's
 *       role; an older one is refused and left REVOKED;
 *   (b) an explicit admin re-add through the members API, decided after the
 *       removal;
 *   (c) the control plane's DELETE may carry `eventAt`; there is no member ADD
 *       route in this app (see the contract spec's route list).
 *
 * Each check is one predicate inside an UPDATE: these tests force the
 * overlaps (a lock held by a second session) instead of hoping for them.
 */
describe('the ways back for a removed member (EOREM-3, EOREM-5, EOREM-7)', () => {
  const SECRET = 'isolated-test-signing-key-not-a-live-credential';
  const config = new ConfigService({ JWT_SECRET: SECRET, EMAIL_OPS_TENANCY_ENABLED: 'true' });
  const jwt = new JwtService({ secret: SECRET });
  const bridge = { revokeKey: jest.fn() } as unknown as CalendarBridgeClient;
  const savedAccessList = process.env.EMAIL_OPS_ACCESS_LIST;
  let h: Harness;

  beforeAll(async () => {
    h = await openHarness('wb');
    process.env.EMAIL_OPS_ACCESS_LIST = 'nobody@not-on-the-list.example:OWNER';
    __resetAccessListCacheForTests();
  });
  afterAll(async () => {
    jest.useRealTimers();
    if (savedAccessList === undefined) delete process.env.EMAIL_OPS_ACCESS_LIST;
    else process.env.EMAIL_OPS_ACCESS_LIST = savedAccessList;
    __resetAccessListCacheForTests();
    await h?.close();
  });

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const invitation = (id: string) => h.admin.invitation.findUniqueOrThrow({ where: { id } });
  const codeOf = (error: unknown) =>
    ((error as ConflictException).getResponse?.() as { code?: string } | undefined)?.code;

  interface World {
    prisma: PrismaService;
    auth: AuthService;
    removal: MemberRemovalService;
    workspaces: WorkspacesService;
  }
  async function world(zone: (typeof ZONES)[number]): Promise<World> {
    const prisma = await h.runtime(zone);
    const membership = new MembershipService(prisma, config);
    const removal = new MemberRemovalService(prisma, bridge, config);
    return {
      prisma,
      auth: new AuthService(jwt, prisma),
      removal,
      workspaces: new WorkspacesService(prisma, membership, removal),
    };
  }

  /** An org with an owner and one member at `role`. */
  async function org(role: WorkspaceRole = WorkspaceRole.MEMBER) {
    const ws = await h.workspace();
    const owner = await h.user('owner');
    const ada = await h.user('ada');
    await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
    await h.member(ws, ada.keycloakId!, role);
    return { ws, owner, ada, key: ada.keycloakId! };
  }

  /** Another session "removes" the member right now: REVOKED, stamped by the database. */
  const removeNow = (ws: string, key: string) => (tx: any) =>
    tx.$executeRaw`
      UPDATE "memberships"
      SET "status" = 'REVOKED', "isDefault" = false,
          "revokedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE "workspaceId" = ${ws} AND "userKey" = ${key}`;
  const lockRow = (ws: string, key: string) => (tx: any) =>
    tx.$queryRaw`SELECT 1 FROM "memberships"
                 WHERE "workspaceId" = ${ws} AND "userKey" = ${key} FOR UPDATE`;

  /**
   * Run `operation` so that it reaches the member's row while a second session
   * holds it; that session then removes the member and commits BEFORE the
   * operation gets the row. Returns how the operation ended.
   */
  async function overtakenByRemoval<T>(
    ws: string,
    key: string,
    operation: () => Promise<T>,
  ): Promise<PromiseSettledResult<T>> {
    return whileHolding(h.admin, lockRow(ws, key), async (held) => {
      const pending = background(operation());
      await waitUntilBlockedBy(h.admin, held.pid);
      await sleep(5);
      await held.release(removeNow(ws, key));
      const [settled] = await Promise.allSettled([pending]);
      return settled;
    });
  }
  const reasonOf = (settled: PromiseSettledResult<unknown>) =>
    settled.status === 'rejected' ? settled.reason : undefined;

  describe.each(ZONES)('session TimeZone %s', (zone) => {
    let w: World;
    let app: INestApplication;
    let origin: string;

    beforeAll(async () => {
      w = await world(zone);
      const module = await Test.createTestingModule({
        controllers: [InvitesController, WorkspacesController],
        providers: [
          JwtStrategy,
          { provide: ConfigService, useValue: config },
          { provide: AuthService, useValue: w.auth },
          { provide: WorkspacesService, useValue: w.workspaces },
          { provide: MembershipService, useValue: new MembershipService(w.prisma, config) },
          { provide: PatService, useValue: new PatService(w.prisma) },
        ],
      }).compile();
      app = module.createNestApplication({ logger: false });
      await app.listen(0, '127.0.0.1');
      origin = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    });
    afterAll(async () => {
      await app?.close();
    });

    /** The real route: POST /invites/accept with the person's own session. */
    async function accept(user: User, token: string) {
      const session = (await w.auth.generateTokenForUser(user)).access_token;
      const res = await fetch(`${origin}/invites/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      return { status: res.status, body: (await res.json()) as any };
    }

    // ── (a) invitations ─────────────────────────────────────────────────────

    it('(a) an invitation created after the removal is the way back, at the INVITATION’s role', async () => {
      const { ws, owner, ada, key } = await org(WorkspaceRole.ADMIN);
      await w.removal.remove(ws, key);
      const removedAt = (await h.row(ws, key))!.revokedAt!;

      // A removed person may be invited again (a paused or active one may not).
      await sleep(3);
      const invite = await w.workspaces.invite(ws, owner, {
        email: ada.email,
        role: WorkspaceRole.VIEWER,
      });
      expect(await h.invitationCreatedAt(invite.id)).toBeGreaterThan(removedAt);

      const res = await accept(ada, invite.token!);
      expect(res.status).toBe(201);
      expect(res.body.workspace).toMatchObject({ workspace_id: ws, role: 'viewer' });
      // The invitation's role, not the ADMIN they had; the moment is cleared.
      expect(await h.row(ws, key)).toMatchObject({
        status: 'ACTIVE',
        role: 'VIEWER',
        revokedAt: null,
      });
      expect((await invitation(invite.id)).status).toBe('ACCEPTED');
    });

    it('(a) an invitation OLDER than the removal is refused, and the refusal commits it as REVOKED', async () => {
      const ws = await h.workspace();
      const owner = await h.user('owner');
      await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
      const sub = `kc-${h.tag}-late-${randomUUID().slice(0, 8)}`;
      const email = `late-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`;

      // Invited; then the control plane removes the subject, who has no user
      // row here yet, so the removal cannot find the invitation by email.
      const invite = await w.workspaces.invite(ws, owner, { email, role: WorkspaceRole.ADMIN });
      await sleep(3);
      await w.removal.remove(ws, sub);
      expect((await invitation(invite.id)).status).toBe('PENDING');
      expect(await h.row(ws, sub)).toMatchObject({ status: 'REVOKED', role: 'VIEWER' });

      // The sign-in identity gate does not count it: no user row is created.
      await expect(
        w.auth.validateKeycloakUser(sub, { email, email_verified: true }),
      ).rejects.toThrow();
      expect(await h.admin.user.findUnique({ where: { email } })).toBeNull();

      // The person reaches the app another way (here: the row exists), sees no
      // invitation to accept, and the old link is refused.
      const late = await h.admin.user.create({
        data: { id: randomUUID(), keycloakId: sub, email, username: sub },
      });
      expect(await w.workspaces.listMyInvites(late)).toEqual([]);
      const res = await accept(late, invite.token!);
      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/issued before you were removed/);
      // COMMITTED as revoked, although the request was refused.
      expect((await invitation(invite.id)).status).toBe('REVOKED');
      expect(await h.row(ws, sub)).toMatchObject({ status: 'REVOKED', role: 'VIEWER' });
      expect(await h.admin.membership.count({ where: { userKey: sub, status: 'ACTIVE' } })).toBe(0);
      // Nothing left to retry.
      expect((await accept(late, invite.token!)).status).toBe(400);
    });

    it('(a) the same invitation RE-ISSUED after the removal is the way back; the old link is dead', async () => {
      const ws = await h.workspace();
      const owner = await h.user('owner');
      await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
      const sub = `kc-${h.tag}-again-${randomUUID().slice(0, 8)}`;
      const email = `again-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`;
      const invite = await w.workspaces.invite(ws, owner, { email, role: WorkspaceRole.MEMBER });
      await sleep(3);
      await w.removal.remove(ws, sub);
      const removedAt = (await h.row(ws, sub))!.revokedAt!;

      await sleep(3);
      const reissued = (await w.workspaces.reissueInvite(ws, owner, invite.id))!;
      expect(await h.invitationCreatedAt(invite.id)).toBeGreaterThan(removedAt);
      // Now it admits the identity...
      const late = await w.auth.validateKeycloakUser(sub, { email, email_verified: true });
      expect((await w.workspaces.listMyInvites(late)).map((i) => i.id)).toEqual([invite.id]);
      // ...the old link finds nothing, and the new one seats them.
      expect((await accept(late, invite.token!)).status).toBe(404);
      expect((await accept(late, reissued.token!)).status).toBe(201);
      expect(await h.row(ws, sub)).toMatchObject({
        status: 'ACTIVE',
        role: 'MEMBER',
        revokedAt: null,
      });
    });

    it('a dead invitation never hides a live one into another workspace (identity gate)', async () => {
      const first = await h.workspace();
      const second = await h.workspace();
      const owner = await h.user('owner');
      await h.member(first, owner.keycloakId!, WorkspaceRole.OWNER);
      await h.member(second, owner.keycloakId!, WorkspaceRole.OWNER);
      const sub = `kc-${h.tag}-two-${randomUUID().slice(0, 8)}`;
      const email = `two-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`;
      await w.workspaces.invite(second, owner, { email }); // live, and the OLDER of the two
      await sleep(3);
      await w.workspaces.invite(first, owner, { email }); // dead after the removal below
      await sleep(3);
      await w.removal.remove(first, sub);
      const user = await w.auth.validateKeycloakUser(sub, { email, email_verified: true });
      expect((await w.workspaces.listMyInvites(user)).map((i) => i.workspace_id)).toEqual([second]);
    });

    it('a REVOKED row with NO moment is closed to every way back until it is removed again', async () => {
      const ws = await h.workspace();
      const owner = await h.user('owner');
      const ada = await h.user('ada');
      await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
      // Written by the previous backend: REVOKED, no moment.
      await h.member(ws, ada.keycloakId!, WorkspaceRole.MEMBER, MembershipStatus.REVOKED);
      const key = ada.keycloakId!;

      // A brand-new invitation: still refused (no moment is "before" it).
      const invite = await w.workspaces.invite(ws, owner, { email: ada.email });
      const res = await accept(ada, invite.token!);
      expect(res.status).toBe(403);
      expect((await invitation(invite.id)).status).toBe('REVOKED');
      // The admin re-add: 409.
      const readd = w.workspaces.updateMember(ws, owner, key, { status: MembershipStatus.ACTIVE });
      await expect(readd).rejects.toBeInstanceOf(ConflictException);
      expect(codeOf(await readd.catch((e) => e))).toBe('stale_membership_event');
      expect(await h.row(ws, key)).toMatchObject({ status: 'REVOKED', revokedAt: null });

      // The cure: remove again (it stamps the row), then either way back works.
      expect(await w.workspaces.removeMember(ws, owner, key)).toBe(false);
      expect((await h.row(ws, key))!.revokedAt).not.toBeNull();
      await sleep(3);
      const fresh = await w.workspaces.invite(ws, owner, { email: ada.email });
      expect((await accept(ada, fresh.token!)).status).toBe(201);
      expect(await h.row(ws, key)).toMatchObject({ status: 'ACTIVE', revokedAt: null });
    });

    it('the compare is strict: the very millisecond of the removal is not "after" it', async () => {
      const { ws, owner, ada, key } = await org();
      await w.removal.remove(ws, key);
      const removedAt = (await h.row(ws, key))!.revokedAt!;

      // An invitation stamped in the same millisecond as the removal.
      const invite = await w.workspaces.invite(ws, owner, { email: ada.email });
      await h.admin.$executeRaw`
        UPDATE "invitations" AS i SET "createdAt" = m."revokedAt"
        FROM "memberships" AS m
        WHERE i."id" = ${invite.id} AND m."workspaceId" = ${ws} AND m."userKey" = ${key}`;
      expect(await h.invitationCreatedAt(invite.id)).toBe(removedAt);
      expect(await w.workspaces.listMyInvites(ada)).toEqual([]);
      expect((await accept(ada, invite.token!)).status).toBe(403);
      expect(await h.row(ws, key)).toMatchObject({ status: 'REVOKED', revokedAt: removedAt });

      // A re-add decided at that same millisecond (and inside it: the moment
      // is cut to the column's precision, so 0.4 ms later is still the same).
      const at = (plusMs: number) =>
        new Date(removedAt + plusMs).toISOString().replace('Z', plusMs === 0 ? '400' : '000');
      await expect(
        reviveAt(w.prisma, { workspaceId: ws, userKey: key, decidedAt: at(0) }),
      ).resolves.toBe(false);
      expect(await h.row(ws, key)).toMatchObject({ status: 'REVOKED' });
      // One millisecond later it is.
      await expect(
        reviveAt(w.prisma, { workspaceId: ws, userKey: key, decidedAt: at(1) }),
      ).resolves.toBe(true);
      expect(await h.row(ws, key)).toMatchObject({ status: 'ACTIVE', revokedAt: null });
    });

    it('a control-plane eventAt AHEAD of the clock holds every way back until it passes', async () => {
      const { ws, owner, ada, key } = await org();
      const ahead = new Date(Math.floor(await h.dbNow()) + 4_500);
      await w.removal.remove(ws, key, { eventAt: ahead });

      const invite = await w.workspaces.invite(ws, owner, { email: ada.email });
      expect((await accept(ada, invite.token!)).status).toBe(403);
      await expect(
        w.workspaces.updateMember(ws, owner, key, { status: MembershipStatus.ACTIVE }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(await h.row(ws, key)).toMatchObject({ status: 'REVOKED', revokedAt: ahead.getTime() });
    });

    it('an eventAt inside the bound holds the ways back only until it has passed', async () => {
      const { ws, owner, key } = await org();
      await w.removal.remove(ws, key, { eventAt: new Date(Math.floor(await h.dbNow()) + 1_500) });
      await expect(
        w.workspaces.updateMember(ws, owner, key, { status: MembershipStatus.ACTIVE }),
      ).rejects.toBeInstanceOf(ConflictException);
      await sleep(1_700);
      await w.workspaces.updateMember(ws, owner, key, { status: MembershipStatus.ACTIVE });
      expect(await h.row(ws, key)).toMatchObject({ status: 'ACTIVE', revokedAt: null });
    });

    // ── round 2: one person, two membership keys ──────────────────────────

    it('a removal on record under EITHER key of the person decides every way back', async () => {
      const ws = await h.workspace();
      const owner = await h.user('owner');
      const ada = await h.user('ada'); // linked: User.id and a Keycloak subject
      const [id, sub] = [ada.id, ada.keycloakId!];
      await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
      const setRemoved = (key: string, when: 'long ago' | 'ahead') =>
        h.admin.$executeRaw`
          INSERT INTO "memberships" ("userKey", "workspaceId", "role", "status", "revokedAt")
          VALUES (${key}, ${ws}, 'MEMBER', 'REVOKED',
                  CASE WHEN ${when} = 'ahead'
                       THEN (clock_timestamp() AT TIME ZONE 'UTC') + interval '1 hour'
                       ELSE TIMESTAMP '2020-01-01 00:00:00' END)
          ON CONFLICT ("userKey", "workspaceId") DO UPDATE
          SET "status" = 'REVOKED', "revokedAt" = EXCLUDED."revokedAt"`;
      // Removed long ago under the subject; the removal that counts is under the legacy id.
      await setRemoved(sub, 'long ago');
      await setRemoved(id, 'ahead');

      const stale = await w.workspaces.invite(ws, owner, { email: ada.email });
      expect(await w.workspaces.listMyInvites(ada)).toEqual([]);
      expect((await accept(ada, stale.token!)).status).toBe(403);
      expect((await invitation(stale.id)).status).toBe('REVOKED');
      const refused = await w.workspaces
        .updateMember(ws, owner, sub, { status: MembershipStatus.ACTIVE })
        .catch((error) => error);
      expect(refused).toBeInstanceOf(ConflictException);
      expect(codeOf(refused)).toBe('stale_membership_event');
      expect(await h.row(ws, sub)).toMatchObject({ status: 'REVOKED' });
      expect(await h.row(ws, id)).toMatchObject({ status: 'REVOKED' });

      // Both removals in the past: the same two ways back work again.
      await setRemoved(id, 'long ago');
      const fresh = await w.workspaces.invite(ws, owner, { email: ada.email });
      expect((await w.workspaces.listMyInvites(ada)).map((i) => i.id)).toEqual([fresh.id]);
      expect((await accept(ada, fresh.token!)).status).toBe(201);
      expect(await h.row(ws, sub)).toMatchObject({ status: 'ACTIVE', revokedAt: null });
      await setRemoved(sub, 'long ago');
      await w.workspaces.updateMember(ws, owner, sub, { status: MembershipStatus.ACTIVE });
      expect(await h.row(ws, sub)).toMatchObject({ status: 'ACTIVE', revokedAt: null });
    });

    it('an accept creates no row under the new key while a newer removal stands under the old one', async () => {
      const ws = await h.workspace();
      const owner = await h.user('owner');
      const ada = await h.user('ada');
      await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
      // Only the legacy row exists, REVOKED after the invitation below was issued.
      const invite = await w.workspaces.invite(ws, owner, { email: ada.email });
      await h.admin.$executeRaw`
        INSERT INTO "memberships" ("userKey", "workspaceId", "role", "status", "revokedAt")
        VALUES (${ada.id}, ${ws}, 'MEMBER', 'REVOKED', (clock_timestamp() AT TIME ZONE 'UTC'))`;
      expect((await accept(ada, invite.token!)).status).toBe(403);
      expect(await h.row(ws, ada.keycloakId!)).toBeNull();
      expect((await invitation(invite.id)).status).toBe('REVOKED');

      // An invitation issued after that removal is the way back, under the canonical key.
      await sleep(5);
      const fresh = await w.workspaces.invite(ws, owner, { email: ada.email });
      expect((await accept(ada, fresh.token!)).status).toBe(201);
      expect(await h.row(ws, ada.keycloakId!)).toMatchObject({ status: 'ACTIVE', role: 'MEMBER' });
    });

    // ── who may issue, and when the invitation counts from ────────────────

    it('stamps a new, a refreshed and a re-issued invitation with the database clock', async () => {
      const { ws, owner } = await org();
      const email = `new-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`;
      const window = async <T>(fn: () => Promise<T>) => {
        const before = await h.dbNow();
        const result = await fn();
        return { result, before: Math.floor(before) - 1, after: Math.ceil(await h.dbNow()) + 1 };
      };
      const day = 86_400_000;

      const created = await window(() => w.workspaces.invite(ws, owner, { email }));
      const id = created.result.id;
      let at = await h.invitationCreatedAt(id);
      expect(at).toBeGreaterThanOrEqual(created.before);
      expect(at).toBeLessThanOrEqual(created.after);
      // The view carries the same moments, and the expiry is 14 days after it.
      expect(Date.parse(created.result.created_at)).toBe(at);
      expect(Date.parse(created.result.expires_at!) - at).toBe(14 * day);

      await sleep(5);
      const refreshed = await window(() => w.workspaces.invite(ws, owner, { email }));
      expect(refreshed.result.id).toBe(id);
      at = await h.invitationCreatedAt(id);
      expect(at).toBeGreaterThanOrEqual(refreshed.before);
      expect(at).toBeLessThanOrEqual(refreshed.after);

      await sleep(5);
      const reissued = await window(() => w.workspaces.reissueInvite(ws, owner, id));
      at = await h.invitationCreatedAt(id);
      expect(at).toBeGreaterThanOrEqual(reissued.before);
      expect(at).toBeLessThanOrEqual(reissued.after);
      expect(Date.parse(reissued.result!.expires_at!) - at).toBe(14 * day);
    });

    it('an admin who is being removed cannot leave an invitation behind', async () => {
      const { ws, ada, key } = await org(WorkspaceRole.ADMIN);
      const email = `friend-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`;

      // The removal holds Ada's row; her invitation has passed the first role
      // check and now waits for that row.
      const inviting = await overtakenByRemoval(ws, key, () =>
        w.workspaces.invite(ws, ada, { email }),
      );
      expect(reasonOf(inviting)).toBeInstanceOf(ForbiddenException);
      expect(await h.admin.invitation.count({ where: { workspaceId: ws, email } })).toBe(0);
    });

    it('an invitation an admin commits while their removal waits is OLDER than that removal', async () => {
      const { ws, ada, key } = await org(WorkspaceRole.ADMIN);
      const email = ada.email; // the worst case: an invitation to herself
      const id = randomUUID();
      // What the issuing transaction does: hold her own row FOR SHARE, write the
      // invitation with the database clock, commit.
      await whileHolding(
        h.admin,
        async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "memberships"
                             WHERE "workspaceId" = ${ws} AND "userKey" = ${key} FOR SHARE`;
          await tx.$executeRaw`
            INSERT INTO "invitations" ("id", "workspaceId", "email", "role", "tokenHash", "status",
                                       "invitedByKey", "createdAt", "expiresAt")
            VALUES (${id}, ${ws}, ${email}, 'OWNER', ${randomUUID()}, 'PENDING', ${key},
                    (clock_timestamp() AT TIME ZONE 'UTC'),
                    (clock_timestamp() AT TIME ZONE 'UTC') + interval '14 days')`;
        },
        async (issuing) => {
          const removing = background(w.removal.remove(ws, key));
          await waitUntilBlockedBy(h.admin, issuing.pid);
          await sleep(20);
          await issuing.release();
          await removing;
        },
      );

      // The removal's moment is read after the wait, so it is the later one,
      // and the invitation went with the removal anyway (it was to her email).
      expect((await h.row(ws, key))!.revokedAt!).toBeGreaterThan(await h.invitationCreatedAt(id));
      expect((await invitation(id)).status).toBe('REVOKED');
    });

    it('a re-issue is held to the issuer’s rank, and invite still refuses ACTIVE and SUSPENDED people', async () => {
      const { ws, owner, ada, key } = await org(WorkspaceRole.ADMIN);
      const email = `boss-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`;
      const invite = await w.workspaces.invite(ws, owner, { email, role: WorkspaceRole.OWNER });
      // An ADMIN may not re-issue (that is: issue) an OWNER invitation.
      await expect(w.workspaces.reissueInvite(ws, ada, invite.id)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(w.workspaces.reissueInvite(ws, owner, invite.id)).resolves.toMatchObject({
        id: invite.id,
      });

      await expect(w.workspaces.invite(ws, owner, { email: ada.email })).rejects.toThrow(
        /already a member/,
      );
      await w.workspaces.updateMember(ws, owner, key, { status: MembershipStatus.SUSPENDED });
      await expect(w.workspaces.invite(ws, owner, { email: ada.email })).rejects.toThrow(
        /suspended membership/,
      );
    });

    // ── (b) the explicit admin re-add ───────────────────────────────────────

    it('(b) an admin re-adds a removed member through the members API', async () => {
      const { ws, owner, key } = await org(WorkspaceRole.MANAGER);
      const bob = await h.user('bob');
      await h.member(ws, bob.keycloakId!, WorkspaceRole.OWNER);
      await w.removal.remove(ws, key);
      await w.removal.remove(ws, bob.keycloakId!);

      // The re-add: ACTIVE, the moment cleared, the role kept...
      await sleep(3);
      const readded = await w.workspaces.updateMember(ws, owner, key, {
        status: MembershipStatus.ACTIVE,
      });
      expect(readded).toMatchObject({ user_key: key, status: 'active', role: 'manager' });
      expect(await h.row(ws, key)).toMatchObject({
        status: 'ACTIVE',
        role: 'MANAGER',
        revokedAt: null,
      });
      // ...or set in the same request.
      const asViewer = await w.workspaces.updateMember(ws, owner, bob.keycloakId!, {
        status: MembershipStatus.ACTIVE,
        role: WorkspaceRole.VIEWER,
      });
      expect(asViewer).toMatchObject({ status: 'active', role: 'viewer' });

      // Rank still holds: an ADMIN cannot re-add a removed OWNER.
      const carol = await h.user('carol');
      const admin = await h.user('admin');
      await h.member(ws, carol.keycloakId!, WorkspaceRole.OWNER);
      await h.member(ws, admin.keycloakId!, WorkspaceRole.ADMIN);
      await w.removal.remove(ws, carol.keycloakId!);
      await expect(
        w.workspaces.updateMember(ws, admin, carol.keycloakId!, {
          status: MembershipStatus.ACTIVE,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(await h.row(ws, carol.keycloakId!)).toMatchObject({ status: 'REVOKED' });
    });

    it('(b) a re-add that waits behind a NEWER removal is refused (the moment is the request’s)', async () => {
      const { ws, owner, key } = await org();
      await w.removal.remove(ws, key);
      await sleep(3);

      // The re-add is asked for now; before its UPDATE gets the row, another
      // removal of the same person commits.
      const readding = await overtakenByRemoval(ws, key, () =>
        w.workspaces.updateMember(ws, owner, key, { status: MembershipStatus.ACTIVE }),
      );
      const error = reasonOf(readding);
      expect(error).toBeInstanceOf(ConflictException);
      expect(codeOf(error)).toBe('stale_membership_event');
      expect(await h.row(ws, key)).toMatchObject({ status: 'REVOKED' });
    });

    // ── EOREM-5: suspend / resume ───────────────────────────────────────────

    it('suspend and resume work, and last-owner protection is unchanged', async () => {
      const { ws, owner, key } = await org();
      await expect(
        w.workspaces.updateMember(ws, owner, key, { status: MembershipStatus.SUSPENDED }),
      ).resolves.toMatchObject({ status: 'suspended' });
      await expect(
        w.workspaces.updateMember(ws, owner, key, { status: MembershipStatus.ACTIVE }),
      ).resolves.toMatchObject({ status: 'active' });
      expect(await h.row(ws, key)).toMatchObject({ status: 'ACTIVE', revokedAt: null });

      for (const patch of [
        { status: MembershipStatus.SUSPENDED },
        { status: MembershipStatus.REVOKED },
        { role: WorkspaceRole.ADMIN },
      ]) {
        await expect(
          w.workspaces.updateMember(ws, owner, owner.keycloakId!, patch),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(await h.row(ws, owner.keycloakId!)).toMatchObject({ status: 'ACTIVE', role: 'OWNER' });
    });

    it.each([
      ['a suspend', MembershipStatus.ACTIVE, { status: MembershipStatus.SUSPENDED }],
      ['a resume', MembershipStatus.SUSPENDED, { status: MembershipStatus.ACTIVE }],
      ['a role change', MembershipStatus.ACTIVE, { role: WorkspaceRole.ADMIN }],
    ])(
      '%s that a removal overtakes is a 409 and never overwrites REVOKED',
      async (_label, start, patch) => {
        const ws = await h.workspace();
        const owner = await h.user('owner');
        const ada = await h.user('ada');
        const key = ada.keycloakId!;
        await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
        await h.member(ws, key, WorkspaceRole.MEMBER, start);

        // The change has read the row; a removal commits before its write.
        const changing = await overtakenByRemoval(ws, key, () =>
          w.workspaces.updateMember(ws, owner, key, patch),
        );
        const error = reasonOf(changing);
        expect(error).toBeInstanceOf(ConflictException);
        expect(codeOf(error)).toMatch(/^(membership_status_changed|stale_membership_event)$/);
        const row = (await h.row(ws, key))!;
        expect(row).toMatchObject({ status: 'REVOKED', role: 'MEMBER' });
        expect(row.revokedAt).not.toBeNull();
      },
    );

    it('PATCH status=revoked is the removal itself (one function writes REVOKED)', async () => {
      const { ws, owner, ada, key } = await org();
      const mailbox = await h.admin.mailboxAccount.create({
        data: {
          workspaceId: ws,
          emailAddress: `desk-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`,
          provider: 'stalwart',
          ownerKind: 'SHARED',
          kind: 'shared',
        },
      });
      await h.admin.mailboxGrant.create({
        data: { workspaceId: ws, memberKey: key, mailboxAccountId: mailbox.id },
      });
      const token = await new PatService(w.prisma).createPat(ada.id, 'cli', {
        scopes: ['mail:read'],
        expiresAt: new Date(Date.now() + 86_400_000),
        workspaceId: ws,
      });
      const invite = await h.admin.invitation.create({
        data: { workspaceId: ws, email: ada.email, tokenHash: randomUUID(), invitedByKey: 'seed' },
      });

      await expect(
        w.workspaces.updateMember(ws, owner, key, {
          status: MembershipStatus.REVOKED,
          role: WorkspaceRole.ADMIN,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      const before = await h.dbNow();
      const view = await w.workspaces.updateMember(ws, owner, key, {
        status: MembershipStatus.REVOKED,
      });
      expect(view).toMatchObject({ user_key: key, status: 'revoked' });
      const row = (await h.row(ws, key))!;
      expect(row.status).toBe('REVOKED');
      expect(row.revokedAt!).toBeGreaterThanOrEqual(Math.floor(before) - 1);
      expect(await h.admin.mailboxGrant.count({ where: { workspaceId: ws, memberKey: key } })).toBe(
        0,
      );
      expect(
        (await h.admin.personalAccessToken.findUniqueOrThrow({ where: { id: token.id } }))
          .revokedAt,
      ).not.toBeNull();
      expect((await invitation(invite.id)).status).toBe('REVOKED');
    });

    // ── EOREM-7: every reader treats REVOKED as "not a member" ──────────────

    it('readers: a REVOKED row is not on the roster, has no grants, no plan, no mailbox', async () => {
      const { ws, owner, ada, key } = await org();
      const never = `kc-never-${randomUUID()}`;
      const mailbox = await h.admin.mailboxAccount.create({
        data: {
          workspaceId: ws,
          emailAddress: `desk-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`,
          provider: 'stalwart',
          ownerKind: 'SHARED',
          kind: 'shared',
        },
      });
      const grant = { mailboxIds: [mailbox.id], agentIds: [] };

      // While she is a member: on the roster, grantable, plannable.
      expect((await w.workspaces.listMembers(ws, owner)).map((m) => m.user_key)).toContain(key);
      await expect(w.workspaces.setMemberGrants(ws, owner, key, grant)).resolves.toMatchObject({
        mailbox_ids: [mailbox.id],
      });
      await expect(w.workspaces.removalPlan(ws, owner, key)).resolves.toMatchObject({
        member: true,
      });

      await w.removal.remove(ws, key);
      await w.removal.remove(ws, never); // a subject with no row: a REVOKED row too
      const removedAt = (await h.row(ws, key))!.revokedAt!;

      const roster = await w.workspaces.listMembers(ws, owner);
      expect(roster.map((m) => m.user_key)).toEqual([owner.keycloakId]);
      expect(roster.every((m) => m.status === 'active')).toBe(true);
      await expect(w.workspaces.getMemberGrants(ws, owner, key)).resolves.toBeNull();
      await expect(w.workspaces.setMemberGrants(ws, owner, key, grant)).resolves.toBeNull();
      expect(await h.admin.mailboxGrant.count({ where: { workspaceId: ws, memberKey: key } })).toBe(
        0,
      );
      await expect(w.workspaces.removalPlan(ws, owner, key)).resolves.toBeNull();
      await expect(w.removal.plan(ws, key)).resolves.toMatchObject({ member: false });
      // Every change other than the re-add answers "no such member" and writes nothing.
      await expect(
        w.workspaces.updateMember(ws, owner, key, { role: WorkspaceRole.ADMIN }),
      ).resolves.toBeNull();
      await expect(
        w.workspaces.updateMember(ws, owner, key, { status: MembershipStatus.SUSPENDED }),
      ).resolves.toBeNull();
      expect(await h.row(ws, key)).toMatchObject({ status: 'REVOKED', role: 'MEMBER' });
      // A second DELETE answers "no such member", and still moves the moment.
      await sleep(3);
      await expect(w.workspaces.removeMember(ws, owner, key)).resolves.toBe(false);
      expect((await h.row(ws, key))!.revokedAt!).toBeGreaterThan(removedAt);
      // She can no longer see the roster herself.
      await expect(w.workspaces.listMembers(ws, ada)).rejects.toBeInstanceOf(ForbiddenException);

      await w.prisma.withWorkspace(ws, key, async (tx) => {
        // Nothing is granted to a removed creator (the row is still there to hang it on).
        expect(await memberKeyFor(tx, ws, key)).toBeNull();
        await grantToCreator(tx, ws, key, { mailboxAccountId: mailbox.id, ownerKind: 'SHARED' });
        // The scope every service path resolves (scheduler, approval replays): governed and empty.
        expect(await resolveMailboxScope(tx as any, ws, key)).toMatchObject({
          governed: true,
          unrestricted: false,
          ids: [],
        });
      });
      expect(await h.admin.mailboxGrant.count({ where: { workspaceId: ws, memberKey: key } })).toBe(
        0,
      );
    });

    it('a grant written while the member is being removed does not land on the REVOKED row', async () => {
      const { ws, owner, key } = await org();
      const mailbox = await h.admin.mailboxAccount.create({
        data: {
          workspaceId: ws,
          emailAddress: `desk-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`,
          provider: 'stalwart',
          ownerKind: 'SHARED',
          kind: 'shared',
        },
      });
      const granting = await overtakenByRemoval(ws, key, () =>
        w.workspaces.setMemberGrants(ws, owner, key, { mailboxIds: [mailbox.id], agentIds: [] }),
      );
      expect(granting).toEqual({ status: 'fulfilled', value: null });
      expect(await h.admin.mailboxGrant.count({ where: { workspaceId: ws, memberKey: key } })).toBe(
        0,
      );
    });

    // ── the operator prune (a writer of REVOKED, and its undo) ──────────────

    it('the bootstrap prune stamps what it revokes, and its undo carries the same predicate', async () => {
      const ws = await h.workspace();
      const a = await h.user('cust-a');
      const b = await h.user('cust-b');
      const c = await h.user('cust-c');
      await h.member(ws, a.keycloakId!, WorkspaceRole.OWNER, MembershipStatus.ACTIVE, {
        isDefault: true,
      });
      await h.member(ws, b.keycloakId!, WorkspaceRole.MEMBER, MembershipStatus.SUSPENDED);
      await h.member(ws, c.keycloakId!, WorkspaceRole.MEMBER);

      let record: BootstrapPruneRevertRecord | undefined;
      const before = await h.dbNow();
      const result = await pruneForeignBootstrapMemberships(w.prisma, {
        bootstrapWorkspaceId: ws,
        bootstrapDomains: 'operator.example.com',
        apply: true,
        writeRevertRecord: (r) => {
          record = JSON.parse(JSON.stringify(r));
        },
      });
      const after = await h.dbNow();
      expect(result.revoke.map((r) => r.userKey).sort()).toEqual(
        [a.keycloakId, b.keycloakId, c.keycloakId].sort(),
      );
      for (const user of [a, b, c]) {
        const row = (await h.row(ws, user.keycloakId!))!;
        expect(row).toMatchObject({ status: 'REVOKED', isDefault: false });
        expect(row.revokedAt!).toBeGreaterThanOrEqual(Math.floor(before) - 1);
        expect(row.revokedAt!).toBeLessThanOrEqual(Math.ceil(after) + 1);
      }

      // One of them has no moment (as if the previous backend had revoked it).
      await h.admin.membership.update({
        where: { userKey_workspaceId: { userKey: c.keycloakId!, workspaceId: ws } },
        data: { revokedAt: null },
      });
      await sleep(3);
      const out = await revertBootstrapPrune(w.prisma, record);
      expect(out.restored.sort()).toEqual([a.keycloakId, b.keycloakId].sort());
      expect(out.skipped).toEqual([c.keycloakId]);
      expect(await h.row(ws, a.keycloakId!)).toMatchObject({
        status: 'ACTIVE',
        isDefault: true,
        revokedAt: null,
      });
      expect(await h.row(ws, b.keycloakId!)).toMatchObject({
        status: 'SUSPENDED',
        revokedAt: null,
      });
      expect(await h.row(ws, c.keycloakId!)).toMatchObject({ status: 'REVOKED', revokedAt: null });
    });
  });

  // The application clock is a year behind the database's: an invitation
  // stamped by `new Date()` would look a year OLDER than a removal made today
  // and could never bring anyone back (or, with the skew the other way, would
  // outrank a removal it predates).
  describe('with the app clock a year behind the database clock', () => {
    let w: World;
    beforeAll(async () => {
      w = await world('UTC');
    });
    beforeEach(() => appClockOneYearBehind());
    afterEach(() => jest.useRealTimers());

    it('a new, a refreshed and a re-issued invitation each outrank an earlier removal', async () => {
      expect(Date.now()).toBeLessThan((await h.dbNow()) - APP_CLOCK_BEHIND_MS / 2);
      const ws = await h.workspace();
      const owner = await h.user('owner');
      await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);

      const cases: Array<[string, (email: string) => Promise<{ id: string; token: string }>]> = [
        ['new', async (email) => w.workspaces.invite(ws, owner, { email }) as any],
        [
          'refreshed',
          async (email) => {
            // Pending from long before the removal, then invited again.
            const old = await w.workspaces.invite(ws, owner, { email });
            await h.admin.$executeRaw`
              UPDATE "invitations" SET "createdAt" = "createdAt" - interval '30 days'
              WHERE "id" = ${old.id}`;
            return w.workspaces.invite(ws, owner, { email }) as any;
          },
        ],
        [
          're-issued',
          async (email) => {
            const old = await w.workspaces.invite(ws, owner, { email });
            await h.admin.$executeRaw`
              UPDATE "invitations" SET "createdAt" = "createdAt" - interval '30 days'
              WHERE "id" = ${old.id}`;
            return (await w.workspaces.reissueInvite(ws, owner, old.id)) as any;
          },
        ],
      ];
      for (const [label, issue] of cases) {
        const ada = await h.user(`ada-${label}`);
        await h.member(ws, ada.keycloakId!);
        await w.removal.remove(ws, ada.keycloakId!);
        const removedAt = (await h.row(ws, ada.keycloakId!))!.revokedAt!;
        await new Promise((resolve) => setTimeout(resolve, 3));
        const invite = await issue(ada.email);
        expect([label, (await h.invitationCreatedAt(invite.id)) > removedAt]).toEqual([
          label,
          true,
        ]);
        await expect(w.workspaces.acceptInvite(ada, invite.token)).resolves.toMatchObject({
          workspace_id: ws,
        });
        expect(await h.row(ws, ada.keycloakId!)).toMatchObject({ status: 'ACTIVE' });
      }
    });

    it('an admin re-add is decided by the database clock, not this node’s', async () => {
      const ws = await h.workspace();
      const owner = await h.user('owner');
      const ada = await h.user('ada');
      await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
      await h.member(ws, ada.keycloakId!);
      await w.removal.remove(ws, ada.keycloakId!);
      await new Promise((resolve) => setTimeout(resolve, 3));
      // With the app clock as the moment, "a year ago" would be before the removal: 409.
      await expect(
        w.workspaces.updateMember(ws, owner, ada.keycloakId!, { status: MembershipStatus.ACTIVE }),
      ).resolves.toMatchObject({ status: 'active' });
    });
  });
});
