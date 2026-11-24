import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { Request } from 'express';
import { MembershipService } from '../common/workspace/membership.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreatePatDto, PatsController } from './pats.controller';
import { PatService, PAT_DAY_MS } from './pat.service';
import { listMyWorkspaces } from '../common/workspace/list-my-workspaces';

/**
 * EO-TOK-2: a PAT binds ONE workspace at mint; every other workspace is a 403.
 * Before this, X-Workspace-Id was authorized against the token OWNER's
 * memberships, so one token reached every workspace its owner belonged to.
 */
const WS_A = '0190a000-7e57-7000-8000-0000000000a1';
const WS_B = '0190a000-7e57-7000-8000-0000000000b2';
const ada = { id: 'local-ada', email: 'ada@example.com', keycloakId: 'kc-ada' } as User;

const membershipRow = (workspaceId: string, isDefault = false) => ({
  userKey: 'kc-ada',
  workspaceId,
  role: WorkspaceRole.MEMBER,
  status: MembershipStatus.ACTIVE,
  isDefault,
  createdAt: new Date(),
});

describe('EO-TOK-2: PAT workspace binding', () => {
  describe('mint (PatsController)', () => {
    function controller(memberOf: string[]) {
      const createPat = jest.fn(async (_u: string, name: string, opts: any) => ({
        id: 'pat-1',
        name,
        token: 'eo_pat_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
        tokenPrefix: 'eo_pat_XXXXX',
        scopes: opts.scopes,
        mailboxIds: [],
        workspaceId: opts.workspaceId,
        expiresAt: opts.expiresAt,
        createdAt: new Date(),
      }));
      const membership = {
        isActiveMember: jest.fn(async (_u: User, ws: string) => memberOf.includes(ws)),
        listActiveMemberships: jest.fn(async () =>
          memberOf.map((ws, i) => membershipRow(ws, i === 1)),
        ),
      } as unknown as MembershipService;
      return {
        ctl: new PatsController({ createPat } as unknown as PatService, membership),
        createPat,
      };
    }
    const req = (headers: Record<string, string> = {}) =>
      ({ user: {}, headers }) as unknown as Request;
    const body = (extra: Partial<CreatePatDto> = {}) =>
      ({ name: 'agent', scopes: ['mail:read'], ...extra }) as CreatePatDto;

    it('records the requested workspace when the caller is a member', async () => {
      const { ctl, createPat } = controller([WS_A, WS_B]);
      const res = await ctl.create(req(), ada, body({ workspace_id: WS_A }));
      expect(createPat.mock.calls[0][2].workspaceId).toBe(WS_A);
      expect(res.workspace_id).toBe(WS_A);
    });

    it('takes X-Workspace-Id when the body names none', async () => {
      const a = controller([WS_A, WS_B]);
      await a.ctl.create(req({ 'x-workspace-id': WS_B }), ada, body());
      expect(a.createPat.mock.calls[0][2].workspaceId).toBe(WS_B);
    });

    // EO171-R3-6: no silent fallback to the default membership. A person in two
    // workspaces minting from B used to get a token bound to A.
    it('refuses a mint that names no workspace (400), minting nothing', async () => {
      const b = controller([WS_A, WS_B]);
      for (const r of [req(), req({ 'x-workspace-id': '  ' })]) {
        await expect(b.ctl.create(r, ada, body())).rejects.toBeInstanceOf(BadRequestException);
        await expect(b.ctl.create(r, ada, body({ workspace_id: ' ' }))).rejects.toBeInstanceOf(
          BadRequestException,
        );
      }
      expect(b.createPat).not.toHaveBeenCalled();
    });

    it('refuses a workspace the caller is not a member of (403), minting nothing', async () => {
      const { ctl, createPat } = controller([WS_A]);
      await expect(ctl.create(req(), ada, body({ workspace_id: WS_B }))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(createPat).not.toHaveBeenCalled();
    });
  });

  it('PatService refuses a mint with no workspace (400)', async () => {
    const create = jest.fn();
    const svc = new PatService({ personalAccessToken: { create } } as unknown as PrismaService);
    await expect(
      svc.createPat('u1', 'x', {
        scopes: ['mail:read'],
        expiresAt: new Date(Date.now() + PAT_DAY_MS),
        workspaceId: ' ',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(create).not.toHaveBeenCalled();
  });

  describe('use (MembershipService.resolveAndAuthorize)', () => {
    function svc(tenancy: 'true' | 'false') {
      const prisma = {
        membership: {
          findMany: jest.fn(async () => [membershipRow(WS_A, true), membershipRow(WS_B)]),
          findUnique: jest.fn(async () => membershipRow(WS_A)),
          findFirst: jest.fn(async () => null),
          upsert: jest.fn(),
        },
        workspace: { findUnique: jest.fn(async () => null), upsert: jest.fn() },
        user: { findFirst: jest.fn(async () => null) },
      };
      const env: Record<string, string> = { EMAIL_OPS_TENANCY_ENABLED: tenancy };
      const config = { get: (k: string, d?: unknown) => (k in env ? env[k] : d) } as ConfigService;
      return new MembershipService(prisma as unknown as PrismaService, config);
    }
    const patUser = (workspaceId: string) =>
      ({
        ...ada,
        __patAuth: { scopes: ['mail:read'], workspaceId, expiresAt: null, revokedAt: null },
      }) as unknown as User;

    it.each(['true', 'false'] as const)(
      'tenancy %s: another workspace the owner belongs to is a 403',
      async (tenancy) => {
        await expect(svc(tenancy).resolveAndAuthorize(patUser(WS_A), WS_B)).rejects.toBeInstanceOf(
          ForbiddenException,
        );
      },
    );

    it('no requested workspace resolves to the bound one, not the default', async () => {
      await expect(svc('true').resolveAndAuthorize(patUser(WS_B), null)).resolves.toBe(WS_B);
    });

    it('the bound workspace itself is allowed', async () => {
      await expect(svc('true').resolveAndAuthorize(patUser(WS_A), WS_A)).resolves.toBe(WS_A);
    });

    it('a session login (no PAT) keeps choosing among its memberships', async () => {
      await expect(svc('true').resolveAndAuthorize(ada, WS_B)).resolves.toBe(WS_B);
    });

    // EO171-R2-5 (P3-3): the 403 log names no email address.
    it.each(['true', 'false'] as const)('tenancy %s: the 403 log carries no email', async (t) => {
      const s = svc(t);
      const warn = jest.spyOn((s as any).logger, 'warn').mockImplementation(() => undefined);
      await s.resolveAndAuthorize(patUser(WS_A), WS_B).catch(() => undefined);
      expect(warn).toHaveBeenCalled();
      for (const call of warn.mock.calls) expect(String(call[0])).not.toContain('@');
    });

    it('tenancy off: a non-member 403 log carries no email', async () => {
      const s = svc('false');
      (s as any).prisma.membership.findUnique = jest.fn(async () => null);
      const warn = jest.spyOn((s as any).logger, 'warn').mockImplementation(() => undefined);
      await expect(s.resolveAndAuthorize(ada, WS_B)).rejects.toBeInstanceOf(ForbiddenException);
      for (const call of warn.mock.calls) expect(String(call[0])).not.toContain('@');
    });

    // EO171-R2-6 (P3-1): a bound PAT lists only its own workspace.
    it('list_my_workspaces under a PAT shows only the bound workspace', async () => {
      const s = svc('true');
      (s as any).prisma.workspace.findMany = jest.fn(async () => []);
      const viaPat = await listMyWorkspaces(s, patUser(WS_B));
      expect(viaPat.map((w) => w.workspace_id)).toEqual([WS_B]);
      const viaSession = await listMyWorkspaces(s, ada);
      expect(viaSession.map((w) => w.workspace_id)).toEqual([WS_A, WS_B]);
    });
  });
});
