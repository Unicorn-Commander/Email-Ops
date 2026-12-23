import { randomUUID } from 'crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, WorkspaceRole } from '@prisma/client';
import { CalendarBridgeClient } from '../calendar/calendar-bridge.client';
import { PrismaService } from '../prisma/prisma.service';
import {
  carryRemovals,
  DB_NOW,
  issueInvitation,
  readDbNow,
  reviveAt,
  reviveByInvitation,
  writeRevoked,
  writeRevokedIfStatus,
} from '../common/workspace/membership-revocation';
import { erasePerson } from '../ops/person-erasure';
import { Harness, openHarness, ZONES } from '../../test/removed-member-harness';
import { MemberAddService } from './member-add.service';
import { MemberRemovalService } from './member-removal.service';

/**
 * EO-MEMBER-ADD-1 on a real PostgreSQL, as the runtime role, under three
 * session time zones: the mark (`revokedSource`) says who removed a person,
 * and the control plane's member ADD opens only what the control plane closed.
 */
describe('the control-plane member ADD and the removal mark (EO-MEMBER-ADD-1)', () => {
  const bridge = { revokeKey: jest.fn(async () => undefined) } as unknown as CalendarBridgeClient;
  const config = new ConfigService({ EMAIL_OPS_TENANCY_ENABLED: 'true' });
  let h: Harness;

  beforeAll(async () => {
    h = await openHarness('ma');
  });
  afterAll(async () => {
    await h?.close();
  });

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const codeOf = (error: unknown) =>
    ((error as ConflictException).getResponse?.() as { code?: string } | undefined)?.code;

  /** The row as it really is, with the mark. */
  async function raw(ws: string, key: string) {
    const rows = await h.admin.$queryRaw<
      { status: string; role: string; source: string | null; revokedAt: number | null }[]
    >`SELECT "status"::text AS "status", "role"::text AS "role",
             "revokedSource"::text AS "source",
             (extract(epoch FROM ("revokedAt" AT TIME ZONE 'UTC')) * 1000)::float8 AS "revokedAt"
      FROM "memberships" WHERE "workspaceId" = ${ws} AND "userKey" = ${key}`;
    return rows[0] ?? null;
  }
  const audits = (ws: string) =>
    h.admin.membershipControlPlaneAudit.findMany({
      where: { workspaceId: ws },
      orderBy: { createdAt: 'asc' },
    });

  describe.each(ZONES)('session TimeZone %s', (zone) => {
    let prisma: PrismaService;
    let removal: MemberRemovalService;
    let adder: MemberAddService;

    beforeAll(async () => {
      prisma = await h.runtime(zone);
      removal = new MemberRemovalService(prisma, bridge, config);
      adder = new MemberAddService(prisma);
    });

    /** A workspace with an owner and one member `ada` at `role`. */
    async function org(role: WorkspaceRole = WorkspaceRole.ADMIN) {
      const ws = await h.workspace();
      const owner = await h.user('owner');
      const ada = await h.user('ada');
      await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
      await h.member(ws, ada.keycloakId!, role);
      return { ws, owner, ada, key: ada.keycloakId! };
    }
    /** An eventAt safely after "now" on the database clock (inside the 5 s bound). */
    const later = async (ms = 1500) => new Date((await h.dbNow()) + ms);
    const inApp = (ws: string, key: string) => removal.remove(ws, key, { protectLastOwner: true });
    const viaControlPlane = (ws: string, key: string, eventAt: Date | null = null) =>
      removal.remove(ws, key, { lastOwnerConflict409: true, controlPlane: true, eventAt });

    it('in-app removal, then ADD: 409 workspace_removed and the row is unchanged', async () => {
      const { ws, key } = await org();
      await inApp(ws, key);
      const before = await raw(ws, key);
      expect(before).toMatchObject({ status: 'REVOKED', source: 'WORKSPACE' });

      const failure = await adder
        .add(ws, key, WorkspaceRole.MEMBER, await later())
        .catch((error) => error);
      expect(failure).toBeInstanceOf(ConflictException);
      expect(codeOf(failure)).toBe('workspace_removed');
      // No detail about who removed the person.
      expect(JSON.stringify((failure as ConflictException).getResponse())).not.toMatch(
        /control|workspace admin|source/i,
      );
      expect(await raw(ws, key)).toEqual(before);
    });

    it('control-plane removal, then a later ADD: open at the REQUESTED role, mark cleared', async () => {
      const { ws, key } = await org(WorkspaceRole.ADMIN);
      await viaControlPlane(ws, key);
      expect(await raw(ws, key)).toMatchObject({ status: 'REVOKED', source: 'CONTROL_PLANE' });

      const answer = await adder.add(ws, key, WorkspaceRole.VIEWER, await later());
      expect(answer).toEqual({ workspace_id: ws, subject: key, role: 'viewer', status: 'active' });
      expect(await raw(ws, key)).toMatchObject({
        status: 'ACTIVE',
        role: 'VIEWER',
        source: null,
        revokedAt: null,
      });
    });

    it('control-plane removal, then in-app removal: WORKSPACE (also an ADD is then refused)', async () => {
      const { ws, key } = await org();
      await viaControlPlane(ws, key);
      await sleep(3);
      await inApp(ws, key);
      expect(await raw(ws, key)).toMatchObject({ status: 'REVOKED', source: 'WORKSPACE' });
      await expect(adder.add(ws, key, WorkspaceRole.MEMBER, await later())).rejects.toMatchObject({
        response: { code: 'workspace_removed' },
      });
    });

    it('in-app removal, then control-plane removal: still WORKSPACE, the moment still moves', async () => {
      const { ws, key } = await org();
      await inApp(ws, key);
      const first = await raw(ws, key);
      await sleep(3);
      await viaControlPlane(ws, key);
      const second = await raw(ws, key);
      expect(second).toMatchObject({ status: 'REVOKED', source: 'WORKSPACE' });
      expect(second!.revokedAt!).toBeGreaterThan(first!.revokedAt!);
      await expect(adder.add(ws, key, WorkspaceRole.MEMBER, await later())).rejects.toMatchObject({
        response: { code: 'workspace_removed' },
      });
    });

    it('a NULL row (REVOKED before the column existed): ADD is 409; control-plane removal keeps NULL; ADD is still 409', async () => {
      const { ws, key } = await org();
      // The shape an old row has: REVOKED, a moment, no mark.
      await h.admin.$executeRaw`UPDATE "memberships" SET "status" = 'REVOKED',
        "revokedAt" = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour', "revokedSource" = NULL
        WHERE "workspaceId" = ${ws} AND "userKey" = ${key}`;
      const before = await raw(ws, key);
      await expect(adder.add(ws, key, WorkspaceRole.MEMBER, await later())).rejects.toMatchObject({
        response: { code: 'workspace_removed' },
      });
      expect(await raw(ws, key)).toEqual(before);

      await viaControlPlane(ws, key);
      expect(await raw(ws, key)).toMatchObject({ status: 'REVOKED', source: null });
      await expect(adder.add(ws, key, WorkspaceRole.MEMBER, await later())).rejects.toMatchObject({
        response: { code: 'workspace_removed' },
      });
    });

    it('a control-plane removal of a person with no row, or an ACTIVE row, writes CONTROL_PLANE', async () => {
      const { ws, key } = await org();
      const stranger = `kc-${h.tag}-stranger-${randomUUID().slice(0, 8)}`;
      await viaControlPlane(ws, stranger);
      expect(await raw(ws, stranger)).toMatchObject({ status: 'REVOKED', source: 'CONTROL_PLANE' });
      await viaControlPlane(ws, key);
      expect(await raw(ws, key)).toMatchObject({ source: 'CONTROL_PLANE' });
      // A repeat keeps it (CONTROL_PLANE stays CONTROL_PLANE).
      await viaControlPlane(ws, key);
      expect(await raw(ws, key)).toMatchObject({ source: 'CONTROL_PLANE' });
    });

    // EO-MEMBER-ADD-1 review: the statements the PREVIOUS image ran (taken from
    // main before this lane): they never name "revokedSource".
    const oldReopen = (ws: string, key: string) =>
      prisma.withWorkspace(ws, null, (tx) =>
        tx.$executeRaw`UPDATE "memberships" AS m
          SET "status" = 'ACTIVE', "revokedAt" = NULL
          WHERE m."workspaceId" = ${ws} AND m."userKey" = ${key}`,
      );
    const oldRemove = (ws: string, key: string) =>
      prisma.withWorkspace(ws, null, (tx) =>
        tx.$executeRaw`INSERT INTO "memberships" AS m
            ("userKey", "workspaceId", "role", "status", "isDefault", "createdAt", "revokedAt")
          VALUES (${key}, ${ws}, 'VIEWER', 'REVOKED', false, ${DB_NOW}, GREATEST(${DB_NOW}, NULL::timestamp))
          ON CONFLICT ("userKey", "workspaceId") DO UPDATE
            SET "status" = 'REVOKED', "isDefault" = false,
                "revokedAt" = GREATEST(m."revokedAt", NULL::timestamp, ${DB_NOW},
                  CASE WHEN m."revokedAt" <= ${DB_NOW} THEN m."revokedAt" + interval '1 millisecond' END)`,
      );

    it('the trigger: the OLD image reopens a CONTROL_PLANE row, the mark is NULL; its in-app removal leaves REVOKED + NULL; an ADD is then 409 and changes nothing', async () => {
      const { ws, key } = await org();
      await viaControlPlane(ws, key);
      expect(await raw(ws, key)).toMatchObject({ source: 'CONTROL_PLANE' });
      await oldReopen(ws, key);
      expect(await raw(ws, key)).toMatchObject({ status: 'ACTIVE', source: null });
      await oldRemove(ws, key);
      const before = await raw(ws, key);
      expect(before).toMatchObject({ status: 'REVOKED', source: null });
      await expect(adder.add(ws, key, WorkspaceRole.MEMBER, await later())).rejects.toMatchObject({
        response: { code: 'workspace_removed' },
      });
      expect(await raw(ws, key)).toEqual(before);
    });

    it('the trigger: INSERT ... ON CONFLICT DO UPDATE and a plain INSERT go through it', async () => {
      const { ws, key } = await org();
      await viaControlPlane(ws, key);
      await h.admin.$executeRaw`INSERT INTO "memberships" AS m ("userKey", "workspaceId", "role", "status", "isDefault", "createdAt")
        VALUES (${key}, ${ws}, 'MEMBER', 'ACTIVE', false, now())
        ON CONFLICT ("userKey", "workspaceId") DO UPDATE SET "status" = 'ACTIVE',
          "revokedSource" = 'CONTROL_PLANE'`;
      expect(await raw(ws, key)).toMatchObject({ status: 'ACTIVE', source: null });
      const other = `kc-${h.tag}-ins-${randomUUID().slice(0, 8)}`;
      await h.admin.$executeRaw`INSERT INTO "memberships" ("userKey", "workspaceId", "role", "status", "isDefault", "createdAt", "revokedSource")
        VALUES (${other}, ${ws}, 'MEMBER', 'SUSPENDED', false, now(), 'WORKSPACE')`;
      expect(await raw(ws, other)).toMatchObject({ status: 'SUSPENDED', source: null });
    });

    it('a control-plane removal of a SUSPENDED row writes WORKSPACE, and an ADD is 409', async () => {
      const ws = await h.workspace();
      const owner = await h.user('owner');
      const paused = await h.user('paused');
      await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
      await h.member(ws, paused.keycloakId!, WorkspaceRole.MEMBER, MembershipStatus.SUSPENDED);
      const key = paused.keycloakId!;
      await viaControlPlane(ws, key);
      const before = await raw(ws, key);
      expect(before).toMatchObject({ status: 'REVOKED', source: 'WORKSPACE' });
      await expect(adder.add(ws, key, WorkspaceRole.MEMBER, await later())).rejects.toMatchObject({
        response: { code: 'workspace_removed' },
      });
      expect(await raw(ws, key)).toEqual(before);
    });

    it('an erasure writes WORKSPACE, and an ADD after it is 409 with the row unchanged', async () => {
      const { ws, ada, key } = await org(WorkspaceRole.MEMBER);
      // The erasure is serializable and takes a global advisory lock: when another
      // suite erases at the same moment it may be refused. Retry, never skip.
      for (let attempt = 1; ; attempt++) {
        try {
          await erasePerson(h.admin, {
            user: ada.id,
            workspace: ws,
            apply: true,
            holdCheck: 'none-found',
          });
          break;
        } catch (error) {
          if (attempt >= 6) throw error;
          await sleep(200 * attempt);
        }
      }
      const before = await raw(ws, key);
      expect(before).toMatchObject({ status: 'REVOKED', source: 'WORKSPACE' });
      await expect(adder.add(ws, key, WorkspaceRole.MEMBER, await later())).rejects.toMatchObject({
        response: { code: 'workspace_removed' },
      });
      expect(await raw(ws, key)).toEqual(before);
    });

    it('ADD twice: the same answer; an existing ACTIVE row keeps its role and the answer carries it', async () => {
      const { ws, key } = await org(WorkspaceRole.MANAGER);
      await viaControlPlane(ws, key);
      const eventAt = await later();
      const first = await adder.add(ws, key, WorkspaceRole.MEMBER, eventAt);
      const second = await adder.add(ws, key, WorkspaceRole.MEMBER, eventAt);
      expect(second).toEqual(first);

      // Asking for another role of a row that is not REVOKED changes nothing.
      const third = await adder.add(ws, key, WorkspaceRole.OWNER, eventAt);
      expect(third).toEqual({ ...first, role: 'member' });
      expect(await raw(ws, key)).toMatchObject({ status: 'ACTIVE', role: 'MEMBER' });
    });

    it('a person without any row gets an ACTIVE row with the role; twice is the same', async () => {
      const ws = await h.workspace();
      const sub = `kc-${h.tag}-new-${randomUUID().slice(0, 8)}`;
      const eventAt = await later();
      const first = await adder.add(ws, sub, WorkspaceRole.MANAGER, eventAt);
      expect(first).toEqual({ workspace_id: ws, subject: sub, role: 'manager', status: 'active' });
      expect(await adder.add(ws, sub, WorkspaceRole.MANAGER, eventAt)).toEqual(first);
      expect(await raw(ws, sub)).toMatchObject({ status: 'ACTIVE', role: 'MANAGER', source: null });
    });

    it('a stale eventAt keeps its own code and writes nothing', async () => {
      const { ws, key } = await org();
      await viaControlPlane(ws, key);
      const before = await raw(ws, key);
      const stale = new Date(before!.revokedAt! - 60_000);
      const failure = await adder.add(ws, key, WorkspaceRole.MEMBER, stale).catch((e) => e);
      expect(failure).toBeInstanceOf(ConflictException);
      expect(codeOf(failure)).toBe('stale_membership_event');
      expect(await raw(ws, key)).toEqual(before);
      // An eventAt equal to the removal is stale too (strictly before opens).
      const same = new Date(before!.revokedAt!);
      await expect(adder.add(ws, key, WorkspaceRole.MEMBER, same)).rejects.toMatchObject({
        response: { code: 'stale_membership_event' },
      });
    });

    it('an eventAt more than five seconds ahead is a 400 and writes no row', async () => {
      const { ws, key } = await org();
      await viaControlPlane(ws, key);
      const before = await raw(ws, key);
      await expect(
        adder.add(ws, key, WorkspaceRole.MEMBER, new Date((await h.dbNow()) + 60_000)),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(await raw(ws, key)).toEqual(before);
    });

    it('a REVOKED row under ANY key counts: one WORKSPACE row under the other key refuses', async () => {
      const ws = await h.workspace();
      const local = await h.user('both');
      const sub = `kc-${h.tag}-linked-${randomUUID().slice(0, 8)}`;
      // Two keys of one person: the Keycloak subject and the local id.
      await h.admin.user.update({ where: { id: local.id }, data: { keycloakId: sub } });
      await h.member(ws, sub, WorkspaceRole.MEMBER);
      await h.member(ws, local.id, WorkspaceRole.MEMBER);
      await inApp(ws, local.id);
      // Both rows are removed by the app (both keys), marked WORKSPACE.
      expect((await raw(ws, sub))!.source).toBe('WORKSPACE');
      expect((await raw(ws, local.id))!.source).toBe('WORKSPACE');
      await expect(adder.add(ws, sub, WorkspaceRole.MEMBER, await later())).rejects.toMatchObject({
        response: { code: 'workspace_removed' },
      });

      // The same person removed by the control plane under both keys: opens.
      const ws2 = await h.workspace();
      await h.member(ws2, sub, WorkspaceRole.MEMBER);
      await h.member(ws2, local.id, WorkspaceRole.MEMBER);
      await viaControlPlane(ws2, sub);
      expect((await raw(ws2, local.id))!.source).toBe('CONTROL_PLANE');
      await adder.add(ws2, sub, WorkspaceRole.VIEWER, await later());
      expect(await raw(ws2, sub)).toMatchObject({ status: 'ACTIVE', role: 'VIEWER' });

      // A WORKSPACE mark on the OTHER key alone refuses the add under this one.
      const ws3 = await h.workspace();
      await h.member(ws3, sub, WorkspaceRole.MEMBER);
      await h.member(ws3, local.id, WorkspaceRole.MEMBER);
      await viaControlPlane(ws3, sub);
      await h.admin.$executeRaw`UPDATE "memberships" SET "revokedSource" = 'WORKSPACE'
        WHERE "workspaceId" = ${ws3} AND "userKey" = ${local.id}`;
      await expect(adder.add(ws3, sub, WorkspaceRole.MEMBER, await later())).rejects.toMatchObject({
        response: { code: 'workspace_removed' },
      });
      expect(await raw(ws3, sub)).toMatchObject({ status: 'REVOKED', source: 'CONTROL_PLANE' });
    });

    // EO-MEMBER-ADD-2: a pause (SUSPENDED) is the workspace's decision. Any
    // SUSPENDED row of the person in the workspace, under ANY key, refuses
    // the add: nothing is written, and the answer is the one a pause under
    // the asked key gives today (200, status suspended, the paused role).
    // A removal by the workspace and a stale eventAt outrank the pause and
    // keep their 409 answers: removal first, then the moment, only then the
    // pause (the same order `carryRemovals` gives the marks).
    /** One person under two keys: the Keycloak subject and the local id. */
    async function twoKeys(tag: string): Promise<{ local: { id: string }; sub: string }> {
      const local = await h.user(tag);
      const sub = `kc-${h.tag}-${tag}-${randomUUID().slice(0, 8)}`;
      await h.admin.user.update({ where: { id: local.id }, data: { keycloakId: sub } });
      return { local, sub };
    }

    it('a SUSPENDED row under the other key and no row under the asked key: nothing written, answer suspended', async () => {
      const ws = await h.workspace();
      const { local, sub } = await twoKeys('pauseA');
      await h.member(ws, sub, WorkspaceRole.MANAGER, MembershipStatus.SUSPENDED);
      const before = await raw(ws, sub);
      const answer = await adder.add(ws, local.id, WorkspaceRole.ADMIN, await later());
      expect(answer).toEqual({
        workspace_id: ws,
        subject: local.id,
        role: 'manager', // the paused row's role, never the requested one
        status: 'suspended',
      });
      expect(await raw(ws, local.id)).toBeNull();
      expect(await raw(ws, sub)).toEqual(before);
      expect((await audits(ws)).map((r) => [r.action, r.result])).toEqual([
        ['ADD', 'workspace_paused'],
      ]);
    });

    it('a SUSPENDED row under the other key refuses the OPEN of a CONTROL_PLANE row under the asked key', async () => {
      const ws = await h.workspace();
      const { local, sub } = await twoKeys('pauseB');
      await h.member(ws, sub, WorkspaceRole.MEMBER);
      await h.member(ws, local.id, WorkspaceRole.MEMBER);
      await viaControlPlane(ws, local.id); // Both rows: REVOKED, CONTROL_PLANE.
      await h.admin.$executeRaw`UPDATE "memberships" SET "status" = 'SUSPENDED'
        WHERE "workspaceId" = ${ws} AND "userKey" = ${sub}`; // The trigger clears the mark.
      const beforeA = await raw(ws, sub);
      const beforeB = await raw(ws, local.id);
      expect(beforeB).toMatchObject({ status: 'REVOKED', source: 'CONTROL_PLANE' });
      const answer = await adder.add(ws, local.id, WorkspaceRole.VIEWER, await later());
      expect(answer).toEqual({
        workspace_id: ws,
        subject: local.id,
        role: 'member',
        status: 'suspended',
      });
      expect(await raw(ws, sub)).toEqual(beforeA);
      expect(await raw(ws, local.id)).toEqual(beforeB); // Not opened beside the pause.
      expect((await audits(ws)).map((r) => r.result)).toContain('workspace_paused');
    });

    it('a WORKSPACE REVOKED row under the asked key beside a pause under the other key: 409 workspace_removed, the audit says it too', async () => {
      const ws = await h.workspace();
      const { local, sub } = await twoKeys('removedPause1');
      await h.member(ws, sub, WorkspaceRole.MANAGER);
      await h.member(ws, local.id, WorkspaceRole.MEMBER);
      await inApp(ws, local.id); // The workspace removes the person under both keys.
      await h.admin.$executeRaw`UPDATE "memberships" SET "status" = 'SUSPENDED'
        WHERE "workspaceId" = ${ws} AND "userKey" = ${sub}`; // A pause under the other key.
      const beforeA = await raw(ws, sub);
      const beforeB = await raw(ws, local.id);
      expect(beforeB).toMatchObject({ status: 'REVOKED', source: 'WORKSPACE' });
      const failure = await adder
        .add(ws, local.id, WorkspaceRole.VIEWER, await later())
        .catch((error) => error);
      expect(failure).toBeInstanceOf(ConflictException);
      // The removal by the workspace outranks the pause: not the 200 suspended.
      expect(codeOf(failure)).toBe('workspace_removed');
      expect(await raw(ws, sub)).toEqual(beforeA);
      expect(await raw(ws, local.id)).toEqual(beforeB);
      expect((await audits(ws)).map((r) => [r.action, r.result])).toEqual([
        ['ADD', 'workspace_removed'],
      ]);
    });

    it('a WORKSPACE REVOKED row under the other key outranks both the pause rule and an openable CONTROL_PLANE row under the asked key: 409', async () => {
      const ws = await h.workspace();
      const { local, sub } = await twoKeys('removedPause2');
      await h.member(ws, sub, WorkspaceRole.MEMBER);
      await h.member(ws, local.id, WorkspaceRole.MEMBER);
      await viaControlPlane(ws, local.id); // Both rows: REVOKED, CONTROL_PLANE.
      await h.admin.$executeRaw`UPDATE "memberships" SET "revokedSource" = 'WORKSPACE'
        WHERE "workspaceId" = ${ws} AND "userKey" = ${sub}`; // Removed by the workspace there.
      const beforeA = await raw(ws, sub);
      const beforeB = await raw(ws, local.id);
      expect(beforeB).toMatchObject({ status: 'REVOKED', source: 'CONTROL_PLANE' });
      const failure = await adder
        .add(ws, local.id, WorkspaceRole.VIEWER, await later())
        .catch((error) => error);
      expect(failure).toBeInstanceOf(ConflictException);
      expect(codeOf(failure)).toBe('workspace_removed'); // Not opened, no 200 either.
      expect(await raw(ws, sub)).toEqual(beforeA);
      expect(await raw(ws, local.id)).toEqual(beforeB);
      expect((await audits(ws)).map((r) => r.result)).toContain('workspace_removed');
    });

    it('a stale eventAt beside a pause under the other key: 409 stale_membership_event, the moment outranks the pause', async () => {
      const ws = await h.workspace();
      const { local, sub } = await twoKeys('stalePause');
      await h.member(ws, sub, WorkspaceRole.MEMBER);
      await h.member(ws, local.id, WorkspaceRole.MEMBER);
      await viaControlPlane(ws, local.id); // Both rows: REVOKED, CONTROL_PLANE.
      await h.admin.$executeRaw`UPDATE "memberships" SET "status" = 'SUSPENDED'
        WHERE "workspaceId" = ${ws} AND "userKey" = ${sub}`; // A pause under the other key.
      const beforeA = await raw(ws, sub);
      const beforeB = await raw(ws, local.id);
      const stale = new Date(beforeB!.revokedAt! - 60_000);
      const failure = await adder.add(ws, local.id, WorkspaceRole.VIEWER, stale).catch((e) => e);
      expect(failure).toBeInstanceOf(ConflictException);
      // Not the 200 suspended a fresh eventAt would get: the moment is answered first.
      expect(codeOf(failure)).toBe('stale_membership_event');
      expect(await raw(ws, sub)).toEqual(beforeA);
      expect(await raw(ws, local.id)).toEqual(beforeB);
      expect((await audits(ws)).map((r) => r.result)).toContain('stale_membership_event');
    });

    it('a SUSPENDED row under the other key beside an ACTIVE row under the asked key: the ACTIVE answer stands (200 active, nothing written)', async () => {
      const ws = await h.workspace();
      const { local, sub } = await twoKeys('pauseC');
      await h.member(ws, sub, WorkspaceRole.MEMBER, MembershipStatus.SUSPENDED);
      await h.member(ws, local.id, WorkspaceRole.MANAGER);
      const beforeA = await raw(ws, sub);
      const beforeB = await raw(ws, local.id);
      const answer = await adder.add(ws, local.id, WorkspaceRole.OWNER, await later());
      // Today's answer for a row that is not REVOKED: the row as it is.
      expect(answer).toEqual({
        workspace_id: ws,
        subject: local.id,
        role: 'manager',
        status: 'active',
      });
      expect(await raw(ws, local.id)).toEqual(beforeB);
      expect(await raw(ws, sub)).toEqual(beforeA);
    });

    it('a pause under the asked key itself is answered as today: 200 suspended, the role kept', async () => {
      const ws = await h.workspace();
      const person = await h.user('pauseD');
      const key = person.keycloakId!;
      await h.member(ws, key, WorkspaceRole.MEMBER, MembershipStatus.SUSPENDED);
      const before = await raw(ws, key);
      const answer = await adder.add(ws, key, WorkspaceRole.ADMIN, await later());
      expect(answer).toEqual({
        workspace_id: ws,
        subject: key,
        role: 'member',
        status: 'suspended',
      });
      expect(await raw(ws, key)).toEqual(before);
    });

    it('the pause under the legacy User.id and the add under the Keycloak subject: suspended, nothing written', async () => {
      const ws = await h.workspace();
      const { local, sub } = await twoKeys('pauseLegacy');
      await h.member(ws, local.id, WorkspaceRole.MANAGER, MembershipStatus.SUSPENDED);
      const before = await raw(ws, local.id);
      const answer = await adder.add(ws, sub, WorkspaceRole.ADMIN, await later());
      expect(answer).toEqual({
        workspace_id: ws,
        subject: sub,
        role: 'manager', // the paused row's role, from the OTHER key
        status: 'suspended',
      });
      expect(await raw(ws, sub)).toBeNull(); // Nothing written beside the pause.
      expect(await raw(ws, local.id)).toEqual(before);
      expect((await audits(ws)).map((r) => [r.action, r.result])).toEqual([
        ['ADD', 'workspace_paused'],
      ]);
    });

    it('an ADD under one key and a pause under the other at the same time: the pause is never lost, a refused add writes nothing', async () => {
      const ws = await h.workspace();
      let refused = 0;
      for (let round = 0; round < 25; round += 1) {
        const { local, sub } = await twoKeys(`pauseE${round}`);
        await h.member(ws, sub, WorkspaceRole.MEMBER); // ACTIVE under key A, no row under key B.
        const [added, paused] = await Promise.allSettled([
          adder.add(ws, local.id, WorkspaceRole.MEMBER, await later()),
          prisma.$transaction(
            (tx) => tx.$executeRaw`UPDATE "memberships"
            SET "status" = 'SUSPENDED'
            WHERE "workspaceId" = ${ws} AND "userKey" = ${sub} AND "status" = 'ACTIVE'`,
          ),
        ]);
        expect(paused.status).toBe('fulfilled');
        if (added.status === 'rejected') throw added.reason;
        const answer = added.value; // A refusal by a pause is the suspended answer, never a throw.
        expect(await raw(ws, sub)).toMatchObject({ status: 'SUSPENDED' }); // The pause stands.
        const rowB = await raw(ws, local.id);
        if (answer.status === 'suspended') {
          refused += 1;
          expect(rowB).toBeNull(); // The pause committed first: nothing was written beside it.
        } else {
          expect(rowB).toMatchObject({ status: 'ACTIVE' }); // The add committed before the pause.
        }
      }
      // The pause wins the race often (it only waits for the add's row lock),
      // and every time it wins the add must say suspended. Without the rule
      // no round ever answers suspended: the add writes its row and smiles.
      expect(refused).toBeGreaterThan(0);
    });

    it('an ADD and an in-app removal at the same time, many rounds: never ACTIVE at the end', async () => {
      const { ws, owner } = await org();
      for (let round = 0; round < 25; round += 1) {
        const person = await h.user(`race${round}`);
        const key = person.keycloakId!;
        await h.member(ws, key, WorkspaceRole.MEMBER);
        await viaControlPlane(ws, key);
        const eventAt = await later();
        const [added, removed] = await Promise.allSettled([
          adder.add(ws, key, WorkspaceRole.ADMIN, eventAt),
          removal.remove(ws, key, { protectLastOwner: true }),
        ]);
        expect(removed.status).toBe('fulfilled');
        if (added.status === 'rejected') expect(codeOf(added.reason)).toBe('workspace_removed');
        // Whichever order they ran in, the in-app removal is the last word.
        expect(await raw(ws, key)).toMatchObject({ status: 'REVOKED', source: 'WORKSPACE' });
      }
      expect(await raw(ws, owner.keycloakId!)).toMatchObject({ status: 'ACTIVE' });
    });

    it('the same race for a person with no User row and no membership row', async () => {
      const ws = await h.workspace();
      for (let round = 0; round < 15; round += 1) {
        const key = `kc-${h.tag}-ghost-${round}-${randomUUID().slice(0, 6)}`;
        const [added, removed] = await Promise.allSettled([
          adder.add(ws, key, WorkspaceRole.MEMBER, await later()),
          removal.remove(ws, key, { protectLastOwner: true }),
        ]);
        expect(removed.status).toBe('fulfilled');
        if (added.status === 'rejected') expect(codeOf(added.reason)).toBe('workspace_removed');
        expect(await raw(ws, key)).toMatchObject({ status: 'REVOKED', source: 'WORKSPACE' });
      }
    });

    it('an in-app invitation or admin re-add opens each kind of row (CONTROL_PLANE, WORKSPACE, NULL)', async () => {
      const marks: Array<'CONTROL_PLANE' | 'WORKSPACE' | null> = [
        'CONTROL_PLANE',
        'WORKSPACE',
        null,
      ];
      for (const mark of marks) {
        for (const way of ['invitation', 'admin re-add'] as const) {
          const { ws, owner, ada, key } = await org(WorkspaceRole.ADMIN);
          await inApp(ws, key);
          await h.admin.$executeRaw`UPDATE "memberships"
            SET "revokedSource" = ${mark}::"MembershipRevokedSource"
            WHERE "workspaceId" = ${ws} AND "userKey" = ${key}`;
          await sleep(3);
          let opened: boolean;
          if (way === 'invitation') {
            const id = randomUUID();
            await prisma.withWorkspace(ws, null, (tx) =>
              issueInvitation(tx, {
                id,
                existing: false,
                workspaceId: ws,
                email: ada.email,
                role: WorkspaceRole.VIEWER,
                tokenHash: randomUUID(),
                invitedByKey: owner.keycloakId!,
                ttlDays: 7,
              }),
            );
            opened = await prisma.withWorkspace(ws, null, (tx) =>
              reviveByInvitation(tx, {
                invitationId: id,
                workspaceId: ws,
                userKey: key,
                keys: [key],
                makeDefault: false,
              }),
            );
          } else {
            opened = await prisma.withWorkspace(ws, null, async (tx) =>
              reviveAt(tx, {
                workspaceId: ws,
                userKey: key,
                decidedAt: await readDbNow(tx),
                keys: [key],
              }),
            );
          }
          expect([mark, way, opened]).toEqual([mark, way, true]);
          expect(await raw(ws, key)).toMatchObject({
            status: 'ACTIVE',
            source: null,
            revokedAt: null,
          });
        }
      }
    });

    it('what stays dead after a return stays dead: tokens, device keys, sessions, grants, invitations, sign-in token', async () => {
      const { ws, owner, ada, key } = await org(WorkspaceRole.MEMBER);
      const mailbox = await h.admin.mailboxAccount.create({
        data: {
          workspaceId: ws,
          emailAddress: `desk-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`,
          provider: 'stalwart',
          ownerKind: 'SHARED',
          kind: 'shared',
        },
      });
      const agent = await h.admin.agent.create({
        data: { workspaceId: ws, key: `agent-${randomUUID().slice(0, 6)}`, displayName: 'Agent' },
      });
      await h.admin.mailboxGrant.create({
        data: { workspaceId: ws, memberKey: key, mailboxAccountId: mailbox.id },
      });
      await h.admin.agentGrant.create({
        data: { workspaceId: ws, memberKey: key, agentId: agent.id },
      });
      const pat = await h.admin.personalAccessToken.create({
        data: {
          userId: ada.id,
          name: 'cli',
          tokenHash: randomUUID(),
          tokenPrefix: 'eo_test',
          workspaceId: ws,
        },
      });
      const device = await h.admin.calendarDeviceKey.create({
        data: {
          workspaceId: ws,
          mailboxId: mailbox.id,
          label: 'Phone',
          davisAppId: `davis-${randomUUID().slice(0, 8)}`,
          createdById: ada.id,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      const session = await h.admin.approvalSession.create({
        data: {
          id: randomUUID(),
          workspaceId: ws,
          userId: ada.id,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      const invitation = await h.admin.invitation.create({
        data: {
          workspaceId: ws,
          email: ada.email,
          tokenHash: randomUUID(),
          invitedByKey: owner.keycloakId!,
        },
      });
      await h.admin.user.update({
        where: { id: ada.id },
        data: { kcRefreshTokenEnc: 'encrypted-fixture', kcRefreshUpdatedAt: new Date() },
      });

      await viaControlPlane(ws, key);
      const snapshot = async () => ({
        pat: (await h.admin.personalAccessToken.findUniqueOrThrow({ where: { id: pat.id } }))
          .revokedAt,
        device: (await h.admin.calendarDeviceKey.findUniqueOrThrow({ where: { id: device.id } }))
          .revokedAt,
        session: (await h.admin.approvalSession.findUniqueOrThrow({ where: { id: session.id } }))
          .revokedAt,
        invitation: (await h.admin.invitation.findUniqueOrThrow({ where: { id: invitation.id } }))
          .status,
        refresh: (await h.admin.user.findUniqueOrThrow({ where: { id: ada.id } }))
          .kcRefreshTokenEnc,
        mailboxGrants: await h.admin.mailboxGrant.count({
          where: { workspaceId: ws, memberKey: key },
        }),
        agentGrants: await h.admin.agentGrant.count({ where: { workspaceId: ws, memberKey: key } }),
        mailboxes: await h.admin.mailboxAccount.count({ where: { workspaceId: ws } }),
        tokens: await h.admin.personalAccessToken.count({ where: { userId: ada.id } }),
        invitations: await h.admin.invitation.count({ where: { workspaceId: ws } }),
      });
      const removed = await snapshot();
      expect(removed.pat).not.toBeNull();
      expect(removed.device).not.toBeNull();
      expect(removed.session).not.toBeNull();
      expect(removed.invitation).toBe('REVOKED');
      expect(removed.refresh).toBeNull();
      expect(removed.mailboxGrants + removed.agentGrants).toBe(0);

      await adder.add(ws, key, WorkspaceRole.MEMBER, await later());
      expect(await raw(ws, key)).toMatchObject({ status: 'ACTIVE' });
      // Exactly what it was before the ADD: nothing revived, nothing created.
      expect(await snapshot()).toEqual(removed);
    });

    it('writes one audit row per control-plane add and removal: result, actor, workspace, subject only', async () => {
      const { ws, key } = await org();
      await viaControlPlane(ws, key);
      await expect(
        adder.add(ws, key, WorkspaceRole.MEMBER, new Date((await h.dbNow()) - 3_600_000)),
      ).rejects.toBeDefined();
      await adder.add(ws, key, WorkspaceRole.MEMBER, await later());
      await adder.add(ws, key, WorkspaceRole.MEMBER, await later());
      await inApp(ws, key);
      await expect(adder.add(ws, key, WorkspaceRole.MEMBER, await later())).rejects.toBeDefined();
      const rows = (await audits(ws)).map((r) => [r.action, r.result]);
      expect(rows).toEqual([
        ['REMOVE', 'removed'],
        ['ADD', 'stale_membership_event'],
        ['ADD', 'opened'],
        ['ADD', 'unchanged'],
        ['ADD', 'workspace_removed'],
      ]);
      for (const row of await audits(ws)) {
        expect(row).toMatchObject({ actor: 'control plane', workspaceId: ws, subject: key });
        expect(Object.keys(row).sort()).toEqual(
          ['action', 'actor', 'createdAt', 'id', 'result', 'subject', 'workspaceId'].sort(),
        );
      }
    });

    it('a last-owner refusal of a control-plane removal is audited and writes no mark', async () => {
      const ws = await h.workspace();
      const owner = await h.user('sole');
      await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
      await expect(viaControlPlane(ws, owner.keycloakId!)).rejects.toMatchObject({
        response: { code: 'LAST_ADMIN' },
      });
      expect(await raw(ws, owner.keycloakId!)).toMatchObject({ status: 'ACTIVE', source: null });
      expect((await audits(ws)).map((r) => [r.action, r.result])).toEqual([
        ['REMOVE', 'last_admin'],
      ]);
    });

    it('a database error is a failure, never a quiet success', async () => {
      const { ws, key } = await org();
      await viaControlPlane(ws, key);
      const broken = new MemberAddService({
        ...prisma,
        withWorkspace: () => Promise.reject(new Error('connection lost')),
        $queryRaw: prisma.$queryRaw.bind(prisma),
      } as unknown as PrismaService);
      await expect(broken.add(ws, key, WorkspaceRole.MEMBER, await later())).rejects.toThrow(
        'connection lost',
      );
      expect(await raw(ws, key)).toMatchObject({ status: 'REVOKED', source: 'CONTROL_PLANE' });
    });

    it('the operator prune writes WORKSPACE over any mark, and its undo clears it', async () => {
      const { ws, key } = await org();
      await viaControlPlane(ws, key);
      await h.admin.$executeRaw`UPDATE "memberships" SET "status" = 'ACTIVE', "revokedAt" = NULL,
        "revokedSource" = NULL WHERE "workspaceId" = ${ws} AND "userKey" = ${key}`;
      const issuedAt = await prisma.withWorkspace(ws, null, (tx) => readDbNow(tx));
      const changed = await prisma.withWorkspace(ws, null, (tx) =>
        writeRevokedIfStatus(tx, ws, key, MembershipStatus.ACTIVE, issuedAt),
      );
      expect(changed).toBe(true);
      expect(await raw(ws, key)).toMatchObject({ status: 'REVOKED', source: 'WORKSPACE' });
      const undone = await prisma.withWorkspace(ws, null, (tx) =>
        reviveAt(tx, { workspaceId: ws, userKey: key, decidedAt: issuedAt, restorePrune: true }),
      );
      expect(undone).toBe(true);
      expect(await raw(ws, key)).toMatchObject({ status: 'ACTIVE', source: null });
    });

    it('the identity link chooses the mark over all rows and never opens a closed one', async () => {
      const link = async (rows: Array<{ at: string; mark: string | null; status?: string }>) => {
        const ws = await h.workspace();
        const a = `kc-${h.tag}-ka-${randomUUID().slice(0, 8)}`;
        const b = `kc-${h.tag}-kb-${randomUUID().slice(0, 8)}`;
        for (const [i, key] of [a, b].entries()) {
          await h.member(ws, key, WorkspaceRole.MEMBER);
          await h.admin.$executeRaw`UPDATE "memberships" SET "status" = ${rows[i].status ?? 'REVOKED'}::"MembershipStatus",
            "revokedAt" = ${rows[i].at}::timestamp, "revokedSource" = ${rows[i].mark}::"MembershipRevokedSource"
            WHERE "workspaceId" = ${ws} AND "userKey" = ${key}`;
        }
        await prisma.$transaction((tx) => carryRemovals(tx, [a, b]));
        return [await raw(ws, a), await raw(ws, b)];
      };
      const early = '2026-01-01 00:00:00';
      const late = '2026-01-02 00:00:00';
      // The moment is the latest, the mark is chosen over all rows: never opens.
      for (const row of await link([
        { at: early, mark: 'WORKSPACE' },
        { at: late, mark: 'CONTROL_PLANE' },
      ])) {
        expect(row).toMatchObject({ source: 'WORKSPACE' });
      }
      for (const row of await link([
        { at: late, mark: 'CONTROL_PLANE' },
        { at: early, mark: 'WORKSPACE' },
      ])) {
        expect(row).toMatchObject({ source: 'WORKSPACE' });
      }
      for (const row of await link([
        { at: early, mark: null },
        { at: late, mark: 'CONTROL_PLANE' },
      ])) {
        expect(row).toMatchObject({ source: null });
      }
      for (const row of await link([
        { at: late, mark: 'CONTROL_PLANE' },
        { at: early, mark: null },
      ])) {
        expect(row).toMatchObject({ source: null });
      }
      for (const row of await link([
        { at: late, mark: 'CONTROL_PLANE' },
        { at: early, mark: null, status: 'SUSPENDED' },
      ])) {
        expect(row).toMatchObject({ source: 'WORKSPACE' });
      }
      for (const row of await link([
        { at: late, mark: 'CONTROL_PLANE' },
        { at: late, mark: 'CONTROL_PLANE' },
      ])) {
        expect(row).toMatchObject({ source: 'CONTROL_PLANE' });
      }
      // The mark is chosen over ALL the person's rows there, never from the
      // row whose moment wins: WORKSPACE first, then NULL, else CONTROL_PLANE,
      // whatever the moments are (equal here), never broken toward opening.
      for (const row of await link([
        { at: late, mark: 'CONTROL_PLANE' },
        { at: late, mark: 'WORKSPACE' },
      ])) {
        expect(row).toMatchObject({ source: 'WORKSPACE' });
      }
      for (const row of await link([
        { at: late, mark: 'CONTROL_PLANE' },
        { at: late, mark: null },
      ])) {
        expect(row).toMatchObject({ source: null });
      }
    });

    it('end to end: in-app removal under key 1, control-plane removal under key 2, link, add is 409', async () => {
      const ws = await h.workspace();
      const a = `kc-${h.tag}-ea-${randomUUID().slice(0, 8)}`;
      const b = `kc-${h.tag}-eb-${randomUUID().slice(0, 8)}`;
      await h.member(ws, a, WorkspaceRole.MEMBER);
      await h.member(ws, b, WorkspaceRole.MEMBER);
      await prisma.withWorkspace(ws, null, (tx) => writeRevoked(tx, ws, a));
      await prisma.withWorkspace(ws, null, (tx) => writeRevoked(tx, ws, b, undefined, 'CONTROL_PLANE'));
      await prisma.$transaction((tx) => carryRemovals(tx, [a, b]));
      const before = [await raw(ws, a), await raw(ws, b)];
      for (const r of before) expect(r).toMatchObject({ status: 'REVOKED', source: 'WORKSPACE' });
      await expect(adder.add(ws, b, WorkspaceRole.MEMBER, await later())).rejects.toMatchObject({
        response: { code: 'workspace_removed' },
      });
      expect([await raw(ws, a), await raw(ws, b)]).toEqual(before);
    });

    it('the writers that are not the control plane write WORKSPACE (writeRevoked default, prune)', async () => {
      const ws = await h.workspace();
      const key = `kc-${h.tag}-w-${randomUUID().slice(0, 8)}`;
      await prisma.withWorkspace(ws, null, (tx) => writeRevoked(tx, ws, key));
      expect(await raw(ws, key)).toMatchObject({ status: 'REVOKED', source: 'WORKSPACE' });
    });
  });
});
