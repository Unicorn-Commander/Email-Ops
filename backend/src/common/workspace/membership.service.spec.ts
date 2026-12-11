import { tenancyEnabled } from './feature-flags';
import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { MembershipService } from './membership.service';
import { PrismaService } from '../../prisma/prisma.service';
import { __resetAccessListCacheForTests } from '../../auth/access-list';
import { attachMembershipSql } from '../../../test/fake-membership-sql';

const BOOTSTRAP = '0190a000-7e57-7000-8000-00000000e001';

/**
 * MembershipService is the workspace-access gate (SUITE-IDENTITY §D5). The
 * load-bearing guarantees pinned here:
 *   - Flag OFF (default) => total no-op: resolves to default, never throws,
 *     never touches membership. (Rollout-safety: nothing breaks today.)
 *   - Flag ON => membership gates: 403 without a membership; allow-listed
 *     users are seeded JIT into the bootstrap workspace; the requested
 *     workspace must be one the user belongs to.
 */
describe('MembershipService', () => {
  const aaron = {
    id: 'local-aaron',
    email: 'aaron@magicunicorn.tech',
    keycloakId: 'kc-aaron-sub',
  } as User;

  const stranger = {
    id: 'local-stranger',
    email: 'nobody@example.com',
    keycloakId: 'kc-stranger-sub',
  } as User;

  function make(env: Record<string, string | undefined>, prismaMock: any) {
    const config = {
      get: (k: string, def?: unknown) => (k in env ? env[k] : def),
    } as unknown as ConfigService;
    return new MembershipService(prismaMock as PrismaService, config);
  }

  beforeEach(() => {
    __resetAccessListCacheForTests();
    delete process.env.EMAIL_OPS_ACCESS_LIST; // legacy fallback (Aaron+Shafen OWNER)
  });

  // ⚠️ Tenancy now DEFAULTS ON (absent env == safe). These cases must therefore
  // set EMAIL_OPS_TENANCY_ENABLED='false' EXPLICITLY — an omitted variable no
  // longer means "off", precisely so a customer install that forgets it does not
  // silently make every user an OWNER of any workspace they name.
  describe('flag explicitly OFF (dev escape hatch)', () => {
    const prisma = { membership: {}, workspace: {} };
    const OFF = { DEFAULT_WORKSPACE_ID: BOOTSTRAP, EMAIL_OPS_TENANCY_ENABLED: 'false' };

    // EO-TOK-4: this used to return ANY requested workspace with no check.
    it('resolveAndAuthorize refuses a requested workspace the user is not a member of (403)', async () => {
      const none = { membership: { findUnique: jest.fn().mockResolvedValue(null) }, workspace: {} };
      await expect(make(OFF, none).resolveAndAuthorize(aaron, 'W-requested')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      const suspended = {
        membership: {
          findUnique: jest.fn().mockResolvedValue({ status: MembershipStatus.SUSPENDED }),
        },
        workspace: {},
      };
      await expect(
        make(OFF, suspended).resolveAndAuthorize(aaron, 'W-requested'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('resolveAndAuthorize allows a requested workspace with an ACTIVE membership', async () => {
      const member = {
        membership: { findUnique: jest.fn().mockResolvedValue({ status: MembershipStatus.ACTIVE }) },
        workspace: {},
      };
      await expect(make(OFF, member).resolveAndAuthorize(aaron, 'W-requested')).resolves.toBe(
        'W-requested',
      );
    });

    // EO171-R2-3: tenancy off used to make every caller OWNER here.
    it('resolveWithRole returns the membership role, never a blanket OWNER', async () => {
      const asMember = {
        membership: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ status: MembershipStatus.ACTIVE, role: WorkspaceRole.MEMBER }),
        },
        workspace: {},
      };
      await expect(make(OFF, asMember).resolveWithRole(aaron, 'W-requested')).resolves.toEqual({
        workspaceId: 'W-requested',
        role: WorkspaceRole.MEMBER,
      });
      const none = { membership: { findUnique: jest.fn().mockResolvedValue(null) }, workspace: {} };
      await expect(make(OFF, none).resolveWithRole(stranger, BOOTSTRAP)).resolves.toEqual({
        workspaceId: BOOTSTRAP,
        role: WorkspaceRole.VIEWER,
      });
    });

    it('the bootstrap workspace stays reachable by name (single-tenant dev)', async () => {
      await expect(make(OFF, prisma).resolveAndAuthorize(stranger, BOOTSTRAP)).resolves.toBe(
        BOOTSTRAP,
      );
    });

    it('warns loudly at startup when off, and stays quiet when on', () => {
      const off = make(OFF, prisma);
      const warn = jest.spyOn((off as any).logger, 'warn').mockImplementation(() => undefined);
      off.onModuleInit();
      expect(String(warn.mock.calls[0]?.[0])).toContain('EMAIL_OPS_TENANCY_ENABLED is OFF');
      const on = make({ EMAIL_OPS_TENANCY_ENABLED: 'true' }, prisma);
      const quiet = jest.spyOn((on as any).logger, 'warn').mockImplementation(() => undefined);
      on.onModuleInit();
      expect(quiet).not.toHaveBeenCalled();
    });

    it('falls back to the default workspace when none requested', async () => {
      const svc = make(OFF, prisma);
      await expect(svc.resolveAndAuthorize(aaron, null)).resolves.toBe(BOOTSTRAP);
    });

    it('never throws for a non-allow-listed user when the flag is off', async () => {
      const svc = make(OFF, prisma);
      await expect(svc.resolveAndAuthorize(stranger, null)).resolves.toBe(BOOTSTRAP);
    });

    it('DEFAULT (env unset) is now ON — an omitted flag must NOT disable the membership gate', () => {
      expect(tenancyEnabled(() => undefined)).toBe(true);
      expect(tenancyEnabled(() => 'false')).toBe(false);
    });

    // EO-ROLE-FLOOR-1: approving an agent-inbox draft is a SEND decision. The
    // MEMBER floor no longer short-circuits when the flag is off: an explicit
    // ACTIVE VIEWER membership is refused either way (the old code early-
    // returned before the membership read). Production cannot even reach the
    // flag-off state (main.ts refuses prod boot without tenancy); the only
    // flag-off path that stays allowed is the bootstrap workspace with NO
    // membership row at all (single-tenant dev/dogfood).
    describe('assertCanReviewInbox with the flag OFF (EO-ROLE-FLOOR-1)', () => {
      const OFF2 = { DEFAULT_WORKSPACE_ID: BOOTSTRAP, EMAIL_OPS_TENANCY_ENABLED: 'false' };
      const membershipRow = (role: WorkspaceRole, workspaceStatus = 'active') => ({
        membership: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ status: MembershipStatus.ACTIVE, role, workspace: { status: workspaceStatus } }),
        },
        workspace: {},
      });

      it('an ACTIVE VIEWER membership is refused with the MEMBER message', async () => {
        await expect(
          make(OFF2, membershipRow(WorkspaceRole.VIEWER)).assertCanReviewInbox(aaron, BOOTSTRAP),
        ).rejects.toThrow('MEMBER');
      });

      it('a SUSPENDED membership is refused too', async () => {
        const prisma = {
          membership: {
            findUnique: jest.fn().mockResolvedValue({
              status: MembershipStatus.SUSPENDED,
              role: WorkspaceRole.OWNER,
              workspace: { status: 'active' },
            }),
          },
          workspace: {},
        };
        await expect(make(OFF2, prisma).assertCanReviewInbox(aaron, BOOTSTRAP)).rejects.toBeInstanceOf(
          ForbiddenException,
        );
      });

      it.each([WorkspaceRole.MEMBER, WorkspaceRole.MANAGER, WorkspaceRole.ADMIN, WorkspaceRole.OWNER])(
        '%s still passes on an active workspace',
        async (role) => {
          await expect(
            make(OFF2, membershipRow(role)).assertCanReviewInbox(aaron, BOOTSTRAP),
          ).resolves.toBe(BOOTSTRAP);
        },
      );

      // EO-ROLE-FLOOR-1 send-back B5: the WORKSPACE lifecycle lock does not
      // depend on the tenancy flag (EO-STATE r2-5). With the flag OFF, even a
      // full MEMBER membership on a SUSPENDED workspace is refused - the
      // membership row exists, so the bootstrap early-return cannot apply.
      it.each(['suspended', 'archived'])(
        'a MEMBER on a %s WORKSPACE is refused with the flag off',
        async (workspaceStatus) => {
          await expect(
            make(
              OFF2,
              membershipRow(WorkspaceRole.MEMBER, workspaceStatus),
            ).assertCanReviewInbox(aaron, BOOTSTRAP),
          ).rejects.toThrow('An active MEMBER or higher workspace role is required to approve or reject drafts.');
        },
      );

      it('no membership row at all keeps the single-tenant bootstrap path allowed', async () => {
        const none = { membership: { findUnique: jest.fn().mockResolvedValue(null) }, workspace: {} };
        await expect(make(OFF2, none).assertCanReviewInbox(stranger, BOOTSTRAP)).resolves.toBe(BOOTSTRAP);
      });
    });
  });

  describe('flag ON', () => {
    const ON = {
      EMAIL_OPS_TENANCY_ENABLED: 'true',
      DEFAULT_WORKSPACE_ID: BOOTSTRAP,
      EMAIL_OPS_BOOTSTRAP_DOMAINS: 'magicunicorn.tech',
    };

    it('403s a user with no active membership (non-allow-listed, no seed)', async () => {
      const prisma = {
        membership: {
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await expect(svc.resolveAndAuthorize(stranger, null)).rejects.toThrow(ForbiddenException);
      expect(prisma.membership.findMany).toHaveBeenCalled();
    });

    it('seeds an allow-listed user JIT, then resolves their default workspace', async () => {
      const created = {
        userKey: 'kc-aaron-sub',
        workspaceId: BOOTSTRAP,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      };
      // The seed is one raw statement under the person's User-row lock (round
      // 2: it reads every key the person is known by), so the fake keeps rows.
      const rows: any[] = [];
      const prisma = attachMembershipSql(
        {
          membership: {
            findFirst: jest.fn().mockResolvedValue(null), // no existing membership -> seed
            findMany: jest.fn().mockResolvedValue([created]),
          },
          workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
        },
        () => ({ membership: rows, user: [aaron] }),
      );
      const svc = make(ON, prisma);
      await expect(svc.resolveAndAuthorize(aaron, null)).resolves.toBe(BOOTSTRAP);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        workspaceId: BOOTSTRAP,
        role: WorkspaceRole.OWNER, // access-list OWNER -> OWNER
        userKey: 'kc-aaron-sub', // keyed by keycloakId/sub
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      });
    });

    it('does not seed around a REVOKED row under the OTHER key of a linked account', async () => {
      // Removed as the local account (row keyed by User.id), linked since.
      const rows: any[] = [
        {
          userKey: aaron.id,
          workspaceId: BOOTSTRAP,
          role: WorkspaceRole.OWNER,
          status: MembershipStatus.REVOKED,
          revokedAt: new Date(),
        },
      ];
      const inKeys = (where: any) => (row: any) =>
        (where.userKey?.in ?? [where.userKey]).includes(row.userKey);
      const prisma = attachMembershipSql(
        {
          membership: {
            findFirst: jest.fn(async ({ where }: any) => rows.find(inKeys(where)) ?? null),
            findMany: jest.fn(async ({ where }: any) =>
              rows.filter((r) => inKeys(where)(r) && r.status === MembershipStatus.ACTIVE),
            ),
          },
          workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
        },
        () => ({ membership: rows, user: [aaron] }),
      );
      await expect(make(ON, prisma).resolveAndAuthorize(aaron, null)).rejects.toThrow(
        ForbiddenException,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe(MembershipStatus.REVOKED);
    });

    it('403s when the requested workspace is not one the user belongs to', async () => {
      const member = {
        userKey: 'kc-aaron-sub',
        workspaceId: BOOTSTRAP,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      };
      const prisma = {
        membership: {
          findFirst: jest.fn().mockResolvedValue(member),
          findMany: jest.fn().mockResolvedValue([member]),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await expect(svc.resolveAndAuthorize(aaron, 'SOME-OTHER-WS')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('allows the requested workspace when the user is a member of it', async () => {
      const member = {
        userKey: 'kc-aaron-sub',
        workspaceId: BOOTSTRAP,
        status: MembershipStatus.ACTIVE,
        isDefault: true,
      };
      const prisma = {
        membership: {
          findFirst: jest.fn().mockResolvedValue(member),
          findMany: jest.fn().mockResolvedValue([member]),
        },
        workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
      };
      const svc = make(ON, prisma);
      await expect(svc.resolveAndAuthorize(aaron, BOOTSTRAP)).resolves.toBe(BOOTSTRAP);
    });
  });

  // AUD-EO-1: two customers of two different orgs, entitlements OFF (the prod
  // template default), both on the allow-list. Neither may be seeded into the
  // bootstrap workspace, and they must never share a membership.
  describe('AUD-EO-1: allow-listed customers of different orgs', () => {
    const custA = { id: 'la', email: 'owner@org-a.example.com', keycloakId: 'kc-a' } as User;
    const custB = { id: 'lb', email: 'owner@org-b.example.com', keycloakId: 'kc-b' } as User;

    function fakePrisma() {
      const rows: any[] = [];
      // The seed reads every key of the person and creates the row with one
      // raw statement (round 2); the fake applies it to `rows`.
      const keysOf = (where: any): string[] => where.userKey?.in ?? [where.userKey];
      return attachMembershipSql(
        {
          rows,
          membership: {
            findFirst: jest.fn(
              async ({ where }: any) => rows.find((r) => keysOf(where).includes(r.userKey)) ?? null,
            ),
            findMany: jest.fn(async ({ where }: any) =>
              rows.filter(
                (r) => keysOf(where).includes(r.userKey) && r.status === MembershipStatus.ACTIVE,
              ),
            ),
          },
          workspace: { findUnique: jest.fn().mockResolvedValue({ id: BOOTSTRAP }) },
        },
        () => ({ membership: rows }),
      );
    }

    beforeEach(() => {
      process.env.EMAIL_OPS_ACCESS_LIST =
        'owner@org-a.example.com:OWNER,owner@org-b.example.com:OWNER,admin@ops.example.com:OWNER';
      __resetAccessListCacheForTests();
    });

    it.each([
      ['unset', undefined],
      ['empty', ''],
      ['operator-only', 'ops.example.com'],
    ])(
      'never seeds either customer into the bootstrap workspace (bootstrap domains %s)',
      async (_label, domains) => {
        const prisma = fakePrisma();
        const env: Record<string, string | undefined> = {
          EMAIL_OPS_TENANCY_ENABLED: 'true',
          DEFAULT_WORKSPACE_ID: BOOTSTRAP,
          EMAIL_OPS_ENTITLEMENTS_ENABLED: 'false',
        };
        if (domains !== undefined) env.EMAIL_OPS_BOOTSTRAP_DOMAINS = domains;
        const svc = make(env, prisma);

        await expect(svc.resolveAndAuthorize(custA, null)).rejects.toThrow(ForbiddenException);
        await expect(svc.resolveAndAuthorize(custB, null)).rejects.toThrow(ForbiddenException);

        expect(prisma.$executeRaw).not.toHaveBeenCalled();
        const wsA = prisma.rows.filter((r) => r.userKey === 'kc-a').map((r) => r.workspaceId);
        const wsB = prisma.rows.filter((r) => r.userKey === 'kc-b').map((r) => r.workspaceId);
        expect(wsA.filter((w) => wsB.includes(w))).toEqual([]);
        expect(
          prisma.rows.some((r) => r.workspaceId === BOOTSTRAP && r.role === WorkspaceRole.OWNER),
        ).toBe(false);
      },
    );

    it('still seeds an operator-domain user when the operator declared that domain', async () => {
      const prisma = fakePrisma();
      const svc = make(
        {
          EMAIL_OPS_TENANCY_ENABLED: 'true',
          DEFAULT_WORKSPACE_ID: BOOTSTRAP,
          EMAIL_OPS_BOOTSTRAP_DOMAINS: 'ops.example.com',
        },
        prisma,
      );
      const op = { id: 'lo', email: 'admin@ops.example.com', keycloakId: 'kc-op' } as User;
      await expect(svc.resolveAndAuthorize(op, null)).resolves.toBe(BOOTSTRAP);
      await expect(svc.resolveAndAuthorize(custA, null)).rejects.toThrow(ForbiddenException);
      expect(prisma.rows.map((r) => r.userKey)).toEqual(['kc-op']);
    });
  });

  describe('membershipKey + role mapping', () => {
    it('keys by keycloakId (uchub sub) when present, else local id', () => {
      expect(MembershipService.membershipKey({ id: 'L', keycloakId: 'kc' } as User)).toBe('kc');
      expect(MembershipService.membershipKey({ id: 'L', keycloakId: null } as User)).toBe('L');
    });

    it('passes canonical suite WorkspaceRoles through unchanged (SUITE-IDENTITY §7)', () => {
      expect(MembershipService.suiteRoleForAccess(WorkspaceRole.OWNER)).toBe(WorkspaceRole.OWNER);
      expect(MembershipService.suiteRoleForAccess(WorkspaceRole.MEMBER)).toBe(WorkspaceRole.MEMBER);
      expect(MembershipService.suiteRoleForAccess(WorkspaceRole.VIEWER)).toBe(WorkspaceRole.VIEWER);
    });
  });
});
