import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { MembershipService } from '../common/workspace/membership.service';
import { CalendarDevicesService } from './calendar-devices.service';
import { CalendarBridgeClient, CalendarBridgeCreatedKey } from './calendar-bridge.client';
import { CalendarDevicesController } from './calendar-devices.controller';
import { CalendarService } from './calendar.service';

/**
 * ISO-EO-1: a signed-in member of workspace A must not be able to see, create
 * or revoke calendar device keys that live in workspace B.
 *
 * Two rings are locked here, mirroring how production resolves the workspace:
 *   1. The control-plane gate — MembershipService.resolveAndAuthorize: an active
 *      member of A requesting B's workspace id is refused with 403 (fail closed),
 *      whatever EMAIL_OPS_TENANCY_ENABLED says.
 *   2. The service fence — CalendarDevicesService: even a caller who already
 *      resolved into A cannot read B's device rows through A's resolved
 *      workspace, and a create/revoke against B's mailbox or B's key row is
 *      refused with a 404-equivalent (foreign row resolves to null → NotFound).
 *
 * RLS is inert under the owner role today, so the explicit workspaceId
 * predicate + the workspace-scoped mailbox resolve are the real guards — these
 * prove both against the verify DB.
 */
// Integration DB URL (verify Postgres). Overridable via TEST_DATABASE_URL (CI service container);
// defaults to the historical verify DB so local runs are unchanged.
const DB_URL = TEST_DATABASE_URL;

let seq = 0;

function fresh(tag: string): string {
  seq += 1;
  return `${tag}-${Date.now().toString(36)}-${seq}`;
}

