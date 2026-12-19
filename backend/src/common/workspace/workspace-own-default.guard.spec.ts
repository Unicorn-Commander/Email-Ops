import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { User, WorkspaceRole } from '@prisma/client';
import { WorkspaceMembershipGuard } from './workspace-membership.guard';
import { MembershipService } from './membership.service';
import { DEFAULT_WORKSPACE_FALLBACK } from './workspace.util';

/**
 * EO-VIEWER-WRITE-FIX-1 (F-0): when a request addresses NO workspace (no
 * :workspaceId param, no X-Workspace-Id header, no workspace claim) — POST
 * /assistant/chat is the live case, the cockpit's buffered fallback in
 * frontend/components/mail/AgentChat.tsx:205-215 — the guard resolves the
 * caller's own default ACTIVE membership (the same choice the cockpit makes)
 * instead of the bootstrap default. Explicit addressing (param > header >
 * claim) and the bootstrap fallback for callers with no membership are
 * unchanged. Direct guard + faked membership; the real HTTP behavior is
 * covered by connected-accounts/assistant.chat-own-default.integration.spec.ts.
 */
describe('WorkspaceMembershipGuard — own-default fallback (EO-VIEWER-WRITE-FIX-1 F-0)', () => {
  function setup(
    extra: Partial<{
      params: Record<string, string>;
      header: string | undefined;
      claim: string | undefined;
      own: string | null;
      patWorkspace: string | undefined;
      method: string;
    }> = {},
  ) {
    const membership = {
      resolveWithRole: jest.fn().mockResolvedValue({
        workspaceId: 'ws-resolved',
        role: WorkspaceRole.MEMBER,
        status: 'ACTIVE',
      }),
      assertWorkspaceWritable: jest.fn().mockResolvedValue(undefined),
      // Mirrors the real method's PAT short-circuit (EO-TOK-2): the bound
      // workspace resolves without loading a list (memberships stays null);
      // a non-PAT caller gets the own default plus the one list the guard
      // reuses instead of re-querying (EO-GUARD-P3-2).
      ownDefaultWorkspace: jest.fn(async (u: any) => {
        const bound = u?.__patAuth?.workspaceId;
        if (bound) return { workspaceId: bound, memberships: null };
        return {
          workspaceId: extra.own ?? null,
          memberships: extra.own ? [{ workspaceId: extra.own }] : [],
        };
      }),
    };
    const guard = new WorkspaceMembershipGuard(membership as never);
    const req: any = {
      user: {
        id: 'u-1',
        ...(extra.claim ? { __workspaceClaim: extra.claim } : {}),
        ...(extra.patWorkspace ? { __patAuth: { workspaceId: extra.patWorkspace } } : {}),
      } as User,
      method: extra.method ?? 'POST',
      headers: extra.header !== undefined ? { 'x-workspace-id': extra.header } : {},
      params: extra.params ?? {},
    };
    const context: any = { switchToHttp: () => ({ getRequest: () => req }) };
    return { guard, req, membership, context };
  }

  it('no param, no header, no claim: resolves the caller own default, not the bootstrap fallback', async () => {
    const { guard, membership, context } = setup({ own: 'ws-own' });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(membership.ownDefaultWorkspace).toHaveBeenCalledTimes(1);
    // EO-GUARD-P3-2: the F-0 list is handed to the resolve for reuse.
    expect(membership.resolveWithRole).toHaveBeenCalledWith(
      expect.anything(),
      'ws-own',
      [{ workspaceId: 'ws-own' }],
    );
  });

  it('no param, no header, no claim, no own membership: keeps the bootstrap fallback', async () => {
    const { guard, membership, context } = setup({ own: null });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(membership.resolveWithRole).toHaveBeenCalledWith(
      expect.anything(),
      DEFAULT_WORKSPACE_FALLBACK,
      [],
    );
  });

  it('an X-Workspace-Id header still wins over the own default', async () => {
    const { guard, membership, context } = setup({ header: 'ws-header', own: 'ws-own' });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(membership.ownDefaultWorkspace).not.toHaveBeenCalled();
    expect(membership.resolveWithRole).toHaveBeenCalledWith(expect.anything(), 'ws-header', null);
  });

  it('a workspace claim still wins over the own default', async () => {
    const { guard, membership, context } = setup({ claim: 'ws-claim', own: 'ws-own' });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(membership.ownDefaultWorkspace).not.toHaveBeenCalled();
    expect(membership.resolveWithRole).toHaveBeenCalledWith(expect.anything(), 'ws-claim', null);
  });

  it('a :workspaceId path param still wins over everything', async () => {
    const { guard, membership, context } = setup({
      params: { workspaceId: 'ws-param' },
      claim: 'ws-claim',
      own: 'ws-own',
    });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(membership.ownDefaultWorkspace).not.toHaveBeenCalled();
    expect(membership.resolveWithRole).toHaveBeenCalledWith(expect.anything(), 'ws-param', null);
  });

  it('a PAT keeps acting in its one bound workspace (EO-TOK-2)', async () => {
    const { guard, membership, context } = setup({
      patWorkspace: 'ws-pat',
      own: 'ws-own',
    });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(membership.ownDefaultWorkspace).toHaveBeenCalledTimes(1);
    expect(membership.resolveWithRole).toHaveBeenCalledWith(expect.anything(), 'ws-pat', null);
  });
});

