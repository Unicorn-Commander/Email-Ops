import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { PatService } from './pat.service';
import { enforcePatRestScope, requiredRestScopes, PAT_ROUTE_NOT_SCOPED } from './pat-rest-scopes';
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
      // A current token (EO-TOK-2/3): it expires and is bound to one workspace.
      expiresAt: '2099-01-01T00:00:00.000Z',
      workspaceId: 'ws1',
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

// EO-TOK-3m: the legacy refusal lives on the one REST scope path (main's
// pat-rest-scopes.ts); there is no second scope map that could disagree.
describe('legacy PAT refusal on the REST scope path (EO-TOK-3m)', () => {
  const current = {
    id: 'p1',
    scopes: ['*'],
    expiresAt: '2099-01-01T00:00:00.000Z',
    workspaceId: 'ws1',
    revokedAt: null,
  };

  it.each([
    ['no expiry', { ...current, expiresAt: null }, 'never expires'],
    ['no bound workspace', { ...current, workspaceId: null }, 'not bound to a workspace'],
    [
      'the 20260717 shape (* scope, no expiry, unbound)',
      { ...current, expiresAt: null, workspaceId: undefined },
      'never expires',
    ],
  ])('enforcePatRestScope refuses a legacy PAT (%s) with 401 legacy-token', (_n, pat, text) => {
    let err: any;
    try {
      enforcePatRestScope(pat as any, 'GET', `${WS}/mail`);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(err.getResponse()).toMatchObject({ reason: 'legacy-token' });
    expect(err.getResponse().message).toContain(text);
  });

  it('a current * PAT still passes the same route', () => {
    expect(() => enforcePatRestScope(current, 'GET', `${WS}/mail`)).not.toThrow();
  });

  it('the guard refuses a legacy PAT with 401 before the route or scope check', async () => {
    const req: any = {
      method: 'GET',
      path: '/api/v1/not-a-route',
      route: { path: '/api/v1/not-a-route' },
      headers: { authorization: 'Bearer eo_pat_ABCDEFGHJKMN' },
    };
    const context: any = {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => ({ setHeader: jest.fn() }),
      }),
    };
    const guard = new JwtAuthGuard(new Reflector(), {
      resolvePatRecord: jest.fn().mockResolvedValue({
        id: 'p1',
        user: { id: 'u1', email: 'owner@example.com' },
        scopes: ['*'],
        expiresAt: null,
        workspaceId: null,
        revokedAt: null,
      }),
    } as unknown as PatService);
    const err = await guard.canActivate(context).catch((e) => e);
    expect(err).toBeInstanceOf(UnauthorizedException);
    expect(err.getResponse()).toMatchObject({ reason: 'legacy-token' });
  });

  it('member grants routes (EO-VIS-1) refuse every PAT: human session only', () => {
    const proto = WorkspacesController.prototype as any;
    for (const h of ['memberGrants', 'setMemberGrants']) {
      expect(Reflect.getMetadata(HUMAN_SESSION_ONLY_KEY, proto[h])).toBe(true);
    }
  });

  it('the parallel BATCH V scope map is gone (one REST scope path)', () => {
    expect(require('fs').existsSync(require('path').join(__dirname, 'rest-pat-scope.ts'))).toBe(
      false,
    );
  });
});