describe('Calendar device keys — signed-in cross-workspace isolation (ISO-EO-1, integration)', () => {
  let prisma: PrismaService;
  let membership: MembershipService;
  const A = randomUUID();
  const B = randomUUID();
  let userA: User;
  let userB: User;
  let devices: CalendarDevicesService;
  let fakeBridge: {
    createKey: jest.Mock;
    revokeKey: jest.Mock;
    calls: string[];
  };
  let controller: CalendarDevicesController;
  let mbA: string;
  let mbB: string;

  const makeUser = async (tag: string): Promise<User> =>
    prisma.user.create({
      data: {
        id: fresh(tag),
        keycloakId: `kc-${fresh(tag)}`,
        email: `${fresh(tag)}@iso-ctest.test`,
        username: `iso-${fresh(tag)}`,
      },
    });

  const addMember = (workspaceId: string, user: User, role: WorkspaceRole) =>
    prisma.membership.create({
      data: { userKey: user.keycloakId!, workspaceId, role, status: MembershipStatus.ACTIVE },
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    for (const [id, slug] of [
      [A, `iso-eo1-a-${seq}`],
      [B, `iso-eo1-b-${seq}`],
    ]) {
      await prisma.workspace.upsert({
        where: { id },
        update: {},
        create: { id, slug, displayName: slug },
      });
    }
    membership = new MembershipService(prisma, new ConfigService());
    userA = await makeUser('member-a');
    userB = await makeUser('member-b');
    await addMember(A, userA, WorkspaceRole.OWNER);
    await addMember(B, userB, WorkspaceRole.OWNER);

    fakeBridge = {
      calls: [],
      createKey: jest.fn(async () => {
        const app_id = fresh('davis');
        fakeBridge.calls.push(`create:${app_id}`);
        return {
          app_id,
          secret: 'secret-material',
          username: 'bridge-user',
          expires_at: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
        } satisfies CalendarBridgeCreatedKey;
      }),
      revokeKey: jest.fn(async (appId: string) => {
        fakeBridge.calls.push(`revoke:${appId}`);
      }),
    };
    devices = new CalendarDevicesService(
      prisma,
      {
        createKey: fakeBridge.createKey,
        revokeKey: fakeBridge.revokeKey,
      } as unknown as CalendarBridgeClient,
      new ConfigService(),
    );
    controller = new CalendarDevicesController(
      devices,
      {
        calendarBackend: jest.fn(async () => 'legacy'),
      } as unknown as CalendarService,
      { deviceStatus: jest.fn() } as never,
    );
    mbA = (
      await prisma.mailboxAccount.create({
        data: { workspaceId: A, emailAddress: `desk-a-${seq}@iso-ctest.test` },
      })
    ).id;
    mbB = (
      await prisma.mailboxAccount.create({
        data: { workspaceId: B, emailAddress: `desk-b-${seq}@iso-ctest.test` },
      })
    ).id;
  });

  afterAll(async () => {
    if (!prisma) return;
    // S6: delete children before workspaces.
    for (const id of [A, B]) {
      await prisma.calendarDeviceKey.deleteMany({ where: { workspaceId: id } });
      await prisma.mailboxAccount.deleteMany({ where: { workspaceId: id } });
      await prisma.membership.deleteMany({ where: { workspaceId: id } });
      await prisma.workspace.deleteMany({ where: { id } });
    }
    await prisma.user.deleteMany({ where: { email: { endsWith: '@iso-ctest.test' } } });
    await prisma.$disconnect();
  });

  it('the control plane refuses a member of A who requests workspace B (403, fail closed)', async () => {
    await expect(membership.resolveAndAuthorize(userA, B)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    // A member of B resolving B is unaffected.
    await expect(membership.resolveAndAuthorize(userB, B)).resolves.toBe(B);
  });

  it('a member of A sees no calendar device keys in B, and A still sees its own', async () => {
    const rowB = await prisma.calendarDeviceKey.create({
      data: {
        workspaceId: B,
        mailboxId: mbB,
        label: 'B device',
        davisAppId: fresh('davis'),
        createdById: userB.id,
        expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      },
    });
    const rowA = await prisma.calendarDeviceKey.create({
      data: {
        workspaceId: A,
        mailboxId: mbA,
        label: 'A device',
        davisAppId: fresh('davis'),
        createdById: userA.id,
        expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
      },
    });

    // A's member, acting inside their own workspace A, never sees B's row.
    const inA = await devices.list(A, userA.keycloakId, mbA);
    expect(inA.map((v) => v.id)).toContain(rowA.id);
    expect(inA.map((v) => v.id)).not.toContain(rowB.id);

    // And even though the row id is known, it is un-reachable from A:
    await expect(devices.revoke(A, userA.keycloakId, rowB.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );

    // B's data is untouched by A's probe.
    const stillB = await prisma.calendarDeviceKey.findFirst({ where: { id: rowB.id } });
    expect(stillB!.revokedAt).toBeNull();
  });

  it('a member of A cannot create a device key against a B mailbox (foreign mailbox is 404)', async () => {
    fakeBridge.calls.length = 0;
    await expect(
      devices.create(A, userA.keycloakId, userA.id, { mailboxId: mbB, label: 'hijack' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fakeBridge.createKey).not.toHaveBeenCalled();
    const rows = await prisma.calendarDeviceKey.findMany({ where: { workspaceId: A } });
    expect(rows.some((r) => r.mailboxId === mbB)).toBe(false);
  });

  it('S4: controller revoke of B real device row → 404, B row unchanged; list with B mailboxId empty', async () => {
    const request = { user: userA } as never;

    // Seed B's real device row (the fixture created in test 2 is scoped to B).
    const rowB = await prisma.calendarDeviceKey.findFirst({ where: { workspaceId: B } });
    expect(rowB).not.toBeNull();
    const bLabel = rowB!.label;

    // A attempts to revoke B's real device row through the controller.
    // loadVisibleKey resolves { id, workspaceId: A } → null → 404.
    await expect(
      controller.revoke(A, userA, request, rowB!.id),
    ).rejects.toBeInstanceOf(NotFoundException);

    // B's row is untouched: revokedAt is still null, label unchanged.
    const stillB = await prisma.calendarDeviceKey.findFirst({ where: { id: rowB!.id } });
    expect(stillB!.revokedAt).toBeNull();
    expect(stillB!.label).toBe(bLabel);

    // A listing devices with mailboxId = B's mailbox → 404 (mailbox not in A).
    await expect(devices.list(A, userA.keycloakId, mbB)).rejects.toBeInstanceOf(
      NotFoundException,
    );

    // A cannot create against B's mailbox (bridge never called).
    fakeBridge.calls.length = 0;
    await expect(
      controller.create(A, userA, request, { mailboxId: mbB, label: 'hijack' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fakeBridge.createKey).not.toHaveBeenCalled();
  });
});
