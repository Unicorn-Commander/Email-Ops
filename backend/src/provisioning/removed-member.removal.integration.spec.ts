import { randomUUID } from 'crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, WorkspaceRole } from '@prisma/client';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PatService } from '../auth/pat.service';
import { CalendarBridgeClient } from '../calendar/calendar-bridge.client';
import { PrismaService } from '../prisma/prisma.service';
import { MembershipService } from '../common/workspace/membership.service';
import { WorkspaceProvisioningService as EntitledSignIn } from '../workspaces/workspace-provisioning.service';
import { WorkspacesService } from '../workspaces/workspaces.service';
import {
  APP_CLOCK_BEHIND_MS,
  appClockOneYearBehind,
  appClockShiftedBy,
  background,
  Harness,
  openHarness,
  waitUntilBlockedBy,
  whileHolding,
  ZONES,
} from '../../test/removed-member-harness';
import { MemberRemovalService } from './member-removal.service';
import { WorkspaceProvisioningController } from './workspace-provisioning.controller';
import { WorkspaceProvisioningService } from './workspace-provisioning.service';

/**
 * EOREM-1, EOREM-4, EOREM-6 on a real PostgreSQL, as the runtime role, under
 * three session time zones: what a removal leaves behind.
 *
 *   the row stays, REVOKED, with a moment from the DATABASE clock (never the
 *   app's, never zone-shifted), read after the row locks are held;
 *   a repeat, a subject with no row and a row someone is creating right now
 *   all end REVOKED and stamped;
 *   the grants go (the foreign key cascade no longer fires), the pending
 *   invitations go (lowercase on both sides, same transaction), and the token
 *   minted for the workspace goes.
 */
