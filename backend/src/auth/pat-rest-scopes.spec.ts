import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { PatService } from './pat.service';
import { requiredRestScopes, PAT_ROUTE_NOT_SCOPED } from './pat-rest-scopes';
import { HUMAN_SESSION_ONLY_KEY } from '../common/decorators/human-session-only.decorator';
import { WorkspacesController } from '../workspaces/workspaces.controller';
import { MailController } from '../mail/mail.controller';

const WS = '/api/v1/workspaces/ws1';

function run(method: string, path: string, scopes: string[], bearer = 'eo_pat_ABCDEFGHJKMN') {
  const req: any = {
    method,
    path,
    route: { path },
    headers: { authorization: `Bearer ${bearer}` },
  };
  const context: any = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ setHeader: jest.fn() }) }),
  };
  const guard = new JwtAuthGuard(new Reflector(), {
    resolvePatRecord: jest.fn().mockResolvedValue({
      id: 'p1',
      user: { id: 'u1', email: 'owner@example.com' },
      scopes,
      expiresAt: null,
      revokedAt: null,
    }),
  } as unknown as PatService);
  return guard.canActivate(context);
}

describe('REST PAT scope enforcement', () => {
  it('mail:read PAT is 403 on POST /workspaces, member PATCH/DELETE and send routes', async () => {
    for (const [m, p] of [
      ['POST', '/api/v1/workspaces'],
      ['PATCH', `${WS}/members/someone`],
      ['DELETE', `${WS}/members/someone`],
      ['POST', `${WS}/mail/mb1/compose`],
      ['POST', `${WS}/mail/mb1/scheduled-sends`],
    ]) {
      await expect(run(m, p, ['mail:read'])).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('mail:read PAT can read; cannot write mail', async () => {
    await expect(run('GET', `${WS}/mail/mb1/threads`, ['mail:read'])).resolves.toBe(true);
    await expect(run('PUT', `${WS}/mail/mb1/threads/t1/read`, ['mail:read'])).rejects.toMatchObject(
      { response: { message: 'Personal access token requires scope mail:write' } },
    );
  });

  it('a send-scoped PAT (agent-inbox:approve) can send; mail:write alone cannot', async () => {
    await expect(run('POST', `${WS}/mail/mb1/compose`, ['agent-inbox:approve'])).resolves.toBe(
      true,
    );
    await expect(run('POST', `${WS}/mail/mb1/compose`, ['mail:write'])).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(run('POST', `${WS}/mail/mb1/compose`, ['*'])).resolves.toBe(true);
    await expect(run('POST', `${WS}/mail/mb1/compose`, ['mail:*'])).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('an unmapped route is refused even for a * PAT, with a stable code', async () => {
    const err = await run('POST', `${WS}/agents`, ['*']).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: PAT_ROUTE_NOT_SCOPED });
    expect(requiredRestScopes('GET', '/api/v1/Workspaces/ws1/mail/counts')).toBeNull();
  });

  it('MCP requests skip the REST map (dispatch check unchanged)', async () => {
    await expect(run('POST', '/api/v1/mcp', ['mail:read'])).resolves.toBe(true);
  });

  it('a browser session (non-PAT bearer) is untouched', async () => {
    const guard = new JwtAuthGuard(new Reflector(), { resolvePatRecord: jest.fn() } as any);
    const spy = jest
      .spyOn(Object.getPrototypeOf(Object.getPrototypeOf(guard)), 'canActivate')
      .mockReturnValue(true as any);
    const req: any = {
      method: 'DELETE',
      path: `${WS}/members/x`,
      headers: { authorization: 'Bearer a.b.c' },
    };
    const ctx: any = {
      getHandler: () => WorkspacesController.prototype.removeMember,
      getClass: () => WorkspacesController,
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
    };
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    spy.mockRestore();
  });

  it('every mapped rule only names a known scope and no human-only route is mapped', () => {
    const { PAT_REST_RULES } = jest.requireActual('./pat-rest-scopes');
    const { KNOWN_SCOPES } = jest.requireActual('./pat-scope');
    for (const r of PAT_REST_RULES) for (const s of r.scopes) expect(KNOWN_SCOPES).toContain(s);
    expect(
      Reflect.getMetadata(HUMAN_SESSION_ONLY_KEY, WorkspacesController.prototype.updateMember),
    ).toBe(true);
    expect(requiredRestScopes('PATCH', `${WS}/members/x`)).toBeNull();
    expect(requiredRestScopes('POST', '/api/v1/workspaces')).toBeNull();
    expect(requiredRestScopes('DELETE', `${WS}/members/x`)).toBeNull();
  });

  /**
   * Every real controller route a PAT could reach is either human-only or has a
   * scope rule, or is deliberately refused. This pins the table in the PR body:
   * a route's requirement may not change silently.
   */
  it('mail controller routes all resolve to a scope (none unmapped by accident)', () => {
    const proto = MailController.prototype as any;
    const base = Reflect.getMetadata(PATH_METADATA, MailController);
    const verbs: Record<number, string> = {
      [RequestMethod.GET]: 'GET',
      [RequestMethod.POST]: 'POST',
      [RequestMethod.PUT]: 'PUT',
      [RequestMethod.PATCH]: 'PATCH',
      [RequestMethod.DELETE]: 'DELETE',
    };
    let seen = 0;
    for (const name of Object.getOwnPropertyNames(proto)) {
      const h = proto[name];
      const path = Reflect.getMetadata(PATH_METADATA, h);
      const verb = verbs[Reflect.getMetadata(METHOD_METADATA, h)];
      if (path === undefined || !verb) continue;
      seen++;
      const concrete = `${base}/${path}`.replace(':workspaceId', 'ws1').replace(/:[A-Za-z]+/g, 'x');
      expect(requiredRestScopes(verb, concrete)).not.toBeNull();
    }
    expect(seen).toBeGreaterThan(15);
  });

  describe('F5 map hygiene', () => {
    it('vacation PUT costs agent-inbox:approve; a mail:write PAT is refused, GET stays mail:read', async () => {
      expect(requiredRestScopes('PUT', `${WS}/mailboxes/mb1/vacation`)).toEqual([
        'agent-inbox:approve',
      ]);
      await expect(
        run('PUT', `${WS}/mailboxes/mb1/vacation`, ['mail:write']),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(requiredRestScopes('GET', `${WS}/mailboxes/mb1/vacation`)).toEqual(['mail:read']);
    });

    it.each([
      ['DELETE', `${WS}/suppressions/s1`],
      ['POST', `${WS}/agent-inbox/send-kits/k1/extend`],
      ['POST', `${WS}/agent-inbox/send-kits/k1/re-propose`],
      ['POST', `${WS}/agent-inbox/send-kits/k1/return`],
    ])('%s %s has no map entry (human-only handler)', (m, p) => {
      expect(requiredRestScopes(m, p)).toBeNull();
    });

    it('approve/reject routes keep agent-inbox:approve; suppression create stays mail:write', () => {
      for (const t of ['send-kits/approve', 'send-kits/k1/approve', 'k1/reject', 'bulk-approve']) {
        expect(requiredRestScopes('POST', `${WS}/agent-inbox/${t}`)).toEqual([
          'agent-inbox:approve',
        ]);
      }
      expect(requiredRestScopes('POST', `${WS}/suppressions`)).toEqual(['mail:write']);
    });
  });
});