// EO171-M1: the parity table from the deleted jwt-auth.guard.rest-scope.spec.ts,
// ported to MAIN's single map. The guard passes the matched Express route
// PATTERN, so each row is the pattern. A row equals its MCP twin unless it is
// listed in EXCEPTIONS with the reason; any drift either way fails here.
describe('REST scope equals the MCP twin, against the single map (EO171-M1)', () => {
  const { MCP_TOOL_SCOPES } = jest.requireActual('../mcp/mcp-scopes');
  const P = '/api/v1/workspaces/:workspaceId';
  const TWINS: Array<[string, string, string]> = [
    ['POST', `${P}/agents/:id/pause`, 'pause_agent'],
    ['POST', `${P}/agents/:id/resume`, 'resume_agent'],
    ['POST', `${P}/agents`, 'provision_agent'],
    ['POST', `${P}/mailboxes`, 'provision_mailbox'],
    ['DELETE', `${P}/mailboxes/:id`, 'remove_mailbox_engine'],
    ['PATCH', `${P}/mailboxes/:id`, 'set_mailbox_quota'],
    ['POST', `${P}/mail-domains/:id/verification`, 'ensure_mail_domain'],
    ['DELETE', `${P}/mail-domains/:id`, 'remove_mail_domain'],
    ['POST', '/api/v1/connected-accounts/:provider/cleanup/execute', 'clean_trash'],
    ['POST', '/api/v1/connected-accounts/:provider/cleanup/plan', 'plan_cleanup'],
    ['POST', '/api/v1/connected-accounts/:provider/analyze', 'analyze_inbox'],
    ['POST', '/api/v1/connected-accounts/:provider/organize', 'organize_messages'],
    ['POST', '/api/v1/connected-accounts/:provider/unsubscribe', 'unsubscribe_sender'],
    ['POST', '/api/v1/connected-accounts/:provider/undo', 'undo_batch'],
    ['GET', '/api/v1/connected-accounts/:provider/stats', 'get_inbox_stats'],
    ['GET', '/api/v1/connected-accounts', 'list_connected_accounts'],
    ['GET', `${P}/standing-approvals`, 'list_standing_approvals'],
    ['POST', `${P}/standing-approvals`, 'request_standing_approval'],
    ['POST', `${P}/standing-approvals/:id/approve`, 'approve_standing_approval'],
    ['POST', `${P}/standing-approvals/:id/revoke`, 'revoke_standing_approval'],
    ['POST', `${P}/mail/:mailboxId/scheduled-sends`, 'schedule_send'],
    ['DELETE', `${P}/mail/:mailboxId/scheduled-sends/:id`, 'cancel_scheduled_send'],
    ['GET', `${P}/mail/scheduled-sends`, 'list_scheduled_sends'],
    ['GET', `${P}/agent-inbox`, 'list_agent_inbox'],
    ['POST', `${P}/agent-inbox/:id/approve`, 'approve_agent_inbox_item'],
    ['POST', `${P}/agent-inbox/:id/reject`, 'reject_agent_inbox_item'],
    ['POST', `${P}/agent-inbox/bulk-approve`, 'bulk_approve_agent_inbox_items'],
    ['POST', `${P}/agent-inbox/send-kits`, 'propose_send_kit'],
    ['GET', `${P}/agent-inbox/send-kits`, 'list_send_kits'],
    ['GET', `${P}/agent-inbox/send-kits/:kitId`, 'get_send_kit'],
    ['POST', `${P}/agent-inbox/send-kits/:kitId/approve`, 'approve_send_kit'],
    ['POST', `${P}/agent-inbox/send-kits/:kitId/reject`, 'reject_send_kit'],
    ['POST', `${P}/agent-inbox/send-kits/:kitId/return`, 'return_send_kit_to_agent'],
    ['POST', `${P}/mailboxes/:mailboxId/rules`, 'create_mail_rule'],
    ['PATCH', `${P}/mailboxes/:mailboxId/rules/:ruleId`, 'update_mail_rule'],
    ['DELETE', `${P}/mailboxes/:mailboxId/rules/:ruleId`, 'delete_mail_rule'],
    ['GET', `${P}/mailboxes/:mailboxId/rules`, 'list_mail_rules'],
    ['GET', `${P}/agents`, 'list_agents'],
    ['GET', `${P}/mail-domains`, 'list_mail_domains'],
    ['GET', `${P}/mailboxes`, 'list_mail_accounts'],
    ['PUT', `${P}/mail/:mailboxId/threads/:threadId/move`, 'move_to_folder'],
    ['PUT', `${P}/mail/:mailboxId/threads/:threadId/snooze`, 'snooze_thread'],
    ['PUT', `${P}/mail/threads/:threadId/disposition`, 'set_disposition'],
    ['POST', `${P}/mail/sender-policies`, 'set_sender_policy'],
    ['POST', `${P}/mail/:mailboxId/compose`, 'compose_email'],
    ['POST', `${P}/trusted-correspondents`, 'trust_correspondent'],
    ['POST', `${P}/suppressions`, 'suppress_recipient'],
    ['POST', `${P}/suppressions/sweep-bounces`, 'sweep_hard_bounces'],
    ['POST', `${P}/calendar/events`, 'create_event'],
    ['POST', `${P}/ui-commands`, 'ui_navigate'],
  ];

  /** Rows where REST is STRICTER than the MCP twin. null = refused for any PAT. */
  const EXCEPTIONS: Record<string, { rest: string[] | null; reason: string }> = {
    [`POST ${P}/agents/:id/pause`]: {
      rest: null,
      reason: 'agent administration is not delegable to a PAT over REST',
    },
    [`POST ${P}/agents/:id/resume`]: {
      rest: null,
      reason: 'agent administration is not delegable to a PAT over REST',
    },
    [`POST ${P}/agents`]: {
      rest: null,
      reason: 'creating an agent is administration, not delegable over REST',
    },
    [`DELETE ${P}/mailboxes/:id`]: {
      rest: null,
      reason: 'deleting a mailbox is OWNER-only and needs a signed-in session',
    },
    [`POST ${P}/agent-inbox/send-kits/:kitId/return`]: {
      rest: null,
      reason: 'send-kit return is a human-only reviewer handler',
    },
    [`POST ${P}/ui-commands`]: {
      rest: null,
      reason: 'REST maps only the ui-commands read; pushing UI commands is MCP-only',
    },
    [`POST ${P}/mail/:mailboxId/compose`]: {
      rest: ['agent-inbox:approve'],
      reason: 'REST compose can put mail on the wire, so it costs what sending costs',
    },
  };

  it('has 50 rows and 7 exceptions, each exception naming a row of the table', () => {
    expect(TWINS).toHaveLength(50);
    const keys = new Set(TWINS.map(([m, p]) => `${m} ${p}`));
    expect(Object.keys(EXCEPTIONS)).toHaveLength(7);
    for (const k of Object.keys(EXCEPTIONS)) expect(keys.has(k)).toBe(true);
  });

  it.each(TWINS)('%s %s matches %s (or its listed exception)', (method, path, tool) => {
    const twin = MCP_TOOL_SCOPES[tool];
    expect(twin).toBeDefined();
    const exception = EXCEPTIONS[`${method} ${path}`];
    const rest = requiredRestScopes(method, path);
    if (exception) {
      expect(exception.reason.length).toBeGreaterThan(0);
      expect(rest).toEqual(exception.rest);
      expect(rest).not.toEqual([twin]);
    } else {
      expect(rest).toEqual([twin]);
    }
  });

  it('ui-commands GET still costs ui:control (the twin scope), only the POST is refused', () => {
    expect(requiredRestScopes('GET', `${P}/ui-commands`)).toEqual([MCP_TOOL_SCOPES.ui_navigate]);
  });
});