describe('MembershipService.ownDefaultWorkspaceId (EO-VIEWER-WRITE-FIX-1 F-0)', () => {
  function setup(rows: any[]) {
    const prisma = { membership: { findMany: jest.fn().mockResolvedValue(rows) } };
    const svc = new MembershipService(prisma as never, new ConfigService(), new Logger('test'));
    return { svc, findMany: prisma.membership.findMany };
  }

  it('a PAT resolves to its bound workspace without querying memberships (EO-TOK-2)', async () => {
    const { svc, findMany } = setup([]);
    await expect(
      svc.ownDefaultWorkspaceId({
        id: 'u-1',
        keycloakId: 'kc-1',
        __patAuth: { workspaceId: 'ws-pat' },
      } as any),
    ).resolves.toBe('ws-pat');
    expect(findMany).not.toHaveBeenCalled();
  });

  it('prefers the isDefault membership, whatever its age', async () => {
    const { svc } = setup([
      { workspaceId: 'ws-old', isDefault: false, createdAt: new Date(1) },
      { workspaceId: 'ws-def', isDefault: true, createdAt: new Date(2) },
    ]);
    await expect(svc.ownDefaultWorkspaceId({ id: 'u-1', keycloakId: 'kc-1' } as any)).resolves.toBe(
      'ws-def',
    );
  });

  it('without isDefault takes the oldest active membership (the list order)', async () => {
    const { svc } = setup([
      { workspaceId: 'ws-first', isDefault: false, createdAt: new Date(1) },
      { workspaceId: 'ws-second', isDefault: false, createdAt: new Date(2) },
    ]);
    await expect(svc.ownDefaultWorkspaceId({ id: 'u-1', keycloakId: 'kc-1' } as any)).resolves.toBe(
      'ws-first',
    );
  });

  it('returns null when there is no active membership (the guard fails closed)', async () => {
    const { svc } = setup([]);
    await expect(
      svc.ownDefaultWorkspaceId({ id: 'u-1', keycloakId: 'kc-1' } as any),
    ).resolves.toBeNull();
  });
});

