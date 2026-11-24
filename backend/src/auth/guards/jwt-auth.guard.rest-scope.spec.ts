import { ForbiddenException } from '@nestjs/common';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PatService } from '../pat.service';
import { restRequiredScope } from '../rest-pat-scope';

/**
 * EO-TOK-1: a PAT is checked against the REST route's scope. Before this the
 * guard accepted any live PAT on every REST route, so a `mail:read` token could
 * move threads or approve agent-inbox drafts.
 */
const WS = '0190a000-7e57-7000-8000-0000000000aa';
const FUTURE = new Date(Date.now() + 86_400_000).toISOString();

function ctx(method: string, path: string) {
  const req: any = {
    method,
    path,
    headers: { authorization: 'Bearer eo_pat_RESTSCOPE0001' },
    user: undefined,
  };
  const context: any = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ setHeader: jest.fn() }) }),
  };
  return { context, req };
}

function guardFor(scopes: string[]) {
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as any;
  const resolvePatRecord = jest.fn().mockResolvedValue({
    id: 'pat-row',
    user: { id: 'u1', email: 'ada@example.com' },
    scopes,
    mailboxIds: [],
    workspaceId: WS,
    expiresAt: FUTURE,
    revokedAt: null,
  });
  return new JwtAuthGuard(reflector, { resolvePatRecord } as unknown as PatService);
}

// Two real write routes: mail.controller PUT :mailboxId/threads/:threadId/move
// and agent-inbox.controller POST send-kits/:kitId/approve.
const MOVE = ['PUT', `/api/v1/workspaces/${WS}/mail/mb-1/threads/t-1/move`] as const;
const APPROVE = ['POST', `/api/v1/workspaces/${WS}/agent-inbox/send-kits/kit-1/approve`] as const;

describe('JwtAuthGuard REST PAT scopes (EO-TOK-1)', () => {
  it('a mail:read PAT gets 403 on a mail write route', async () => {
    await expect(guardFor(['mail:read']).canActivate(ctx(...MOVE).context)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('a mail:read PAT gets 403 on an agent-inbox approve route', async () => {
    const err = await guardFor(['mail:read', 'agent-inbox:read'])
      .canActivate(ctx(...APPROVE).context)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({
      reason: 'missing-scope',
      message: 'Personal access token requires scope agent-inbox:approve',
    });
  });

  it('the matching write scope passes both routes', async () => {
    await expect(guardFor(['mail:write']).canActivate(ctx(...MOVE).context)).resolves.toBe(true);
    await expect(
      guardFor(['agent-inbox:approve']).canActivate(ctx(...APPROVE).context),
    ).resolves.toBe(true);
    await expect(guardFor(['mail:*']).canActivate(ctx(...MOVE).context)).resolves.toBe(true);
  });

  it('a mail:read PAT still reads over REST', async () => {
    const { context, req } = ctx('GET', `/api/v1/workspaces/${WS}/mail/threads`);
    await expect(guardFor(['mail:read']).canActivate(context)).resolves.toBe(true);
    expect(req.user.__patAuth.scopes).toEqual(['mail:read']);
  });

  it('a mail:write PAT cannot mint another PAT (admin:provision)', async () => {
    await expect(
      guardFor(['mail:write']).canActivate(ctx('POST', '/api/v1/auth/pats').context),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('the MCP path is left to the per-tool check at dispatch', async () => {
    await expect(
      guardFor(['mail:read']).canActivate(ctx('POST', '/api/v1/mcp').context),
    ).resolves.toBe(true);
  });

  it('maps methods and paths to one scope', () => {
    expect(restRequiredScope('GET', `/api/v1/workspaces/${WS}/agent-inbox`)).toBe(
      'agent-inbox:read',
    );
    expect(restRequiredScope('DELETE', `/api/v1/workspaces/${WS}/mailboxes/m`)).toBe('mail:write');
    expect(restRequiredScope('PUT', `/api/v1/workspaces/${WS}/members/u/grants`)).toBe(
      'admin:provision',
    );
    expect(restRequiredScope('POST', `/api/v1/workspaces/${WS}/ui-commands`)).toBe('ui:control');
    expect(restRequiredScope('HEAD', '/api/v1/home-summary')).toBe('mail:read');
  });
});
