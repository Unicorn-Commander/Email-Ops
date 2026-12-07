import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { MembershipStatus, Prisma, WorkspaceRole } from '@prisma/client';
import { AuthService } from '../../auth/auth.service';
import { __resetAccessListCacheForTests } from '../../auth/access-list';
import { CalendarBridgeClient } from '../../calendar/calendar-bridge.client';
import { MemberRemovalService } from '../../provisioning/member-removal.service';
import { WorkspaceProvisioningService } from '../../workspaces/workspace-provisioning.service';
import {
  background,
  Harness,
  openHarness,
  waitUntilBlockedBy,
  whileHolding,
  ZONES,
} from '../../../test/removed-member-harness';
import * as revocation from './membership-revocation';
import {
  carryRemovals,
  lockPersonKeys,
  readDbNow,
  reviveAt,
  writeRevoked,
} from './membership-revocation';
import { MembershipService } from './membership.service';
import { WorkspacesService } from '../../workspaces/workspaces.service';
import {
  BootstrapPruneRevertRecord,
  pruneForeignBootstrapMemberships,
  revertBootstrapPrune,
} from './bootstrap-membership-prune';

/** EO-REBIND-1: real PostgreSQL, runtime role, no HTTP or identity-provider calls. */
describe.each(ZONES)('EO-REBIND-1 removal fences (%s)', (zone) => {
  let h: Harness;
  const userIds: string[] = [];
  async function testUser(name: string, opts: { local?: boolean } = {}) {
    const user = await h.user(name, { ...opts, email: `${name}-${randomUUID()}@example.com` });
    userIds.push(user.id);
    return user;
  }
  const envNames = ['EMAIL_OPS_ALLOW_KEYCLOAK_REBIND', 'EMAIL_OPS_ACCESS_LIST'];
  const saved = envNames.map((name) => process.env[name]);

  beforeAll(async () => {
    h = await openHarness('rebind');
    process.env.EMAIL_OPS_ALLOW_KEYCLOAK_REBIND = 'true';
    process.env.EMAIL_OPS_ACCESS_LIST = 'nobody@example.com:OWNER';
    __resetAccessListCacheForTests();
    jest.spyOn(global, 'fetch').mockImplementation(async () => {
      throw new Error('Network is forbidden in EO-REBIND-1 tests');
    });
  });
  afterAll(async () => {
    envNames.forEach((name, i) => {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    });
    __resetAccessListCacheForTests();
    jest.restoreAllMocks();
    if (h) await h.admin.user.deleteMany({ where: { id: { in: userIds } } });
    await h?.close();
  });

  async function world() {
    const prisma = await h.runtime(zone);
    const config = new ConfigService({ EMAIL_OPS_TENANCY_ENABLED: 'true' });
    return {
      prisma,
      auth: new AuthService(new JwtService(), prisma),
      removal: new MemberRemovalService(
        prisma,
        { revokeKey: jest.fn() } as unknown as CalendarBridgeClient,
        config,
      ),
    };
  }

  it.each(['entitled', 'bootstrap'])(
    'R1: rebind carries a removed old subject through %s sign-in',
    async (signIn) => {
      const { prisma, auth, removal } = await world();
      const org = randomUUID();
      const ws = await h.workspace({ org });
      const user = await testUser('mira');
      const oldKey = user.keycloakId!;
      const newKey = `kc-new-${randomUUID()}`;
      await h.member(ws, oldKey, WorkspaceRole.ADMIN);
      await removal.remove(ws, oldKey);
      const revoked = await h.row(ws, oldKey);

      const rebound = await auth.validateKeycloakUser(newKey, {
        email: user.email,
        email_verified: true,
      });
      if (signIn === 'entitled') {
        await new WorkspaceProvisioningService(prisma).ensureEntitledWorkspace({
          user: rebound,
          entitlement: { orgId: org, role: 'owner' },
        });
      }
      process.env.EMAIL_OPS_ACCESS_LIST = `${user.email}:OWNER`;
      __resetAccessListCacheForTests();
      const bootstrap = new MembershipService(
        prisma,
        new ConfigService({
          DEFAULT_WORKSPACE_ID: ws,
          EMAIL_OPS_TENANCY_ENABLED: 'true',
          EMAIL_OPS_BOOTSTRAP_DOMAINS: user.email.split('@')[1],
        }),
      );
      if (signIn === 'bootstrap') await bootstrap.ensureSeededMembership(rebound);
      expect(await h.row(ws, newKey)).toEqual(revoked);
      expect(await h.row(ws, oldKey)).toBeNull();
      expect(rebound.id).toBe(user.id);
    },
  );

  it.each([true, false])('F1: moves every source key (unlinked=%s)', async (local) => {
    const { auth, prisma } = await world();
    const user = await testUser('all-keys', { local });
    const newKey = `kc-all-${randomUUID()}`;
    const activeWs = await h.workspace();
    const revokedWs = await h.workspace();
    await h.member(activeWs, user.id, WorkspaceRole.ADMIN, MembershipStatus.ACTIVE, {
      isDefault: true,
    });
    await h.member(revokedWs, user.id, WorkspaceRole.VIEWER);
    await writeRevoked(prisma, revokedWs, user.id);
    const sources = [
      { ws: activeWs, key: user.id },
      { ws: revokedWs, key: user.id },
    ];
    if (user.keycloakId) {
      const oldWs = await h.workspace();
      await h.member(oldWs, user.keycloakId, WorkspaceRole.OWNER);
      sources.push({ ws: oldWs, key: user.keycloakId });
    }
    const before = await Promise.all(sources.map(({ ws, key }) => h.row(ws, key)));
    const linked = await auth.validateKeycloakUser(newKey, {
      email: user.email,
      email_verified: true,
    });
    expect(linked.keycloakId).toBe(newKey);
    for (const [i, { ws, key }] of sources.entries()) {
      expect(await h.row(ws, newKey)).toEqual(before[i]);
      expect(await h.row(ws, key)).toBeNull();
    }
  });

  it.each([true, false])('F1: a clash rolls back every source key (unlinked=%s)', async (local) => {
    const { auth, prisma } = await world();
    const user = await testUser('all-keys-collision', { local });
    const newKey = `kc-clash-${randomUUID()}`;
    const activeWs = await h.workspace();
    const revokedWs = await h.workspace();
    await h.member(activeWs, user.id, WorkspaceRole.ADMIN);
    await h.member(revokedWs, user.id, WorkspaceRole.VIEWER);
    await writeRevoked(prisma, revokedWs, user.id);
    await h.member(revokedWs, newKey, WorkspaceRole.OWNER);
    const sources = [
      { ws: activeWs, key: user.id },
      { ws: revokedWs, key: user.id },
      { ws: revokedWs, key: newKey },
    ];
    if (user.keycloakId) {
      const oldWs = await h.workspace();
      await h.member(oldWs, user.keycloakId, WorkspaceRole.MEMBER);
      sources.push({ ws: oldWs, key: user.keycloakId });
    }
    const before = await Promise.all(sources.map(({ ws, key }) => h.row(ws, key)));
    await expect(
      auth.validateKeycloakUser(newKey, {
        email: user.email,
        email_verified: true,
      }),
    ).rejects.toThrow();
    expect((await h.admin.user.findUniqueOrThrow({ where: { id: user.id } })).keycloakId).toBe(
      user.keycloakId,
    );
    for (const [i, { ws, key }] of sources.entries()) {
      expect(await h.row(ws, key)).toEqual(before[i]);
    }
    expect(await h.row(activeWs, newKey)).toBeNull();
  });

  it('R1: a conflicting destination rolls back the identity and every membership', async () => {
    const { auth } = await world();
    const ws = await h.workspace();
    const user = await testUser('collision');
    const newKey = `kc-collision-${randomUUID()}`;
    await h.member(ws, user.keycloakId!, WorkspaceRole.MEMBER, MembershipStatus.REVOKED);
    await h.member(ws, newKey);
    await expect(
      auth.validateKeycloakUser(newKey, {
        email: user.email,
        email_verified: true,
      }),
    ).rejects.toThrow();
    expect((await h.admin.user.findUniqueOrThrow({ where: { id: user.id } })).keycloakId).toBe(
      user.keycloakId,
    );
    expect((await h.row(ws, user.keycloakId!))?.status).toBe('REVOKED');
    expect((await h.row(ws, newKey))?.status).toBe('ACTIVE');
  });
  it('F2: 1000 runbook removals allow later-ms admin re-adds, never same-ms', async () => {
    const { prisma } = await world();
    const ws = await h.workspace();
    const user = await testUser('clock-loop');
    const key = user.keycloakId!;
    await h.member(ws, key);
    const runbook = readFileSync(
      join(__dirname, '../../../../docs/ops/customer-data-export-and-deletion.md'),
      'utf8',
    );
    const sql = runbook.match(/^UPDATE "memberships" SET "status" = 'REVOKED'[^;]+;/m)![0];
    // RETURNING observes the actual DB clock after the write. A rounded-up
    // stamp can exceed this moment; a truncated stamp cannot. Keep the
    // documented write unchanged, including its actual clock_timestamp().
    const parts = sql
      .replace(
        /;$/,
        ` RETURNING
      to_char("revokedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS "removedAt",
      to_char(date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC'),
        'YYYY-MM-DD"T"HH24:MI:SS.MS') AS "observedAt"`,
      )
      .split(/:w\b|:revoke_member_keys\b/);
    expect(parts).toHaveLength(3);
    const counts = { laterAllowed: 0, laterRefused: 0, sameRefused: 0, futureStamps: 0 };
    for (let i = 0; i < 1000; i += 1) {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_workspace', ${ws}, true)`;
        const [stamp] = await tx.$queryRaw<{ removedAt: string; observedAt: string }[]>(
          Prisma.sql(parts, ws, [key]),
        );
        if (stamp.removedAt > stamp.observedAt) counts.futureStamps += 1;
        if (!(await reviveAt(tx, { workspaceId: ws, userKey: key, decidedAt: stamp.removedAt }))) {
          counts.sameRefused += 1;
        }
        let decidedAt = await readDbNow(tx);
        // Wait for a LATER millisecond of the actual clock, not the possibly
        // rounded stored stamp: waiting on that stamp would hide the defect.
        while (decidedAt.slice(0, 23) <= stamp.observedAt) decidedAt = await readDbNow(tx);
        if (await reviveAt(tx, { workspaceId: ws, userKey: key, decidedAt })) {
          counts.laterAllowed += 1;
        } else {
          counts.laterRefused += 1;
          // Reset this fixture only, so a failure cannot affect later trials.
          await tx.$executeRaw`UPDATE "memberships" SET "status" = 'ACTIVE', "revokedAt" = NULL
            WHERE "workspaceId" = ${ws} AND "userKey" = ${key}`;
        }
      });
    }
    console.info(`F2 ${zone}: ${JSON.stringify(counts)}`);
    expect(counts).toEqual({
      laterAllowed: 1000,
      laterRefused: 0,
      sameRefused: 1000,
      futureStamps: 0,
    });
  }, 60_000);

  it('F2: readDbNow and removal truncate the database clock at the boundary', async () => {
    const { prisma } = await world();
    const ws = await h.workspace();
    const user = await testUser('clock-boundary');
    const key = user.keycloakId!;
    await h.member(ws, key);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace', ${ws}, true)`;
      // Pin the DB clock only; execute the real writer, reader and strict
      // revival predicate on PostgreSQL. .000999 must never become .001.
      const pin = (query: Prisma.Sql) =>
        Prisma.sql(
          query.strings.map((part) =>
            part.replaceAll('clock_timestamp()', "TIMESTAMPTZ '2026-01-01T00:00:00.000999Z'"),
          ),
          ...query.values,
        );
      const clock = {
        $queryRaw: ((query: Prisma.Sql) => tx.$queryRaw(pin(query))) as typeof tx.$queryRaw,
        $executeRaw: ((query: Prisma.Sql) => tx.$executeRaw(pin(query))) as typeof tx.$executeRaw,
      };
      await writeRevoked(clock, ws, key);
      const decidedAt = await readDbNow(clock);
      expect(decidedAt).toBe('2026-01-01T00:00:00.000');
      expect(await reviveAt(tx, { workspaceId: ws, userKey: key, decidedAt })).toBe(false);
      expect(
        await reviveAt(tx, {
          workspaceId: ws,
          userKey: key,
          decidedAt: '2026-01-01T00:00:00.000999',
        }),
      ).toBe(false);
      expect(
        await reviveAt(tx, {
          workspaceId: ws,
          userKey: key,
          decidedAt: '2026-01-01T00:00:00.001',
        }),
      ).toBe(true);
    });
  });

  it.each([MembershipStatus.REVOKED, MembershipStatus.SUSPENDED])(
    'P1: prune records only its own writes after a concurrent %s change',
    async (status) => {
      const { prisma } = await world();
      const ws = await h.workspace();
      const user = await testUser('prune-race');
      const key = user.keycloakId!;
      await h.member(ws, key, WorkspaceRole.ADMIN, MembershipStatus.ACTIVE, { isDefault: true });
      let record: BootstrapPruneRevertRecord | undefined;
      let clock: jest.SpyInstance | undefined;
      try {
        const result = await whileHolding(
          prisma,
          (tx) => lockPersonKeys(tx, key, 'EXCLUSIVE'),
          async (held) => {
            const pruning = background(
              pruneForeignBootstrapMemberships(prisma, {
                bootstrapWorkspaceId: ws,
                bootstrapDomains: 'operator.example.com',
                apply: true,
                writeRevertRecord: (r) => {
                  record = r;
                },
              }),
            );
            await waitUntilBlockedBy(h.admin, held.pid);
            await held.release(async (tx) => {
              if (status === MembershipStatus.REVOKED) {
                await writeRevoked(tx, ws, key);
                const [row] = await tx.$queryRaw`
                  SELECT to_char("revokedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS stamp
                  FROM "memberships" WHERE "workspaceId" = ${ws} AND "userKey" = ${key}`;
                // Force the prune's decision into this removal's millisecond.
                // Locks and conditional writes still run on real PostgreSQL.
                clock = jest.spyOn(revocation, 'readDbNow').mockResolvedValue(row.stamp);
              } else {
                await tx.membership.update({
                  where: { userKey_workspaceId: { userKey: key, workspaceId: ws } },
                  data: { status, isDefault: false },
                });
              }
            });
            return pruning;
          },
        );
        expect(record).toBeDefined();
        const undo = await revertBootstrapPrune(prisma, record!);
        expect((await h.row(ws, key))?.status).toBe(status);
        if (status === MembershipStatus.REVOKED) {
          expect(record!.rows).toEqual([]);
          expect(result.revoke).toEqual([]);
          expect(result.kept).toEqual([{ userKey: key, reason: expect.stringMatching(/skipped/) }]);
          expect(undo).toEqual({ restored: [], skipped: [] });
        } else {
          expect(record!.rows).toEqual([
            { userKey: key, priorStatus: status, priorIsDefault: false },
          ]);
          expect(result.revoke).toEqual([
            expect.objectContaining({ userKey: key, priorStatus: status, priorIsDefault: false }),
          ]);
          expect(undo).toEqual({ restored: [key], skipped: [] });
          expect((await h.row(ws, key))?.isDefault).toBe(false);
        }
      } finally {
        clock?.mockRestore();
      }
    },
  );

  it('P1: a failed record write rolls back every prune update', async () => {
    const { prisma } = await world();
    const ws = await h.workspace();
    const active = await testUser('prune-rollback-active');
    const suspended = await testUser('prune-rollback-suspended');
    const keys = [active.keycloakId!, suspended.keycloakId!];
    await h.member(ws, keys[0], WorkspaceRole.ADMIN, MembershipStatus.ACTIVE, { isDefault: true });
    await h.member(ws, keys[1], WorkspaceRole.VIEWER, MembershipStatus.SUSPENDED);
    const before = await Promise.all(keys.map((key) => h.row(ws, key)));
    let recorded: BootstrapPruneRevertRecord | undefined;
    await expect(
      pruneForeignBootstrapMemberships(prisma, {
        bootstrapWorkspaceId: ws,
        bootstrapDomains: 'operator.example.com',
        apply: true,
        writeRevertRecord: (record) => {
          recorded = record;
          throw new Error('fixture record write failed');
        },
      }),
    ).rejects.toThrow('fixture record write failed');
    expect(recorded?.rows).toHaveLength(2);
    expect(await Promise.all(keys.map((key) => h.row(ws, key)))).toEqual(before);
  });

  it('R2: prune, members API removal, undo keeps the later removal', async () => {
    const { prisma, removal } = await world();
    const ws = await h.workspace();
    const owner = await testUser('owner');
    const removed = await testUser('removed');
    const untouched = await testUser('untouched');
    await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
    await h.member(ws, removed.keycloakId!);
    await h.member(ws, untouched.keycloakId!, WorkspaceRole.MEMBER, MembershipStatus.SUSPENDED);
    process.env.EMAIL_OPS_ACCESS_LIST = `${owner.email}:OWNER`;
    __resetAccessListCacheForTests();
    let record: BootstrapPruneRevertRecord;
    await pruneForeignBootstrapMemberships(prisma, {
      bootstrapWorkspaceId: ws,
      bootstrapDomains: 'operator.example.com',
      apply: true,
      writeRevertRecord: (r) => {
        record = JSON.parse(JSON.stringify(r));
      },
    });
    const service = new WorkspacesService(
      prisma,
      new MembershipService(prisma, new ConfigService({ EMAIL_OPS_TENANCY_ENABLED: 'true' })),
      removal,
    );
    await service.removeMember(ws, owner, removed.keycloakId!);
    const afterRemoval = await h.row(ws, removed.keycloakId!);
    const result = await revertBootstrapPrune(prisma, record!);
    expect(result.skipped).toContain(removed.keycloakId!);
    expect(result.restored).toEqual([untouched.keycloakId!]);
    expect(await h.row(ws, removed.keycloakId!)).toEqual(afterRemoval);
    expect((await h.row(ws, untouched.keycloakId!))?.status).toBe('SUSPENDED');
  });
  it.each(['members API', 'runbook'])(
    'R2: %s removal in the prune millisecond advances the undo fence',
    async (source) => {
      const { prisma } = await world();
      const ws = await h.workspace();
      const user = await testUser('same-millisecond');
      const issuedAt = '2026-01-01T00:00:00.000';
      await h.member(ws, user.keycloakId!, WorkspaceRole.MEMBER, MembershipStatus.REVOKED);
      await h.admin.membership.update({
        where: { userKey_workspaceId: { userKey: user.keycloakId!, workspaceId: ws } },
        data: { revokedAt: new Date(`${issuedAt}Z`) },
      });
      // Pin only DB_NOW's clock expression; run writeRevoked's actual SQL and
      // predicate on PostgreSQL to prove timestamp(3) cannot erase the removal.
      if (source === 'runbook') {
        const runbook = readFileSync(
          join(__dirname, '../../../../docs/ops/customer-data-export-and-deletion.md'),
          'utf8',
        );
        const sql = runbook
          .match(/^UPDATE "memberships" SET "status" = 'REVOKED'[^;]+;/m)![0]
          .replaceAll('clock_timestamp()', "TIMESTAMPTZ '2026-01-01T00:00:00.000Z'");
        const parts = sql.split(/:w\b|:revoke_member_keys\b/);
        expect(parts).toHaveLength(3);
        await prisma.$executeRaw(Prisma.sql(parts, ws, [user.keycloakId!]));
      } else {
        await prisma.$transaction(async (tx) => {
          await writeRevoked(
            {
              $queryRaw: tx.$queryRaw.bind(tx),
              $executeRaw: ((query: Prisma.Sql) =>
                tx.$executeRaw(
                  Prisma.sql(
                    query.strings.map((part) =>
                      part.replaceAll(
                        'clock_timestamp()',
                        "TIMESTAMPTZ '2026-01-01T00:00:00.000Z'",
                      ),
                    ),
                    ...query.values,
                  ),
                )) as typeof tx.$executeRaw,
            },
            ws,
            user.keycloakId!,
          );
        });
      }
      expect((await h.row(ws, user.keycloakId!))?.revokedAt).toBe(
        new Date(`${issuedAt}Z`).getTime() + 1,
      );
      expect(
        await revertBootstrapPrune(prisma, {
          kind: 'bootstrap-membership-prune',
          workspaceId: ws,
          issuedAt,
          rows: [{ userKey: user.keycloakId!, priorStatus: 'ACTIVE', priorIsDefault: false }],
        }),
      ).toEqual({ restored: [], skipped: [user.keycloakId!] });
    },
  );

  it('R2: another key with a later removal blocks undo; old records are refused', async () => {
    const { prisma } = await world();
    const ws = await h.workspace();
    const user = await testUser('alias');
    await h.member(ws, user.keycloakId!);
    let record: BootstrapPruneRevertRecord;
    await pruneForeignBootstrapMemberships(prisma, {
      bootstrapWorkspaceId: ws,
      bootstrapDomains: 'operator.example.com',
      apply: true,
      writeRevertRecord: (r) => {
        record = r;
      },
    });
    await writeRevoked(prisma, ws, user.id);
    expect(await revertBootstrapPrune(prisma, record!)).toEqual({
      restored: [],
      skipped: [user.keycloakId!],
    });
    const legacy = { ...record! } as Record<string, unknown>;
    delete legacy.issuedAt;
    await expect(revertBootstrapPrune(prisma, legacy)).rejects.toThrow(/issue time/);
  });
  it.each([
    ['prune', 'invitation'],
    ['prune', 'admin'],
    ['prune', 'undo'],
    ['runbook', 'invitation'],
    ['runbook', 'admin'],
    ['identity link', 'invitation'],
    ['identity link', 'admin'],
  ])('R3: %s revocation does not restore stale grants through %s', async (source, wayBack) => {
    const { prisma, removal } = await world();
    const ws = await h.workspace();
    const owner = await testUser('grant-owner');
    const user = await testUser('grant-member');
    const key = user.keycloakId!;
    await h.member(ws, owner.keycloakId!, WorkspaceRole.OWNER);
    await h.member(ws, key);
    const mailbox = await h.admin.mailboxAccount.create({
      data: {
        workspaceId: ws,
        emailAddress: `desk-${randomUUID()}@example.com`,
        provider: 'stalwart',
        ownerKind: 'SHARED',
        kind: 'shared',
      },
    });
    const agent = await h.admin.agent.create({
      data: {
        workspaceId: ws,
        key: `agent-${randomUUID()}`,
        displayName: 'Example Agent',
      },
    });
    // Another member's grants prove that cleanup is limited to the revived row.
    for (const memberKey of [key, owner.keycloakId!]) {
      await h.admin.mailboxGrant.create({
        data: {
          workspaceId: ws,
          memberKey,
          mailboxAccountId: mailbox.id,
        },
      });
      await h.admin.agentGrant.create({ data: { workspaceId: ws, memberKey, agentId: agent.id } });
    }
    let record: BootstrapPruneRevertRecord;
    const returning = user;
    if (source === 'prune') {
      process.env.EMAIL_OPS_ACCESS_LIST = `${owner.email}:OWNER`;
      __resetAccessListCacheForTests();
      await pruneForeignBootstrapMemberships(prisma, {
        bootstrapWorkspaceId: ws,
        bootstrapDomains: 'operator.example.com',
        apply: true,
        writeRevertRecord: (r) => {
          record = r;
        },
      });
    } else if (source === 'runbook') {
      // Execute the documented removal statement itself with bound fixture values.
      const runbook = readFileSync(
        join(__dirname, '../../../../docs/ops/customer-data-export-and-deletion.md'),
        'utf8',
      );
      const sql = runbook.match(/^UPDATE "memberships" SET "status" = 'REVOKED'[^;]+;/m)![0];
      const parts = sql.split(/:w\b|:revoke_member_keys\b/);
      expect(parts).toHaveLength(3);
      await prisma.$executeRaw(Prisma.sql(parts, ws, [key]));
    } else {
      // Exercise link-time propagation on legacy aliases directly. A link
      // with two rows in the same workspace now aborts on the key collision.
      await prisma.$transaction(async (tx) => {
        const keys = await lockPersonKeys(tx, user.id, 'EXCLUSIVE');
        await writeRevoked(tx, ws, user.id);
        await carryRemovals(tx, keys);
      });
    }
    expect((await h.row(ws, key))?.status).toBe('REVOKED');
    expect(await h.admin.mailboxGrant.count({ where: { workspaceId: ws, memberKey: key } })).toBe(
      1,
    );
    const service = new WorkspacesService(
      prisma,
      new MembershipService(prisma, new ConfigService({ EMAIL_OPS_TENANCY_ENABLED: 'true' })),
      removal,
    );
    if (wayBack === 'invitation') {
      const revoked = await h.row(ws, key);
      const stale = await service.invite(ws, owner, { email: user.email });
      await h.admin.invitation.update({
        where: { id: stale.id },
        data: {
          createdAt: new Date(revoked!.revokedAt!),
        },
      });
      await expect(service.acceptInvite(returning, stale.token!)).rejects.toThrow(
        /before you were removed/,
      );
      expect(await h.row(ws, key)).toEqual(revoked);
      expect(await h.admin.mailboxGrant.count({ where: { workspaceId: ws, memberKey: key } })).toBe(
        1,
      );
      expect(await h.admin.agentGrant.count({ where: { workspaceId: ws, memberKey: key } })).toBe(
        1,
      );
      // An unknown revocation is closed too, regardless of invitation age.
      await h.admin.membership.update({
        where: { userKey_workspaceId: { userKey: key, workspaceId: ws } },
        data: { revokedAt: null },
      });
      const unknown = await service.invite(ws, owner, { email: user.email });
      await expect(service.acceptInvite(returning, unknown.token!)).rejects.toThrow(
        /before you were removed/,
      );
      expect(await h.row(ws, key)).toMatchObject({ status: 'REVOKED', revokedAt: null });
      expect(await h.admin.mailboxGrant.count({ where: { workspaceId: ws, memberKey: key } })).toBe(
        1,
      );
      expect(await h.admin.agentGrant.count({ where: { workspaceId: ws, memberKey: key } })).toBe(
        1,
      );
      // Return this fixture to its original source's stamp for the successful path.
      await h.admin.membership.update({
        where: { userKey_workspaceId: { userKey: key, workspaceId: ws } },
        data: { revokedAt: new Date(revoked!.revokedAt!) },
      });
      const invitation = await service.invite(ws, owner, {
        email: user.email,
        role: WorkspaceRole.VIEWER,
      });
      await service.acceptInvite(returning, invitation.token!);
      expect((await h.row(ws, key))?.role).toBe('VIEWER');
    } else if (wayBack === 'admin') {
      await service.updateMember(ws, owner, key, { status: MembershipStatus.ACTIVE });
    } else {
      expect((await revertBootstrapPrune(prisma, record!)).restored).toContain(key);
    }
    expect((await h.row(ws, key))?.status).toBe('ACTIVE');
    expect(await h.admin.mailboxGrant.count({ where: { workspaceId: ws, memberKey: key } })).toBe(
      0,
    );
    expect(await h.admin.agentGrant.count({ where: { workspaceId: ws, memberKey: key } })).toBe(0);
    expect(
      await h.admin.mailboxGrant.count({
        where: { workspaceId: ws, memberKey: owner.keycloakId! },
      }),
    ).toBe(1);
    expect(
      await h.admin.agentGrant.count({ where: { workspaceId: ws, memberKey: owner.keycloakId! } }),
    ).toBe(1);
  });
});
