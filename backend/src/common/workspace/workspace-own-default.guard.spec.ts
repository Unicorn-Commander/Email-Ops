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
      // Mirrors the real method's PAT short-circuit (EO-TOK-2).
      ownDefaultWorkspaceId: jest.fn(
        async (u: any) => u?.__patAuth?.workspaceId ?? extra.own ?? null,
      ),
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
    expect(membership.ownDefaultWorkspaceId).toHaveBeenCalledTimes(1);
    expect(membership.resolveWithRole).toHaveBeenCalledWith(expect.anything(), 'ws-own');
  });

  it('no param, no header, no claim, no own membership: keeps the bootstrap fallback', async () => {
    const { guard, membership, context } = setup({ own: null });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(membership.resolveWithRole).toHaveBeenCalledWith(
      expect.anything(),
      DEFAULT_WORKSPACE_FALLBACK,
    );
  });

  it('an X-Workspace-Id header still wins over the own default', async () => {
    const { guard, membership, context } = setup({ header: 'ws-header', own: 'ws-own' });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(membership.ownDefaultWorkspaceId).not.toHaveBeenCalled();
    expect(membership.resolveWithRole).toHaveBeenCalledWith(expect.anything(), 'ws-header');
  });

  it('a workspace claim still wins over the own default', async () => {
    const { guard, membership, context } = setup({ claim: 'ws-claim', own: 'ws-own' });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(membership.ownDefaultWorkspaceId).not.toHaveBeenCalled();
    expect(membership.resolveWithRole).toHaveBeenCalledWith(expect.anything(), 'ws-claim');
  });

  it('a :workspaceId path param still wins over everything', async () => {
    const { guard, membership, context } = setup({
      params: { workspaceId: 'ws-param' },
      claim: 'ws-claim',
      own: 'ws-own',
    });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(membership.ownDefaultWorkspaceId).not.toHaveBeenCalled();
    expect(membership.resolveWithRole).toHaveBeenCalledWith(expect.anything(), 'ws-param');
  });

  it('a PAT keeps acting in its one bound workspace (EO-TOK-2)', async () => {
    const { guard, membership, context } = setup({
      patWorkspace: 'ws-pat',
      own: 'ws-own',
    });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(membership.ownDefaultWorkspaceId).toHaveBeenCalledTimes(1);
    expect(membership.resolveWithRole).toHaveBeenCalledWith(expect.anything(), 'ws-pat');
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