describe('a removal leaves a REVOKED row (EOREM-1, EOREM-4, EOREM-6)', () => {
  let h: Harness;
  const bridge = { revokeKey: jest.fn() } as unknown as CalendarBridgeClient;
  const config = new ConfigService({ EMAIL_OPS_TENANCY_ENABLED: 'true' });

  beforeAll(async () => {
    h = await openHarness('rm');
  });
  afterAll(async () => {
    jest.useRealTimers();
    await h?.close();
  });

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function sharedMailbox(workspaceId: string): Promise<string> {
    const row = await h.admin.mailboxAccount.create({
      data: {
        workspaceId,
        emailAddress: `desk-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`,
        provider: 'stalwart',
        ownerKind: 'SHARED',
        kind: 'shared',
      },
    });
    return row.id;
  }

  async function pendingInvitation(workspaceId: string, email: string): Promise<string> {
    const row = await h.admin.invitation.create({
      data: {
        workspaceId,
        email,
        tokenHash: randomUUID(),
        invitedByKey: 'seed',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    return row.id;
  }

  const invitationStatus = async (id: string) =>
    (await h.admin.invitation.findUniqueOrThrow({ where: { id } })).status;

  describe.each(ZONES)('session TimeZone %s', (zone) => {
    let prisma: PrismaService;
    let removal: MemberRemovalService;

    beforeAll(async () => {
      prisma = await h.runtime(zone);
      removal = new MemberRemovalService(prisma, bridge, config);
    });

    it('keeps the row as REVOKED, stamped by the database clock; grants in this workspace go', async () => {
      const here = await h.workspace();
      const elsewhere = await h.workspace();
      const ada = await h.user('ada');
      const key = ada.keycloakId!;
      await h.member(here, key, WorkspaceRole.ADMIN, MembershipStatus.ACTIVE, { isDefault: true });
      await h.member(elsewhere, key);
      for (const workspaceId of [here, elsewhere]) {
        const mailboxAccountId = await sharedMailbox(workspaceId);
        const agent = await h.admin.agent.create({
          data: { workspaceId, key: `agent-${randomUUID().slice(0, 6)}`, displayName: 'Agent' },
        });
        await h.admin.mailboxGrant.create({
          data: { workspaceId, memberKey: key, mailboxAccountId },
        });
        await h.admin.agentGrant.create({
          data: { workspaceId, memberKey: key, agentId: agent.id },
        });
      }

      const before = await h.dbNow();
      const result = await removal.remove(here, key);
      const after = await h.dbNow();

      expect(result.removed).toBe(true);
      const row = (await h.row(here, key))!;
      // Kept, not deleted; the role is what it was; never the default again.
      expect(row).toMatchObject({ status: 'REVOKED', role: 'ADMIN', isDefault: false });
      // The DATABASE clock, in UTC, whatever this session's TimeZone is.
      expect(row.revokedAt).not.toBeNull();
      expect(row.revokedAt!).toBeGreaterThanOrEqual(Math.floor(before) - 1);
      expect(row.revokedAt!).toBeLessThanOrEqual(Math.ceil(after) + 1);

      // The grants hung off the row through the foreign key; the row stayed.
      expect(
        await h.admin.mailboxGrant.count({ where: { workspaceId: here, memberKey: key } }),
      ).toBe(0);
      expect(await h.admin.agentGrant.count({ where: { workspaceId: here, memberKey: key } })).toBe(
        0,
      );
      // Another workspace: untouched.
      expect(await h.row(elsewhere, key)).toMatchObject({ status: 'ACTIVE', revokedAt: null });
      expect(
        await h.admin.mailboxGrant.count({ where: { workspaceId: elsewhere, memberKey: key } }),
      ).toBe(1);
      expect(
        await h.admin.agentGrant.count({ where: { workspaceId: elsewhere, memberKey: key } }),
      ).toBe(1);
    });

    it('a subject with no row gets a REVOKED row at the lowest role; five at once leave one row', async () => {
      const here = await h.workspace();
      const subject = `kc-never-seen-${randomUUID()}`;
      const before = await h.dbNow();
      const results = await Promise.all(
        Array.from({ length: 5 }, () => removal.remove(here, subject)),
      );
      const after = await h.dbNow();
      expect(results.map((r) => r.removed)).toEqual([false, false, false, false, false]);
      expect(
        await h.admin.membership.count({ where: { workspaceId: here, userKey: subject } }),
      ).toBe(1);
      const row = (await h.row(here, subject))!;
      expect(row).toMatchObject({ status: 'REVOKED', role: 'VIEWER', isDefault: false });
      expect(row.revokedAt!).toBeGreaterThanOrEqual(Math.floor(before) - 1);
      expect(row.revokedAt!).toBeLessThanOrEqual(Math.ceil(after) + 1);
    });

    it('a repeat moves the moment forward', async () => {
      const here = await h.workspace();
      const ada = await h.user('ada');
      const key = ada.keycloakId!;
      await h.member(here, key);

      await expect(removal.remove(here, key)).resolves.toMatchObject({ removed: true });
      const first = (await h.row(here, key))!.revokedAt!;
      await sleep(8);
      // Already REVOKED: nothing is "removed", and the moment still advances.
      await expect(removal.remove(here, key)).resolves.toMatchObject({ removed: false });
      const second = (await h.row(here, key))!.revokedAt!;
      expect(second).toBeGreaterThan(first);
    });

    // EOREM-3 (c): the control plane's DELETE may say when it decided.
    it('an eventAt never moves the moment back, and one ahead of the clock is kept', async () => {
      const here = await h.workspace();
      const ada = await h.user('ada');
      const key = ada.keycloakId!;
      await h.member(here, key);
      await removal.remove(here, key);
      const second = (await h.row(here, key))!.revokedAt!;

      // An OLD eventAt: the database clock still advances the moment.
      await sleep(8);
      await removal.remove(here, key, { eventAt: new Date('2020-01-01T00:00:00Z') });
      const third = (await h.row(here, key))!.revokedAt!;
      expect(third).toBeGreaterThan(second);

      // An eventAt AHEAD of the clock (inside the five seconds) is kept as given...
      const ahead = new Date(Math.floor(await h.dbNow()) + 4_000);
      await removal.remove(here, key, { eventAt: ahead });
      expect((await h.row(here, key))!.revokedAt).toBe(ahead.getTime());
      // ...and a plain removal after it does not pull the moment back to now.
      await removal.remove(here, key);
      expect((await h.row(here, key))!.revokedAt).toBe(ahead.getTime());

      // On a subject with no row the eventAt is honoured the same way.
      const never = `kc-never-${randomUUID()}`;
      await removal.remove(here, never, { eventAt: ahead });
      expect((await h.row(here, never))!.revokedAt).toBe(ahead.getTime());
    });

    it('stamps a REVOKED row that has no moment (written by the previous backend)', async () => {
      const here = await h.workspace();
      const ada = await h.user('ada');
      await h.member(here, ada.keycloakId!, WorkspaceRole.MEMBER, MembershipStatus.REVOKED);
      expect((await h.row(here, ada.keycloakId!))!.revokedAt).toBeNull();
      const before = await h.dbNow();
      await removal.remove(here, ada.keycloakId!);
      expect((await h.row(here, ada.keycloakId!))!.revokedAt!).toBeGreaterThanOrEqual(
        Math.floor(before) - 1,
      );
    });

    it('reads the moment AFTER its row lock: nothing that held the row is newer than the stamp', async () => {
      const here = await h.workspace();
      const ada = await h.user('ada');
      const key = ada.keycloakId!;
      await h.member(here, key, WorkspaceRole.ADMIN);

      // Another transaction holds the row (it does not modify it), as an
      // invitation issued by this very person does while it commits.
      let whileHeld = 0;
      await whileHolding(
        h.admin,
        (tx) =>
          tx.$queryRaw`SELECT 1 FROM "memberships"
                       WHERE "workspaceId" = ${here} AND "userKey" = ${key} FOR SHARE`,
        async (held) => {
          const removing = background(removal.remove(here, key));
          await waitUntilBlockedBy(h.admin, held.pid);
          await sleep(40);
          whileHeld = await h.dbNow();
          await held.release();
          await removing;
        },
      );

      // A stamp taken before the wait would be OLDER than `whileHeld`.
      expect((await h.row(here, key))!.revokedAt!).toBeGreaterThanOrEqual(Math.floor(whileHeld));
    });

    it('a row being created right now is revoked, not skipped (removal racing a first sign-in)', async () => {
      const here = await h.workspace();
      const subject = `kc-racing-${randomUUID()}`;
      // A first sign-in has inserted the ACTIVE row and not committed yet.
      await whileHolding(
        h.admin,
        (tx) =>
          tx.$executeRaw`INSERT INTO "memberships" ("userKey", "workspaceId", "role", "status")
                         VALUES (${subject}, ${here}, 'OWNER', 'ACTIVE')`,
        async (signIn) => {
          const removing = background(removal.remove(here, subject));
          await waitUntilBlockedBy(h.admin, signIn.pid);
          await signIn.release(); // the sign-in commits; the removal sees the row
          await removing;
        },
      );
      expect(await h.row(here, subject)).toMatchObject({ status: 'REVOKED', isDefault: false });
      expect((await h.row(here, subject))!.revokedAt).not.toBeNull();
    });

    it('last-owner protection is unchanged', async () => {
      const here = await h.workspace();
      const owner = await h.user('owner');
      await h.member(here, owner.keycloakId!, WorkspaceRole.OWNER);

      await expect(
        removal.remove(here, owner.keycloakId!, { protectLastOwner: true }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(await h.row(here, owner.keycloakId!)).toMatchObject({
        status: 'ACTIVE',
        role: 'OWNER',
        revokedAt: null,
      });

      // With a second owner it goes through.
      const second = await h.user('owner2');
      await h.member(here, second.keycloakId!, WorkspaceRole.OWNER);
      await expect(
        removal.remove(here, owner.keycloakId!, { protectLastOwner: true }),
      ).resolves.toMatchObject({ removed: true });
      expect(await h.row(here, owner.keycloakId!)).toMatchObject({ status: 'REVOKED' });
    });

    // C11 on PostgreSQL: the hook's refusal is 409 LAST_ADMIN and no row moves.
    it('the hook refuses the sole owner with 409 LAST_ADMIN and changes no row', async () => {
      const here = await h.workspace();
      const owner = await h.user('owner409');
      await h.member(here, owner.keycloakId!, WorkspaceRole.OWNER);
      const invite = await pendingInvitation(here, owner.email.toLowerCase());

      const err = await removal
        .remove(here, owner.keycloakId!, { lastOwnerConflict409: true })
        .catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject({
        statusCode: 409,
        code: 'LAST_ADMIN',
        message: 'An organization must keep at least one active owner.',
      });
      expect(await h.row(here, owner.keycloakId!)).toMatchObject({
        status: 'ACTIVE',
        role: 'OWNER',
        revokedAt: null,
      });
      expect(await invitationStatus(invite)).toBe('PENDING');

      // With a second owner the same hook option goes through.
      const second = await h.user('owner2');
      await h.member(here, second.keycloakId!, WorkspaceRole.OWNER);
      await expect(
        removal.remove(here, owner.keycloakId!, { lastOwnerConflict409: true }),
      ).resolves.toMatchObject({ removed: true });
      expect(await h.row(here, owner.keycloakId!)).toMatchObject({ status: 'REVOKED' });
    });

    // EO-HOOK-LAST-OWNER-1: two removals of the last two usable owners overlap
    // AFTER the read-only pre-check (both pass it and both reach Davis). The
    // locked re-check inside the transaction decides: one goes through, the
    // other is refused 409 LAST_ADMIN, and the workspace keeps an owner.
    it('two overlapping removals of the last two owners: one is refused 409, one owner stays', async () => {
      const here = await h.workspace();
      const mailboxId = await sharedMailbox(here);
      const owners = [await h.user('owner-a'), await h.user('owner-b')];
      const subjects = owners.map((owner) => owner.keycloakId!);
      const keyOf = new Map<string, string>(); // subject -> its device key id
      for (const owner of owners) {
        await h.member(here, owner.keycloakId!, WorkspaceRole.OWNER);
        const key = await h.admin.calendarDeviceKey.create({
          data: {
            workspaceId: here,
            mailboxId,
            label: 'Phone',
            davisAppId: `davis-${randomUUID().slice(0, 8)}`,
            createdById: owner.id,
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        });
        keyOf.set(owner.keycloakId!, key.id);
      }
      // Davis confirms every revoke and records who got past the pre-check.
      const atDavis: string[] = [];
      const davis = {
        revokeKey: jest.fn(async (appId: string) => {
          atDavis.push(appId);
        }),
      } as unknown as CalendarBridgeClient;
      const racing = new MemberRemovalService(prisma, davis, config);

      // A second session holds both device-key rows. A removal stamps its
      // Davis-confirmed key only AFTER its locked owner re-check, so the first
      // removal stops there, past the re-check and not committed. Without the
      // owner-row lock the second one stops there too, its re-check having seen
      // two owners, and both commit: zero owners. With the lock the second one
      // waits behind the first at the owner rows and counts again after it.
      const settled = await whileHolding(
        h.admin,
        (tx) =>
          tx.$queryRaw`SELECT 1 FROM "calendar_device_keys" WHERE "workspaceId" = ${here} FOR UPDATE`,
        async (held) => {
          const removals = subjects.map((subject) =>
            background(racing.remove(here, subject, { lastOwnerConflict409: true })),
          );
          await waitUntilBlockedBy(h.admin, held.pid, 2);
          // Both are inside their transactions, so both passed the pre-check and Davis.
          expect(atDavis).toHaveLength(2);
          await held.release();
          return Promise.allSettled(removals);
        },
      );

      expect(settled.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
      const refused = settled.findIndex((outcome) => outcome.status === 'rejected');
      const err = (settled[refused] as PromiseRejectedResult).reason;
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject({ statusCode: 409, code: 'LAST_ADMIN' });
      const [kept, gone] = [subjects[refused], subjects[1 - refused]];
      expect(await h.row(here, gone)).toMatchObject({ status: 'REVOKED', role: 'OWNER' });
      expect(await h.row(here, kept)).toMatchObject({
        status: 'ACTIVE',
        role: 'OWNER',
        revokedAt: null,
      });
      // Exactly one usable owner remains: active membership, active user.
      const ownerRows = await h.admin.membership.findMany({
        where: { workspaceId: here, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
      });
      expect(ownerRows.map((row) => row.userKey)).toEqual([kept]);
      expect(await h.admin.user.count({ where: { keycloakId: kept, isActive: true } })).toBe(1);
      // Both keys were revoked at Davis. The refused side's key is stamped
      // after its transaction rolled back, so the database offers no dead key.
      const keys = await h.admin.calendarDeviceKey.findMany({ where: { workspaceId: here } });
      const revokedAt = (subject: string) =>
        keys.find((k) => k.id === keyOf.get(subject))!.revokedAt;
      expect(revokedAt(kept)).not.toBeNull();
      expect(revokedAt(gone)).not.toBeNull();
    });

    // EO-HOOK-LAST-OWNER-1 on PostgreSQL: only a USABLE owner (an ACTIVE OWNER
    // row whose user is active) counts, for protection and for relief. An
    // ADMIN is never an owner, so it is no relief and it is not protected.
    it('only a usable owner counts: a deactivated owner or an active admin is no relief; an admin is removable', async () => {
      const hook = { lastOwnerConflict409: true };
      const expectRefused409 = async (workspaceId: string, subject: string) => {
        const err = await removal.remove(workspaceId, subject, hook).catch((e) => e);
        expect(err).toBeInstanceOf(ConflictException);
        expect(err.getStatus()).toBe(409);
        expect(err.getResponse()).toMatchObject({ statusCode: 409, code: 'LAST_ADMIN' });
        expect(await h.row(workspaceId, subject)).toMatchObject({
          status: 'ACTIVE',
          role: 'OWNER',
          revokedAt: null,
        });
      };

      // The only other owner is deactivated: the usable owner is refused 409.
      const retiredHere = await h.workspace();
      const usable = await h.user('owner-usable');
      const retired = await h.user('owner-retired');
      await h.admin.user.update({ where: { id: retired.id }, data: { isActive: false } });
      await h.member(retiredHere, usable.keycloakId!, WorkspaceRole.OWNER);
      await h.member(retiredHere, retired.keycloakId!, WorkspaceRole.OWNER);
      await expectRefused409(retiredHere, usable.keycloakId!);
      // The deactivated owner itself is not protected, and its removal is no relief.
      await expect(removal.remove(retiredHere, retired.keycloakId!, hook)).resolves.toMatchObject({
        removed: true,
      });
      await expectRefused409(retiredHere, usable.keycloakId!);

      // An owner and an ACTIVE ADMIN: the admin is no relief, the owner is refused 409.
      const adminHere = await h.workspace();
      const owner = await h.user('owner');
      const admin = await h.user('admin');
      await h.member(adminHere, owner.keycloakId!, WorkspaceRole.OWNER);
      await h.member(adminHere, admin.keycloakId!, WorkspaceRole.ADMIN);
      await expectRefused409(adminHere, owner.keycloakId!);
      // That workspace's only ADMIN is removable.
      await expect(removal.remove(adminHere, admin.keycloakId!, hook)).resolves.toMatchObject({
        removed: true,
      });
      expect(await h.row(adminHere, admin.keycloakId!)).toMatchObject({
        status: 'REVOKED',
        role: 'ADMIN',
      });

      // A sole ADMIN with no owner at all is removable too (LAST_ADMIN guards owners).
      const soloHere = await h.workspace();
      const solo = await h.user('solo-admin');
      await h.member(soloHere, solo.keycloakId!, WorkspaceRole.ADMIN);
      await expect(removal.remove(soloHere, solo.keycloakId!, hook)).resolves.toMatchObject({
        removed: true,
      });
      expect(await h.row(soloHere, solo.keycloakId!)).toMatchObject({
        status: 'REVOKED',
        role: 'ADMIN',
      });
    });

    // EOREM-4: one transaction with the membership write.
    it('a refused removal rolls its invitation revoke back with everything else', async () => {
      const here = await h.workspace();
      const owner = await h.user('owner');
      await h.member(here, owner.keycloakId!, WorkspaceRole.OWNER);
      const invite = await pendingInvitation(here, owner.email.toLowerCase());

      // The revoke runs first; the last-owner refusal comes after it.
      await expect(
        removal.remove(here, owner.keycloakId!, { protectLastOwner: true }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(await invitationStatus(invite)).toBe('PENDING');

      const second = await h.user('owner2');
      await h.member(here, second.keycloakId!, WorkspaceRole.OWNER);
      await removal.remove(here, owner.keycloakId!, { protectLastOwner: true });
      expect(await invitationStatus(invite)).toBe('REVOKED');
    });

    // EOREM-4: Bob@Example.com (the user row) against bob@example.com (the invitation).
    it('revokes the pending invitations to the person, lowercase on BOTH sides, in this workspace only', async () => {
      const here = await h.workspace();
      const elsewhere = await h.workspace();
      const stem = `${randomUUID().slice(0, 8)}@${h.tag}.EoRem.Example`;
      const bob = await h.user('bob', { email: `Bob.${stem}` }); // a local user row, mixed case
      await h.member(here, bob.keycloakId!);
      const lower = await pendingInvitation(here, `bob.${stem}`.toLowerCase());
      const upper = await pendingInvitation(here, `BOB.${stem}`.toUpperCase());
      const other = await pendingInvitation(elsewhere, `bob.${stem}`.toLowerCase());
      const stranger = await pendingInvitation(here, `carol.${stem}`.toLowerCase());
      const accepted = await pendingInvitation(here, `bob.${stem}`.toLowerCase());
      await h.admin.invitation.update({ where: { id: accepted }, data: { status: 'ACCEPTED' } });

      await removal.remove(here, bob.keycloakId!);

      expect(await invitationStatus(lower)).toBe('REVOKED');
      expect(await invitationStatus(upper)).toBe('REVOKED');
      expect(await invitationStatus(other)).toBe('PENDING');
      expect(await invitationStatus(stranger)).toBe('PENDING');
      expect(await invitationStatus(accepted)).toBe('ACCEPTED');
    });

    // Round 2: the bound on eventAt is five SECONDS (clock skew, nothing more).
    it('an event stamped minutes ahead is refused whole, before and after a plain removal', async () => {
      const here = await h.workspace({ org: randomUUID() });
      const ada = await h.user('ada');
      const key = ada.keycloakId!;
      await h.member(here, key);
      // The control plane's own route, with the real services behind it.
      const controller = new WorkspaceProvisioningController(
        new WorkspaceProvisioningService(prisma),
        removal,
      );
      const early = () => ({ eventAt: new Date(Date.now() + 2 * 60_000).toISOString() });

      // Sent first: 400, and nobody is removed (no moment minutes ahead is ever stored).
      await expect(controller.removeMember(here, key, early())).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(await h.row(here, key)).toMatchObject({ status: 'ACTIVE', revokedAt: null });

      // A removal without eventAt (the app's own screen, or a control plane that sends none)...
      await removal.remove(here, key);
      const removedAt = (await h.row(here, key))!.revokedAt!;
      // ...and the early event delivered after it: refused again, the record is untouched.
      await expect(controller.removeMember(here, key, early())).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(await h.row(here, key)).toEqual({
        status: 'REVOKED',
        role: 'MEMBER',
        isDefault: false,
        revokedAt: removedAt,
      });

      // Inside the bound the event is taken as given: the later of it and the clock.
      const near = new Date(Math.floor(await h.dbNow()) + 3_000);
      await controller.removeMember(here, key, { eventAt: near.toISOString() });
      expect((await h.row(here, key))!.revokedAt).toBe(near.getTime());
    });

    // Round 2: one person, two membership keys.
    it('removes the person under EVERY key they are known by, whichever key names them', async () => {
      const here = await h.workspace();
      const other = await h.workspace();
      const ada = await h.user('ada');
      const [id, sub] = [ada.id, ada.keycloakId!];
      // A linked account that still has the row from before it was linked.
      await h.member(here, id, WorkspaceRole.OWNER);
      await h.member(here, sub, WorkspaceRole.MEMBER);
      await h.member(other, id);
      const desk = await sharedMailbox(here);
      await h.admin.mailboxGrant.createMany({
        data: [id, sub].map((memberKey) => ({
          workspaceId: here,
          memberKey,
          mailboxAccountId: desk,
        })),
      });

      // The legacy row is the ONLY owner: it counts, so the removal is refused whole.
      await expect(removal.remove(here, sub, { protectLastOwner: true })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(await h.row(here, id)).toMatchObject({ status: 'ACTIVE' });
      expect(await h.row(here, sub)).toMatchObject({ status: 'ACTIVE' });

      const owner = await h.user('owner');
      await h.member(here, owner.keycloakId!, WorkspaceRole.OWNER);
      await expect(removal.remove(here, sub, { protectLastOwner: true })).resolves.toMatchObject({
        removed: true,
      });
      const removedAt = (await h.row(here, sub))!.revokedAt;
      expect(removedAt).not.toBeNull();
      expect(await h.row(here, id)).toEqual({
        status: 'REVOKED',
        role: 'OWNER',
        isDefault: false,
        revokedAt: removedAt,
      });
      // Off the roster and out of the owner count, with no grant left under either key.
      const workspaces = new WorkspacesService(
        prisma,
        new MembershipService(prisma, config),
        removal,
      );
      expect((await workspaces.listMembers(here, owner)).map((m) => m.user_key)).toEqual([
        owner.keycloakId,
      ]);
      expect(
        await h.admin.membership.count({
          where: { workspaceId: here, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
        }),
      ).toBe(1);
      expect(await h.admin.mailboxGrant.count({ where: { workspaceId: here } })).toBe(0);
      // Their other workspace is untouched.
      expect(await h.row(other, id)).toMatchObject({ status: 'ACTIVE', revokedAt: null });

      // Named by the user id instead: the row under the Keycloak subject goes too.
      const second = await h.workspace();
      await h.member(second, id);
      await h.member(second, sub, WorkspaceRole.ADMIN);
      await removal.remove(second, id);
      expect(await h.row(second, id)).toMatchObject({ status: 'REVOKED' });
      expect(await h.row(second, sub)).toMatchObject({ status: 'REVOKED', role: 'ADMIN' });
      // And no row is invented under a key that had none.
      const third = await h.workspace();
      await h.member(third, sub);
      await removal.remove(third, sub);
      expect(await h.row(third, id)).toBeNull();
    });

    it('revoking an invitation and removing its invitee overlap without a deadlock', async () => {
      const here = await h.workspace();
      const owner = await h.user('owner');
      const ada = await h.user('ada');
      await h.member(here, owner.keycloakId!, WorkspaceRole.OWNER);
      await h.member(here, ada.keycloakId!);
      const invite = await pendingInvitation(here, ada.email.toLowerCase());
      const workspaces = new WorkspacesService(
        prisma,
        new MembershipService(prisma, config),
        removal,
      );
      // Both want the invitation row first; neither holds anything the other needs.
      const settled = await whileHolding(
        h.admin,
        (tx) => tx.$queryRaw`SELECT 1 FROM "invitations" WHERE "id" = ${invite} FOR UPDATE`,
        async (held) => {
          const revoking = background(workspaces.revokeInvite(here, owner, invite));
          const removing = background(removal.remove(here, ada.keycloakId!));
          await waitUntilBlockedBy(h.admin, held.pid, 2);
          await held.release();
          return Promise.allSettled([revoking, removing]);
        },
      );
      expect(settled).toMatchObject([{ status: 'fulfilled' }, { status: 'fulfilled' }]);
      expect(await invitationStatus(invite)).toBe('REVOKED');
      expect(await h.row(here, ada.keycloakId!)).toMatchObject({ status: 'REVOKED' });
    });

    it('finds the invitations of a local account removed by its user id', async () => {
      const here = await h.workspace();
      const local = await h.user('local', { local: true });
      await h.member(here, local.id);
      const invite = await pendingInvitation(here, local.email.toLowerCase());
      await removal.remove(here, local.id);
      expect(await invitationStatus(invite)).toBe('REVOKED');
      expect(await h.row(here, local.id)).toMatchObject({ status: 'REVOKED' });
    });

    it('an accept that overlaps the removal neither deadlocks nor survives it', async () => {
      const here = await h.workspace();
      const owner = await h.user('owner');
      const ada = await h.user('ada');
      await h.member(here, owner.keycloakId!, WorkspaceRole.OWNER);
      await h.member(here, ada.keycloakId!);
      const workspaces = new WorkspacesService(
        prisma,
        new MembershipService(prisma, config),
        removal,
      );
      // A pending invitation to a person who is already a member (they joined
      // another way): accepting it is legal and locks invitation, then member.
      const invite = await pendingInvitation(here, ada.email.toLowerCase());
      const token = `tok-${randomUUID()}`;
      await h.admin.$executeRaw`
        UPDATE "invitations" SET "tokenHash" = encode(sha256(convert_to(${token}, 'UTF8')), 'hex')
        WHERE "id" = ${invite}`;

      // Hold the workspace row: the accept stops AFTER it locked its
      // invitation and BEFORE it reaches the membership row.
      const [accepted, removed] = await whileHolding(
        h.admin,
        (tx) => tx.$queryRaw`SELECT 1 FROM "workspaces" WHERE "id" = ${here} FOR UPDATE`,
        async (held) => {
          const accepting = background(workspaces.acceptInvite(ada, token));
          await waitUntilBlockedBy(h.admin, held.pid);
          // The removal now runs into the accept. In the old order (membership
          // first, invitations second) the two wait on each other: 40P01.
          const removing = background(removal.remove(here, ada.keycloakId!));
          await waitUntilBlockedBy(h.admin, held.pid, 2);
          await held.release();
          return Promise.allSettled([accepting, removing]);
        },
      );

      expect(removed).toMatchObject({ status: 'fulfilled' });
      expect(accepted).toMatchObject({ status: 'fulfilled' });
      // Whatever the order, the removal is the last word.
      expect(await h.row(here, ada.keycloakId!)).toMatchObject({ status: 'REVOKED' });
    });

    // EOREM-6: the token minted for the workspace goes with the membership.
    it('revokes the token bound to this workspace; the others follow the last-membership rule', async () => {
      const here = await h.workspace();
      const elsewhere = await h.workspace();
      const ada = await h.user('ada');
      const key = ada.keycloakId!;
      await h.member(here, key);
      await h.member(elsewhere, key);
      const pats = new PatService(prisma);
      const mint = (workspaceId: string) =>
        pats.createPat(ada.id, `cli-${workspaceId.slice(0, 4)}`, {
          scopes: ['mail:read'],
          expiresAt: new Date(Date.now() + 86_400_000),
          workspaceId,
        });
      const tokenHere = await mint(here);
      const tokenElsewhere = await mint(elsewhere);
      const legacy = await mint(here);
      await h.admin.personalAccessToken.update({
        where: { id: legacy.id },
        data: { workspaceId: null }, // minted before tokens were bound
      });
      const revoked = async (id: string) =>
        (await h.admin.personalAccessToken.findUniqueOrThrow({ where: { id } })).revokedAt !== null;

      await expect(removal.plan(here, key)).resolves.toMatchObject({
        member: true,
        personal_access_tokens: 1,
      });
      const first = await removal.remove(here, key);
      expect(first.revoked.personal_access_tokens).toBe(1);
      expect(await revoked(tokenHere.id)).toBe(true);
      await expect(pats.resolvePat(tokenHere.token)).resolves.toBeNull();
      // Still a member elsewhere: that token works, the unbound one is kept.
      expect(await revoked(tokenElsewhere.id)).toBe(false);
      await expect(pats.resolvePat(tokenElsewhere.token)).resolves.toMatchObject({ id: ada.id });
      expect(await revoked(legacy.id)).toBe(false);
      await expect(removal.plan(here, key)).resolves.toMatchObject({
        member: false,
        personal_access_tokens: 0,
      });

      // Added back by hand: the token of the removed membership stays dead.
      await h.admin.membership.update({
        where: { userKey_workspaceId: { userKey: key, workspaceId: here } },
        data: { status: MembershipStatus.ACTIVE, revokedAt: null },
      });
      await expect(pats.resolvePat(tokenHere.token)).resolves.toBeNull();

      // The last active membership takes every remaining token with it; the
      // REVOKED row in the first workspace does not count as "a member elsewhere".
      await removal.remove(here, key);
      const last = await removal.remove(elsewhere, key);
      expect(last.revoked.personal_access_tokens).toBe(2);
      expect(await revoked(tokenElsewhere.id)).toBe(true);
      expect(await revoked(legacy.id)).toBe(true);
    });
  });

  // The application clock is a year behind the database's. A moment written by
  // `new Date()` would be a year old; one written by the database is now.
  // Round 2: the five-second bound on eventAt is measured by the DATABASE clock.
  describe.each([
    ['a minute FAST', 60_000],
    ['a minute slow', -60_000],
    ['a year behind', -APP_CLOCK_BEHIND_MS],
  ])('eventAt with the app clock %s', (_label, shift) => {
    let prisma: PrismaService;
    let removal: MemberRemovalService;
    let controller: WorkspaceProvisioningController;

    beforeAll(async () => {
      prisma = await h.runtime('UTC');
      removal = new MemberRemovalService(prisma, bridge, config);
      controller = new WorkspaceProvisioningController(
        new WorkspaceProvisioningService(prisma),
        removal,
      );
    });
    beforeEach(() => appClockShiftedBy(shift));
    afterEach(() => jest.useRealTimers());

    it('the answer is the same as with a true clock: 30 s ahead of the database is 400, 3 s is taken', async () => {
      const here = await h.workspace({ org: randomUUID() });
      const ada = await h.user('ada');
      const key = ada.keycloakId!;
      await h.member(here, key);
      const fromDb = async (ms: number) => new Date(Math.floor(await h.dbNow()) + ms);

      // Thirty seconds ahead of the DATABASE clock: refused, nobody removed.
      // (A node a minute fast would see it as thirty seconds in the PAST.)
      const tooEarly = await fromDb(30_000);
      await expect(
        controller.removeMember(here, key, { eventAt: tooEarly.toISOString() }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(removal.remove(here, key, { eventAt: tooEarly })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(await h.row(here, key)).toMatchObject({ status: 'ACTIVE', revokedAt: null });

      // Three seconds ahead of the DATABASE clock: taken as given.
      // (A node a minute slow, or a year behind, would see it far in the future.)
      const near = await fromDb(3_000);
      await controller.removeMember(here, key, { eventAt: near.toISOString() });
      expect(await h.row(here, key)).toMatchObject({
        status: 'REVOKED',
        revokedAt: near.getTime(),
      });
    });
  });

  describe('with the app clock a year behind the database clock', () => {
    let prisma: PrismaService;
    let removal: MemberRemovalService;

    beforeAll(async () => {
      prisma = await h.runtime('UTC');
      removal = new MemberRemovalService(prisma, bridge, config);
    });
    beforeEach(() => appClockOneYearBehind());
    afterEach(() => jest.useRealTimers());

    it('stamps the removal, the repeat and the no-row removal with the DATABASE clock', async () => {
      expect(Date.now()).toBeLessThan((await h.dbNow()) - APP_CLOCK_BEHIND_MS / 2);
      const here = await h.workspace();
      const ada = await h.user('ada');
      await h.member(here, ada.keycloakId!);
      const never = `kc-never-${randomUUID()}`;

      const before = await h.dbNow();
      await removal.remove(here, ada.keycloakId!);
      await removal.remove(here, never);
      expect((await h.row(here, ada.keycloakId!))!.revokedAt!).toBeGreaterThanOrEqual(
        Math.floor(before) - 1,
      );
      expect((await h.row(here, never))!.revokedAt!).toBeGreaterThanOrEqual(Math.floor(before) - 1);

      const again = await h.dbNow();
      await removal.remove(here, ada.keycloakId!);
      expect((await h.row(here, ada.keycloakId!))!.revokedAt!).toBeGreaterThanOrEqual(
        Math.floor(again) - 1,
      );
    });
  });

  // Contract C8: the operator runbook's own SQL, read from the file and run as
  // written (its :parameters bound to literals of this test's workspace).
  describe('the operator runbook (docs/ops/customer-data-export-and-deletion.md)', () => {
    const runbook = readFileSync(
      join(__dirname, '../../../docs/ops/customer-data-export-and-deletion.md'),
      'utf8',
    );
    /** One whole statement of the runbook: from the line that starts it to its `;`. */
    const statement = (start: RegExp) => {
      const lines = runbook.split('\n');
      const from = lines.findIndex((line) => start.test(line));
      if (from < 0) throw new Error(`runbook statement not found: ${start}`);
      const to = lines.findIndex((line, i) => i >= from && line.trimEnd().endsWith(';'));
      const sql = lines.slice(from, to + 1).join('\n');
      // This database is shared with the suites running beside this one: a
      // statement that is not fenced to one workspace is never run here.
      const fenced = /^INSERT /.test(sql)
        ? /SELECT k, :w, /.test(sql)
        : /WHERE (m\.)?"workspaceId" = :w AND /.test(sql);
      if (to < 0 || !fenced) {
        throw new Error(`runbook statement is not fenced to :w, not running it: ${sql}`);
      }
      return sql;
    };
    const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
    const list = (values: string[]) => `ARRAY[${values.map(quote).join(', ')}]::text[]`;
    const run = (sql: string, params: Record<string, string>) =>
      h.admin.$executeRawUnsafe(
        sql.replace(/(?<!:):([a-z_]+)/g, (_all, name: string) => {
          if (!(name in params)) throw new Error(`runbook parameter :${name} has no value here`);
          return params[name];
        }),
      );

    it('no statement deletes or revokes a membership without the rule', () => {
      const revoke = statement(/^UPDATE "memberships" SET "status" = 'REVOKED'/);
      const remove = statement(/^DELETE FROM "memberships"/);
      const sql = runbook.replace(/^--.*$/gm, '');
      expect(sql.match(/UPDATE "memberships"/g)).toHaveLength(1);
      expect(sql.match(/DELETE FROM "memberships"/g)).toHaveLength(1);
      expect(revoke).toContain(
        `"revokedAt" = GREATEST("revokedAt", date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC'),`,
      );
      expect(revoke).toContain('"isDefault" = false');
      expect(revoke).toContain('"userKey" = ANY(:revoke_member_keys)');
      expect(remove).toContain(':erase_entire_org = true OR EXISTS');
    });

    it('its revocation leaves a stamped REVOKED row under every key, and a sign-in cannot undo it', async () => {
      const org = randomUUID();
      const here = await h.workspace({ org });
      const ada = await h.user('ada');
      const [id, sub] = [ada.id, ada.keycloakId!];
      await h.member(here, id, WorkspaceRole.ADMIN, MembershipStatus.ACTIVE, { isDefault: true });
      const params = { w: quote(here), revoke_member_keys: list([id, sub]) };
      const before = await h.dbNow();
      await run(statement(/^UPDATE "memberships" SET "status" = 'REVOKED'/), params);
      await run(statement(/^INSERT INTO "memberships" \("userKey"/), params);
      const after = await h.dbNow();

      for (const key of [id, sub]) {
        const row = (await h.row(here, key))!;
        expect(row).toMatchObject({ status: 'REVOKED', isDefault: false });
        expect(row.revokedAt!).toBeGreaterThanOrEqual(Math.floor(before) - 1);
        expect(row.revokedAt!).toBeLessThanOrEqual(Math.ceil(after) + 1);
      }
      expect(await h.row(here, id)).toMatchObject({ role: 'ADMIN' });
      expect(await h.row(here, sub)).toMatchObject({ role: 'VIEWER' });

      const prisma = await h.runtime('UTC');
      await new EntitledSignIn(prisma).ensureEntitledWorkspace({
        user: ada,
        entitlement: { orgId: org, role: 'owner', entitlements: ['email_ops_access'] },
      });
      expect(
        await h.admin.membership.count({
          where: { workspaceId: here, status: MembershipStatus.ACTIVE },
        }),
      ).toBe(0);
    });

    it('its delete keeps the row while the workspace and the user both stay', async () => {
      const here = await h.workspace();
      const other = await h.workspace();
      const [stays, goes, elsewhere] = [
        await h.user('stays'),
        await h.user('goes'),
        await h.user('elsewhere'),
      ];
      for (const person of [stays, goes, elsewhere]) {
        await h.member(here, person.keycloakId!, WorkspaceRole.MEMBER, MembershipStatus.REVOKED);
      }
      await h.member(other, elsewhere.id);
      const keys = [stays, goes, elsewhere].map((person) => person.keycloakId!);
      const remove = statement(/^DELETE FROM "memberships"/);
      const params = {
        w: quote(here),
        delete_ids_memberships: list(keys),
        erase_entire_org: 'false',
        // `goes` leaves altogether; `elsewhere` is approved too but is still a
        // member of another workspace, so their user row will stay.
        delete_ids_users: list([goes.id, elsewhere.id]),
      };
      expect(await run(remove, params)).toBe(1);
      expect(await h.row(here, stays.keycloakId!)).toMatchObject({ status: 'REVOKED' });
      expect(await h.row(here, elsewhere.keycloakId!)).toMatchObject({ status: 'REVOKED' });
      expect(await h.row(here, goes.keycloakId!)).toBeNull();

      // The workspace itself goes: every approved row is deleted.
      expect(await run(remove, { ...params, erase_entire_org: 'true' })).toBe(2);
      expect(await h.admin.membership.count({ where: { workspaceId: here } })).toBe(0);
    });
  });

  // The migration's backfill, run as written (scoped to one workspace so it
  // cannot touch rows of a suite running beside this one).
  describe.each(ZONES)('the migration backfill under session TimeZone %s', (zone) => {
    it('stamps REVOKED rows that have no moment with UTC now, and nothing else', async () => {
      const sql = readFileSync(
        join(
          __dirname,
          '../../prisma/migrations/20261128000000_membership_revoked_at/migration.sql',
        ),
        'utf8',
      );
      const backfill = /UPDATE "memberships"\s+SET "revokedAt" = [^;]+;/.exec(
        sql.replace(/^--.*$/gm, ''),
      )?.[0];
      expect(backfill).toBeDefined();

      const here = await h.workspace();
      const fixed = new Date('2026-06-01T12:00:00.000Z');
      await h.member(here, 'revoked-null', WorkspaceRole.MEMBER, MembershipStatus.REVOKED);
      await h.member(here, 'revoked-stamped', WorkspaceRole.MEMBER, MembershipStatus.REVOKED);
      await h.admin.membership.update({
        where: { userKey_workspaceId: { userKey: 'revoked-stamped', workspaceId: here } },
        data: { revokedAt: fixed },
      });
      await h.member(here, 'active', WorkspaceRole.MEMBER, MembershipStatus.ACTIVE);
      await h.member(here, 'suspended', WorkspaceRole.MEMBER, MembershipStatus.SUSPENDED);

      const before = await h.dbNow();
      await h.admin.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
        await tx.$executeRawUnsafe(backfill!.replace(/;\s*$/, ` AND "workspaceId" = '${here}';`));
      });
      const after = await h.dbNow();

      const stamped = (await h.row(here, 'revoked-null'))!.revokedAt!;
      expect(stamped).toBeGreaterThanOrEqual(Math.floor(before) - 1_000);
      expect(stamped).toBeLessThanOrEqual(Math.ceil(after) + 1);
      expect((await h.row(here, 'revoked-stamped'))!.revokedAt).toBe(fixed.getTime());
      expect((await h.row(here, 'active'))!.revokedAt).toBeNull();
      expect((await h.row(here, 'suspended'))!.revokedAt).toBeNull();
    });
  });
});
