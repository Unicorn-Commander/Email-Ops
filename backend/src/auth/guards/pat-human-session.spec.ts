import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PatService } from '../pat.service';
import { WorkspacesController } from '../../workspaces/workspaces.controller';
import { PatsController } from '../pats.controller';
import { AgentsController } from '../../agents/agents.controller';
import { SpacesController } from '../../spaces/spaces.controller';
import { PAT_HUMAN_SESSION_REQUIRED } from '../../common/decorators/human-session-only.decorator';

function ctx(
  handler: Function,
  cls: Function,
  authorization: string,
  method = 'GET',
  path = '/api/v1/workspaces/ws1/members',
) {
  const req: any = { method, path, route: { path }, headers: { authorization } };
  const res: any = { setHeader: jest.fn() };
  const context: any = {
    getHandler: () => handler,
    getClass: () => cls,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  };
  return { context, req };
}

const patRecord = {
  id: 'p1',
  user: { id: 'u1', email: 'owner@example.com' },
  scopes: ['mail:read'],
  // A current token (EO-TOK-2/3): it expires and is bound to one workspace.
  expiresAt: '2099-01-01T00:00:00.000Z',
  workspaceId: 'ws1',
  revokedAt: null,
};

function guard() {
  return new JwtAuthGuard(new Reflector(), {
    resolvePatRecord: jest.fn().mockResolvedValue({ ...patRecord, user: { ...patRecord.user } }),
  } as unknown as PatService);
}

const humanOnly: Array<[string, Function, Function]> = [
  ['POST /workspaces', WorkspacesController, WorkspacesController.prototype.create],
  ['PATCH /workspaces/:id', WorkspacesController, WorkspacesController.prototype.rename],
  ['PATCH members/:userKey', WorkspacesController, WorkspacesController.prototype.updateMember],
  ['DELETE members/:userKey', WorkspacesController, WorkspacesController.prototype.removeMember],
  ['POST agents/:id/mailboxes', AgentsController, AgentsController.prototype.bindMailbox],
  ['PUT spaces/:id/mailboxes', SpacesController, SpacesController.prototype.setMailboxes],
  ['POST auth/pats', PatsController, PatsController.prototype.create],
  ['DELETE auth/pats/:id', PatsController, PatsController.prototype.revoke],
];

describe('human-session-only routes refuse PATs', () => {
  it.each(humanOnly)('%s -> 403 %s for a PAT', async (_n, cls, handler) => {
    const { context, req } = ctx(handler, cls, 'Bearer eo_pat_ABCDEFGHJKMN');
    const err = await guard()
      .canActivate(context)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({ statusCode: 403, code: PAT_HUMAN_SESSION_REQUIRED });
    expect(req.user).toBeUndefined();
  });

  it('a PAT still passes on a non-human-only route (member list)', async () => {
    const { context } = ctx(
      WorkspacesController.prototype.members,
      WorkspacesController,
      'Bearer eo_pat_ABCDEFGHJKMN',
    );
    await expect(guard().canActivate(context)).resolves.toBe(true);
  });

  it('a browser session (non-PAT bearer) is not intercepted on a human-only route', async () => {
    const g = guard();
    const superSpy = jest
      .spyOn(Object.getPrototypeOf(Object.getPrototypeOf(g)), 'canActivate')
      .mockReturnValue(true as any);
    const { context } = ctx(
      WorkspacesController.prototype.removeMember,
      WorkspacesController,
      'Bearer header.payload.sig',
    );
    await expect(g.canActivate(context)).resolves.toBe(true);
    expect(superSpy).toHaveBeenCalled();
    superSpy.mockRestore();
  });
});

// EO-PATSCOPE-1 F4: remaining access-changing handlers, found by route not by name.
describe('F4 access-changing handlers are @HumanSessionOnly', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { walkRestRoutes } = require('../testing/walk-rest-routes');
  const routes: Array<{ method: string; path: string; humanOnly: boolean }> = walkRestRoutes(
    require('path').join(__dirname, '..', '..'),
  );
  const W = 'workspaces/:workspaceId';
  const expected = [
    'POST ' + W + '/agents',
    'PATCH ' + W + '/agents/:id',
    'POST ' + W + '/agents/:id/pause',
    'POST ' + W + '/agents/:id/resume',
    'POST ' + W + '/spaces',
    'PATCH ' + W + '/spaces/:id',
    'DELETE ' + W + '/spaces/:id',
    'PUT ' + W + '/calendar/account/default-calendar',
    'POST ' + W + '/calendar/enrollment-sessions',
    'DELETE ' + W + '/calendar/enrollment-sessions/:sessionId',
    'DELETE ' + W + '/calendar/feed-links/:feedId',
    'POST ' + W + '/external-imap/connect',
    'POST ' + W + '/external-imap/:mailboxId/disconnect',
    'PUT ' + W + '/agent-controls',
    'POST connected-accounts/:provider/disconnect',
    'POST invites/accept',
  ];
  it.each(expected)('%s', (k) => {
    const [method, path] = k.split(' ');
    const r = routes.find((x) => x.method === method && x.path === path);
    expect(r).toBeDefined();
    expect(r!.humanOnly).toBe(true);
  });
});
