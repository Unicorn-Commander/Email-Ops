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

    // ── who may issue, and when the invitation counts from ────────────────

    // ── (b) the explicit admin re-add ───────────────────────────────────────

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
});
