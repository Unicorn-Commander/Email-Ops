import { UnauthorizedException } from '@nestjs/common';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PatService } from '../pat.service';

function makeContext(opts: { authorization?: string; isPublic?: boolean }) {
  const req: any = {
    path: '/api/v1/mcp',
    headers: { authorization: opts.authorization },
    user: undefined,
  };
  const setHeader = jest.fn();
  const res: any = { setHeader };
  const context: any = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => res,
    }),
  };
  return { context, req, res, setHeader };
}

const FUTURE = new Date(Date.now() + 86_400_000).toISOString();

describe('JwtAuthGuard', () => {
  function makeGuard(patService: Partial<PatService>) {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(false),
    } as any;
    const guard = new JwtAuthGuard(reflector, patService as PatService);
    return { guard, reflector };
  }

  it('routes an eo_pat_ bearer through PatService and sets req.user + __patAuth on success', async () => {
    const resolvePatRecord = jest.fn().mockResolvedValue({
      id: 'pat-row-1',
      user: { id: 'u1', email: 'a@b.com' },
      scopes: ['mail:read'],
      workspaceId: 'ws-1',
      expiresAt: FUTURE,
      revokedAt: null,
    });
    const { guard } = makeGuard({ resolvePatRecord });
    const { context, req } = makeContext({ authorization: 'Bearer eo_pat_ABCDEFGHJKMN' });

    const result = await guard.canActivate(context);

    expect(result).toBe(true);
    expect(resolvePatRecord).toHaveBeenCalledWith('eo_pat_ABCDEFGHJKMN');
    expect(req.user).toMatchObject({ id: 'u1' });
    // The token ROW id rides on the principal (it names the credential for
    // credential-bound actions such as withdrawing a staged draft); the token
    // value and its hash never do.
    expect(req.user.__patAuth).toEqual({
      id: 'pat-row-1',
      scopes: ['mail:read'],
      workspaceId: 'ws-1',
      expiresAt: FUTURE,
      revokedAt: null,
    });
    expect(JSON.stringify(req.user)).not.toContain('eo_pat_ABCDEFGHJKMN');
  });

  it('rejects an eo_pat_ bearer that fails to resolve with 401 + WWW-Authenticate', async () => {
    const resolvePatRecord = jest.fn().mockResolvedValue(null);
    const { guard } = makeGuard({ resolvePatRecord });
    const { context, setHeader } = makeContext({ authorization: 'Bearer eo_pat_revokedtoken' });

    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(setHeader).toHaveBeenCalledWith(
      'WWW-Authenticate',
      expect.stringContaining(
        'resource_metadata="http://localhost/.well-known/oauth-protected-resource/api/v1/mcp"',
      ),
    );
  });

  it('rejects an expired PAT before it can reach any protected route', async () => {
    const resolvePatRecord = jest.fn().mockResolvedValue({
      user: { id: 'u1', email: 'a@b.com' },
      scopes: ['mail:read'],
      expiresAt: '2020-01-01T00:00:00.000Z',
      revokedAt: null,
    });
    const { guard } = makeGuard({ resolvePatRecord });
    const { context, setHeader } = makeContext({ authorization: 'Bearer eo_pat_expiredtoken' });

    await expect(guard.canActivate(context)).rejects.toThrow('Personal access token expired');
    expect(setHeader).toHaveBeenCalledWith(
      'WWW-Authenticate',
      expect.stringContaining(
        'resource_metadata="http://localhost/.well-known/oauth-protected-resource/api/v1/mcp"',
      ),
    );
  });

  it('rejects a revoked PAT before it can reach any protected route', async () => {
    const resolvePatRecord = jest.fn().mockResolvedValue({
      user: { id: 'u1', email: 'a@b.com' },
      scopes: ['*'],
      expiresAt: null,
      revokedAt: '2026-07-17T11:00:00.000Z',
    });
    const { guard } = makeGuard({ resolvePatRecord });
    const { context, req, setHeader } = makeContext({
      authorization: 'Bearer eo_pat_revokedtoken',
    });

    await expect(guard.canActivate(context)).rejects.toThrow('Personal access token revoked');
    expect(req.user).toBeUndefined();
    expect(setHeader).toHaveBeenCalledWith(
      'WWW-Authenticate',
      expect.stringContaining(
        'resource_metadata="http://localhost/.well-known/oauth-protected-resource/api/v1/mcp"',
      ),
    );
  });

  it('falls through to the existing passport JWT path for a non-eo_pat_ bearer', async () => {
    const resolvePatRecord = jest.fn();
    const { guard } = makeGuard({ resolvePatRecord });
    const superSpy = jest
      .spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate')
      .mockReturnValue(true as any);
    const { context } = makeContext({ authorization: 'Bearer some.real.jwt' });

    const result = await guard.canActivate(context);

    expect(result).toBe(true);
    expect(superSpy).toHaveBeenCalledWith(context);
    expect(resolvePatRecord).not.toHaveBeenCalled();
    superSpy.mockRestore();
  });

  it('falls through to the existing passport JWT path when there is no Authorization header', async () => {
    const resolvePatRecord = jest.fn();
    const { guard } = makeGuard({ resolvePatRecord });
    const superSpy = jest
      .spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate')
      .mockReturnValue(false as any);
    const { context } = makeContext({ authorization: undefined });

    const result = await guard.canActivate(context);

    expect(result).toBe(false);
    expect(superSpy).toHaveBeenCalledWith(context);
    expect(resolvePatRecord).not.toHaveBeenCalled();
    superSpy.mockRestore();
  });

  it('short-circuits to true for @Public() routes without touching PatService or passport', async () => {
    const resolvePatRecord = jest.fn();
    const reflector = { getAllAndOverride: jest.fn().mockReturnValue(true) } as any;
    const guard = new JwtAuthGuard(reflector, { resolvePatRecord } as unknown as PatService);
    const { context } = makeContext({ authorization: 'Bearer eo_pat_whatever', isPublic: true });

    const result = await guard.canActivate(context);

    expect(result).toBe(true);
    expect(resolvePatRecord).not.toHaveBeenCalled();
  });
  // EO-TOK-3: legacy PATs were honored (only logged); they are a 401 now.
  it.each([
    ['never expires', { expiresAt: null, workspaceId: 'ws-1' }, 'never expires'],
    ['no bound workspace', { expiresAt: FUTURE, workspaceId: null }, 'not bound to a workspace'],
    [
      'the 20260717 legacy shape (* scope, no expiry, unbound)',
      { expiresAt: null, workspaceId: null, scopes: ['*'] },
      'never expires',
    ],
  ])('refuses a legacy PAT (%s) with 401 and a clear message', async (_n, shape, text) => {
    const resolvePatRecord = jest.fn().mockResolvedValue({
      id: 'pat-legacy',
      user: { id: 'u1', email: 'ada@example.com' },
      scopes: ['mail:read'],
      revokedAt: null,
      ...shape,
    });
    const { guard } = makeGuard({ resolvePatRecord });
    const { context, req, setHeader } = makeContext({ authorization: 'Bearer eo_pat_LEGACY00000' });
    const err = await guard.canActivate(context).catch((e) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(err.getResponse()).toMatchObject({ reason: 'legacy-token' });
    expect(err.getResponse().message).toContain(text);
    expect(err.getResponse().message).toContain('Mint a new token');
    expect(setHeader).toHaveBeenCalledWith('WWW-Authenticate', expect.any(String));
    expect(req.user).toBeUndefined();
  });
});