describe('MembershipService.ownDefaultWorkspace (EO-GUARD-P3-2 list reuse)', () => {
  function setup(rows: any[]) {
    const prisma = { membership: { findMany: jest.fn().mockResolvedValue(rows) } };
    const svc = new MembershipService(prisma as never, new ConfigService());
    return { svc, findMany: prisma.membership.findMany };
  }

  it('a PAT resolves to its bound workspace with no list loaded (EO-TOK-2)', async () => {
    const { svc, findMany } = setup([]);
    await expect(
      svc.ownDefaultWorkspace({
        id: 'u-1',
        keycloakId: 'kc-1',
        __patAuth: { workspaceId: 'ws-pat' },
      } as any),
    ).resolves.toEqual({ workspaceId: 'ws-pat', memberships: null });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('returns the own default plus the exact list it loaded', async () => {
    const rows = [
      { workspaceId: 'ws-old', isDefault: false, createdAt: new Date(1) },
      { workspaceId: 'ws-def', isDefault: true, createdAt: new Date(2) },
    ];
    const { svc } = setup(rows);
    await expect(svc.ownDefaultWorkspace({ id: 'u-1', keycloakId: 'kc-1' } as any)).resolves.toEqual(
      { workspaceId: 'ws-def', memberships: rows },
    );
  });

  it('returns the empty list when there is no active membership', async () => {
    const { svc, findMany } = setup([]);
    await expect(svc.ownDefaultWorkspace({ id: 'u-1', keycloakId: 'kc-1' } as any)).resolves.toEqual(
      { workspaceId: null, memberships: [] },
    );
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});

describe('WorkspaceMembershipGuard — one membership list per header-less request (EO-GUARD-P3-2)', () => {
  const saved = process.env.EMAIL_OPS_TENANCY_ENABLED;

  beforeAll(() => {
    process.env.EMAIL_OPS_TENANCY_ENABLED = 'false';
  });

  afterAll(() => {
    if (saved === undefined) delete process.env.EMAIL_OPS_TENANCY_ENABLED;
    else process.env.EMAIL_OPS_TENANCY_ENABLED = saved;
  });

  it('reuses the F-0 list: the list loads once and the role comes off it (no findUnique)', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { workspaceId: 'ws-own', isDefault: true, role: WorkspaceRole.MEMBER },
    ]);
    const findUnique = jest.fn();
    const svc = new MembershipService(
      { membership: { findMany, findUnique } } as never,
      new ConfigService(),
    );
    const guard = new WorkspaceMembershipGuard(svc);
    const req: any = {
      user: { id: 'u-1', keycloakId: 'kc-1' } as User,
      method: 'POST',
      headers: {},
      params: {},
    };
    const context: any = { switchToHttp: () => ({ getRequest: () => req }) };

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(req.workspaceId).toBe('ws-own');
    expect(req.workspaceRole).toBe(WorkspaceRole.MEMBER);
    // Before this fix the same request ran three membership queries: the
    // list here, isActiveMember in resolveAndAuthorize, the role findUnique
    // in resolveWithRole. Now: one list, zero findUniques.
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('an explicit X-Workspace-Id header keeps the old query shape (list + role lookup)', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { workspaceId: 'ws-own', isDefault: true, role: WorkspaceRole.MEMBER },
    ]);
    const findUnique = jest
      .fn()
      .mockResolvedValue({ workspaceId: 'ws-header', status: 'ACTIVE', role: WorkspaceRole.MEMBER });
    const svc = new MembershipService(
      { membership: { findMany, findUnique } } as never,
      new ConfigService(),
    );
    const guard = new WorkspaceMembershipGuard(svc);
    const req: any = {
      user: { id: 'u-1', keycloakId: 'kc-1' } as User,
      method: 'GET',
      headers: { 'x-workspace-id': 'ws-header' },
      params: {},
    };
    const context: any = { switchToHttp: () => ({ getRequest: () => req }) };

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(req.workspaceId).toBe('ws-header');
    // No F-0 list was loaded for explicit addressing, so the resolve queries
    // as before (isActiveMember via findUnique, then the role findUnique).
    expect(findMany).not.toHaveBeenCalled();
    expect(findUnique).toHaveBeenCalledTimes(2);
  });
});
