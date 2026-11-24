import { ForbiddenException } from '@nestjs/common';
import { Router } from 'express';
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

  // EO171-R2-1: Express routes case-insensitively and ignores a trailing
  // slash, so the scope lookup must see the same route the router does.
  describe('path normalisation and deny by default (EO171-R2-1)', () => {
    const approveVariants = [
      `/API/V1/WORKSPACES/${WS}/AGENT-INBOX/x/approve`,
      `/api/v1/workspaces/${WS}/Agent-Inbox/x/approve`,
      `/api/v1/workspaces/${WS}/agent-inbox/x/approve/`,
      `/api/v1//workspaces/${WS}//agent-inbox/x/approve`,
      `/api/v1/workspaces/${WS}/agent%2Dinbox/x/approve`,
      `/api/v1/workspaces/${WS}/agent%252Dinbox/bulk`,
    ];

    it.each(approveVariants)('%s needs agent-inbox:approve', (path) => {
      expect(restRequiredScope('POST', path)).toBe('agent-inbox:approve');
    });

    it('a mail:write PAT cannot approve through a case variant', async () => {
      for (const path of approveVariants) {
        const err = await guardFor(['mail:write'])
          .canActivate(ctx('POST', path).context)
          .catch((e) => e);
        expect(err).toBeInstanceOf(ForbiddenException);
      }
    });

    it('admin routes keep admin:provision under any case', () => {
      expect(restRequiredScope('DELETE', `/api/v1/Workspaces/${WS}/Members/u`)).toBe(
        'admin:provision',
      );
      expect(restRequiredScope('POST', '/api/v1/Auth/Pats')).toBe('admin:provision');
      expect(restRequiredScope('POST', '/API/V1/AUTH/PATS/')).toBe('admin:provision');
      expect(restRequiredScope('PATCH', `/api/v1/workspaces/${WS}`)).toBe('admin:provision');
      expect(restRequiredScope('PATCH', `/api/v1/workspaces/${WS}/settings`)).toBe(
        'admin:provision',
      );
      expect(restRequiredScope('POST', `/api/v1/workspaces/${WS}/UI-Commands`)).toBe('ui:control');
    });

    it('an unmapped route is refused for a PAT', async () => {
      expect(restRequiredScope('GET', '/api/v1/rest-probe')).toBeNull();
      expect(restRequiredScope('POST', `/api/v1/workspaces/${WS}/not-a-route`)).toBeNull();
      expect(restRequiredScope('POST', `/api/v1/workspaces/${WS}/../auth/pats`)).toBeNull();
      expect(restRequiredScope('GET', '/api/v1/%E0%A4%A')).toBeNull();
      const err = await guardFor(['*'])
        .canActivate(ctx('POST', '/api/v1/rest-probe').context)
        .catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.getResponse()).toMatchObject({ reason: 'route-not-allowed' });
    });
  });
  // EO171-R3-1: Express keeps `ws1%2Fmail` as ONE `:workspaceId` segment.
  // The scope must come from the route Express matched, not a re-split path.
  describe('encoded separators inside a segment (EO171-R3-1)', () => {
    const SEP = ['ws1%2Fmail', 'ws1%2fmail', 'ws1%252Fmail', 'ws1%5Cmail', 'ws1\\mail'];

    it.each(SEP)('the raw path with %s is refused, never re-split', (seg) => {
      expect(
        restRequiredScope('POST', `/api/v1/workspaces/${seg}/agent-inbox/i1/approve`),
      ).toBeNull();
      expect(restRequiredScope('PATCH', `/api/v1/workspaces/${seg}/members/u1`)).toBeNull();
    });

    /** Route the request through a real Express router, then run the guard. */
    async function throughRouter(pattern: string, method: string, url: string, scopes: string[]) {
      const router = Router();
      let outcome: unknown = 'not-routed';
      const guard = guardFor(scopes);
      (router as any)[method.toLowerCase()](pattern, (req: any, _res: unknown, next: any) => {
        req.headers = { authorization: 'Bearer eo_pat_RESTSCOPE0001' };
        const context: any = {
          getHandler: () => ({}),
          getClass: () => ({}),
          switchToHttp: () => ({
            getRequest: () => req,
            getResponse: () => ({ setHeader: jest.fn() }),
          }),
        };
        guard.canActivate(context).then(
          (ok) => {
            outcome = ok;
            next();
          },
          (e) => {
            outcome = e;
            next();
          },
        );
      });
      await new Promise<void>((resolve) =>
        (router as any).handle({ method, url, headers: {} } as any, {} as any, () => resolve()),
      );
      return outcome;
    }

    const ROUTES: Array<[string, string, string, string]> = [
      [
        'POST',
        '/api/v1/workspaces/:workspaceId/agent-inbox/:id/approve',
        'agent-inbox/i1/approve',
        'agent-inbox:approve',
      ],
      ['POST', '/api/v1/workspaces/:workspaceId/ui-commands', 'ui-commands', 'ui:control'],
      [
        'PATCH',
        '/api/v1/workspaces/:workspaceId/members/:userKey',
        'members/u1',
        'admin:provision',
      ],
      [
        'PUT',
        '/api/v1/workspaces/:workspaceId/members/:userKey/grants',
        'members/u1/grants',
        'admin:provision',
      ],
    ];

    it('a mail:write PAT is refused on every matched route for all five variants', async () => {
      for (const [method, pattern, tail] of ROUTES) {
        for (const seg of SEP) {
          const out = await throughRouter(pattern, method, `/api/v1/workspaces/${seg}/${tail}`, [
            'mail:read',
            'mail:write',
          ]);
          expect({ method, seg, tail, forbidden: out instanceof ForbiddenException }).toEqual({
            method,
            seg,
            tail,
            forbidden: true,
          });
        }
      }
    });

    it('the matched route scope still admits the right token', async () => {
      for (const [method, pattern, tail, scope] of ROUTES) {
        const out = await throughRouter(pattern, method, `/api/v1/workspaces/ws1%2Fmail/${tail}`, [
          scope,
        ]);
        expect(out).toBe(true);
      }
    });
  });
});