// EO171-M1 (c): mailbox-accounts.controller.ts `:id/app-password\\:reset`.
describe('app-password reset route and a PAT (EO171-M1)', () => {
  const { MailboxAccountsController } = jest.requireActual(
    '../mailbox-accounts/mailbox-accounts.controller',
  );
  const { PAT_HUMAN_SESSION_REQUIRED } = jest.requireActual(
    '../common/decorators/human-session-only.decorator',
  );
  const pattern = '/api/v1/workspaces/:workspaceId/mailboxes/:id/app-password\\:reset';

  it('is human-session-only and has no scope rule (refused, never mapped)', () => {
    expect(
      Reflect.getMetadata(
        HUMAN_SESSION_ONLY_KEY,
        MailboxAccountsController.prototype.resetAppPassword,
      ),
    ).toBe(true);
    expect(requiredRestScopes('POST', pattern)).toBeNull();
  });

  it('a * PAT is refused 403 PAT_HUMAN_SESSION_REQUIRED before any scope lookup', async () => {
    const req: any = {
      method: 'POST',
      path: '/api/v1/workspaces/ws1/mailboxes/m1/app-password:reset',
      route: { path: pattern },
      headers: { authorization: 'Bearer eo_pat_ABCDEFGHJKMN' },
    };
    const context: any = {
      getHandler: () => MailboxAccountsController.prototype.resetAppPassword,
      getClass: () => MailboxAccountsController,
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => ({ setHeader: jest.fn() }),
      }),
    };
    const guard = new JwtAuthGuard(new Reflector(), {
      resolvePatRecord: jest.fn().mockResolvedValue({
        id: 'p1',
        user: { id: 'u1', email: 'owner@example.com' },
        scopes: ['*'],
        expiresAt: '2099-01-01T00:00:00.000Z',
        workspaceId: 'ws1',
        revokedAt: null,
      }),
    } as unknown as PatService);
    const err = await guard.canActivate(context).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({ code: PAT_HUMAN_SESSION_REQUIRED });
  });
});
