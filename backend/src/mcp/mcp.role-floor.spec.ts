import { User } from '@prisma/client';
import { WorkspaceRole } from '@prisma/client';
import { WORKSPACE_ROLE_FLOOR_MESSAGE } from '../common/workspace/workspace-role-floor.decorator';
import { McpService } from './mcp.service';

/**
 * EO-ROLE-FLOOR-1 (MCP half): a VIEWER must not mutate mail through the MCP
 * surface, while an agent-originated caller keeps its current path into the
 * agent inbox.
 *
 * Same fake-SDK harness as mcp.locked-workspace.spec.ts: createServerForUser
 * records each registered handler and invoking one runs the REAL dispatch
 * wrapper (PAT scope -> workspace seam -> role floor -> body). "Refused before
 * any row is written" is proven by the fake email/scheduling method never
 * being called.
 *
 * Fictional data only (example.test). No network, no database.
 */

jest.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: class FakeMcpServer {
    registered: Record<string, (...args: any[]) => any> = {};
    registerTool(name: string, _config: unknown, handler: (...args: any[]) => any): void {
      this.registered[name] = handler;
    }
  },
}));

const WS = '00000000-0000-4000-8000-00000000000b';

function humanUser(roleTag: string): User {
  return {
    id: `u-${roleTag}`,
    keycloakId: `kc-${roleTag}`,
    email: `${roleTag}@example.test`,
  } as unknown as User;
}
// A person's PAT (EO-TOK-2): carries the row + scopes; the FLOOR keys off the
// owner's workspace role, not the scopes.
function patUser(roleTag: string): User {
  return {
    id: `u-${roleTag}`,
    keycloakId: `kc-${roleTag}`,
    email: `${roleTag}@example.test`,
    __patAuth: {
      id: `pat-${roleTag}`,
      scopes: ['mail:read', 'mail:write', 'agent-inbox:approve'],
      workspaceId: null,
      expiresAt: null,
      revokedAt: null,
    },
  } as unknown as User;
}
// An OAuth client-credentials principal: agent-originated, floor does NOT apply.
function clientUser(): User {
  return {
    id: 'u-app',
    keycloakId: 'kc-app',
    email: 'app@example.test',
    __clientId: 'fictional-agent',
  } as unknown as User;
}

function setup(role: WorkspaceRole) {
  const calls: Record<string, number> = {};
  const bump = (k: string) => {
    calls[k] = (calls[k] ?? 0) + 1;
  };
  const membership: any = {
    resolveAndAuthorize: jest.fn(async () => WS),
    assertWorkspaceActive: jest.fn(async () => undefined),
    resolveWithRole: jest.fn(async () => ({ workspaceId: WS, role })),
    assertCanReviewInbox: jest.fn(async () => WS),
  };
  const email: any = {
    composeEmail: jest.fn(async () => {
      bump('composeEmail');
      return { id: 'msg-1', status: 'pending_approval', mode: 'draft' };
    }),
    setThreadReadState: jest.fn(async () => {
      bump('setThreadReadState');
      return { thread_id: 't1', read: true, updated: true };
    }),
    createMailboxFolder: jest.fn(async () => {
      bump('createMailboxFolder');
      return { id: 'folder-1' };
    }),
    proposeSendKit: jest.fn(async () => {
      bump('proposeSendKit');
      return { id: 'kit-1', state: 'PROPOSED' };
    }),
  };
  // EO-MCP-CLEANER-FLOOR-1: the seven cleaner tools land on this fake. A
  // refused VIEWER must never bump a counter here (the floor runs first); a
  // allowed MEMBER must see the body run exactly once.
  const connectedAccounts: any = {
    analyzeInbox: jest.fn(async () => {
      bump('analyzeInbox');
      return { analyzed: true };
    }),
    planCleanup: jest.fn(async () => {
      bump('planCleanup');
      return { plan: [], protected: [] };
    }),
    stageCleanupRequest: jest.fn(async () => {
      bump('stageCleanupRequest');
      return { status: 'pending_approval' };
    }),
    undoBatch: jest.fn(async () => {
      bump('undoBatch');
      return { status: 'undone' };
    }),
  };
  // EO-WRITEGATE-FIX-1 EW-3: the three MCP calendar event tools land on this
  // fake. A refused VIEWER must never bump a counter here (the floor runs
  // first); an allowed MEMBER must see the body run exactly once.
  const calendar: any = {
    calendarBackend: jest.fn(async () => {
      bump('calendarBackend');
      return 'legacy';
    }),
    createEvent: jest.fn(async () => {
      bump('createEvent');
      return { event_id: 'evt-1' };
    }),
    updateEvent: jest.fn(async () => {
      bump('updateEvent');
      return { event_id: 'evt-1' };
    }),
    deleteEvent: jest.fn(async () => {
      bump('deleteEvent');
      return { ok: true };
    }),
    stageCalendarAction: jest.fn(async () => {
      bump('stageCalendarAction');
      return { status: 'pending_notice' };
    }),
  };
  const service = new McpService(
    membership,
    email,
    connectedAccounts,
    {} as never, // agents
    {} as never, // health
    {} as never, // policy
    {} as never, // mailboxes
    {} as never, // disposition
    {} as never, // senderPolicy
    {} as never, // uiCommands
    {} as never, // admin
    {} as never, // mailDomains
    {} as never, // scheduling
    {} as never, // agentView
    {} as never, // mailRules
    {} as never, // trustedCorrespondents
    {} as never, // suppressions
    calendar,
  );
  return { service, membership, calls, calendar };
}

async function handlers(service: McpService, user: User) {
  const server: any = await service.createServerForUser(user);
  return server.registered as Record<string, (a: any) => Promise<unknown>>;
}

const composeArgs = (mode: 'send' | 'draft') => ({
  workspace_id: WS,
  to_address: 'someone@example.test',
  subject: 'floor probe',
  body: 'b',
  mode,
  external_source: 'fictional-app',
  external_ref: `ref-${mode}`,
});

describe('EO-ROLE-FLOOR-1 MCP mail role floor', () => {
  const prevEnt = process.env.UC_ENTITLEMENT_MODE;
  beforeAll(() => {
    process.env.UC_ENTITLEMENT_MODE = 'open';
  });
  afterAll(() => {
    if (prevEnt === undefined) delete process.env.UC_ENTITLEMENT_MODE;
    else process.env.UC_ENTITLEMENT_MODE = prevEnt;
  });

  it.each([
    ['VIEWER human, mode=send', WorkspaceRole.VIEWER, 'send'],
    ['VIEWER human, mode=draft', WorkspaceRole.VIEWER, 'draft'],
  ] as const)(
    '%s compose_email is refused with the fixed 403 before the body',
    async (_label, role, mode) => {
      const { service, calls } = setup(role);
      const h = await handlers(service, humanUser(`human-${role}-${mode}`));
      const before = calls['composeEmail'] ?? 0;
      await expect(h['compose_email'](composeArgs(mode))).rejects.toMatchObject({
        status: 403,
        message: WORKSPACE_ROLE_FLOOR_MESSAGE,
      });
      expect(calls['composeEmail'] ?? 0).toBe(before);
    },
  );

  it('a VIEWER PAT calling compose_email is refused (scopes pass, the role floor does not)', async () => {
    const { service, calls } = setup(WorkspaceRole.VIEWER);
    const h = await handlers(service, patUser('viewer-pat'));
    await expect(h['compose_email'](composeArgs('send'))).rejects.toMatchObject({
      status: 403,
      message: WORKSPACE_ROLE_FLOOR_MESSAGE,
    });
    expect(calls['composeEmail']).toBeUndefined();
  });

  it('a VIEWER cannot move/flag/create folders either (same floor, before any body)', async () => {
    const { service, calls } = setup(WorkspaceRole.VIEWER);
    const h = await handlers(service, humanUser('viewer-2'));
    await expect(
      h['move_to_folder']({
        workspace_id: WS,
        mailbox_id: 'mb-1',
        thread_id: 't1',
        folder: 'archive',
      }),
    ).rejects.toMatchObject({ status: 403, message: WORKSPACE_ROLE_FLOOR_MESSAGE });
    await expect(
      h['set_read']({ workspace_id: WS, mailbox_id: 'mb-1', thread_id: 't1', read: true }),
    ).rejects.toMatchObject({ status: 403, message: WORKSPACE_ROLE_FLOOR_MESSAGE });
    await expect(
      h['create_folder']({ workspace_id: WS, mailbox_id: 'mb-1', name: 'Nope' }),
    ).rejects.toMatchObject({ status: 403, message: WORKSPACE_ROLE_FLOOR_MESSAGE });
    expect(calls['setThreadReadState']).toBeUndefined();
    expect(calls['createMailboxFolder']).toBeUndefined();
  });

  const kitArgs = {
    workspace_id: WS,
    kit_id: 'kit-1',
    title: 'Q1 outreach',
    body_template: 'Hello {{name}}',
    subjects: ['Hello'],
    recipients: ['someone@example.test'],
    from_address: 'team@example.test',
    cap_per_day: 10,
    expires_at: '2027-01-01T00:00:00.000Z',
  };

  it.each(['human', 'pat'] as const)(
    'a VIEWER %s principal calling propose_send_kit is refused before the body',
    async (kind) => {
      const { service, calls } = setup(WorkspaceRole.VIEWER);
      const h = await handlers(
        service,
        kind === 'pat' ? patUser('viewer-kit-pat') : humanUser('viewer-kit'),
      );
      await expect(h['propose_send_kit'](kitArgs)).rejects.toMatchObject({
        status: 403,
        message: WORKSPACE_ROLE_FLOOR_MESSAGE,
      });
      expect(calls['proposeSendKit']).toBeUndefined();
    },
  );

  it('a VIEWER calling request_standing_approval is refused before the body', async () => {
    const { service, membership } = setup(WorkspaceRole.VIEWER);
    const h = await handlers(service, humanUser('viewer-standing'));
    await expect(
      h['request_standing_approval']({
        workspace_id: WS,
        campaign_key: 'q1',
        mailbox_id: 'mb-1',
        body_template: 'Hi',
        subject: 'Hi',
        cap_per_day: 5,
        expires_at: '2027-01-01T00:00:00.000Z',
      }),
    ).rejects.toMatchObject({ status: 403, message: WORKSPACE_ROLE_FLOOR_MESSAGE });
    // The tool body (assertCanReviewInbox -> standing.request) never ran.
    expect(membership.assertCanReviewInbox).not.toHaveBeenCalled();
  });

  it('an agent-originated propose_send_kit still reaches the tool body (agent path kept)', async () => {
    const { service, calls } = setup(WorkspaceRole.VIEWER);
    const h = await handlers(service, clientUser());
    await expect(h['propose_send_kit'](kitArgs)).resolves.toBeDefined();
    expect(calls['proposeSendKit']).toBe(1);
  });

  it('a MEMBER human compose_email (mode=send) still reaches the tool body', async () => {
    const { service, calls } = setup(WorkspaceRole.MEMBER);
    const h = await handlers(service, humanUser('member-1'));
    await expect(h['compose_email'](composeArgs('send'))).resolves.toBeDefined();
    expect(calls['composeEmail']).toBe(1);
  });

  it('an agent-originated (client credentials) mode=draft compose still lands via the tool body', async () => {
    // The floor skips machine principals: the agent-inbox staging path is
    // unchanged (resolveSendMailbox / the approval queue are not touched).
    const { service, calls } = setup(WorkspaceRole.VIEWER);
    const h = await handlers(service, clientUser());
    await expect(h['compose_email'](composeArgs('draft'))).resolves.toBeDefined();
    expect(calls['composeEmail']).toBe(1);
  });

  // EO-MCP-CLEANER-FLOOR-1: the seven MCP cleaner tools do over MCP what REST
  // has refused since PR 238 (@RequireWorkspaceRole(MEMBER) on the cleaner
  // routes). An ACTIVE VIEWER human/PAT must get the same fixed 403 before the
  // tool body runs; a MEMBER keeps the existing path (staging / preview).
  describe('EO-MCP-CLEANER-FLOOR-1 cleaner tools member floor', () => {
    const cleanerCases = [
      ['analyze_inbox', { workspace_id: WS, provider: 'gmail' }, 'analyzeInbox'],
      ['plan_cleanup', { workspace_id: WS, provider: 'gmail', criteria: {} }, 'planCleanup'],
      ['clean_trash', { workspace_id: WS, provider: 'gmail', criteria: {} }, 'stageCleanupRequest'],
      [
        'clean_delete',
        { workspace_id: WS, provider: 'gmail', criteria: {} },
        'stageCleanupRequest',
      ],
      [
        'organize_messages',
        { workspace_id: WS, provider: 'gmail', criteria: {} },
        'stageCleanupRequest',
      ],
      [
        'unsubscribe_sender',
        { workspace_id: WS, provider: 'gmail', sender_group: ['deals@example.test'] },
        'stageCleanupRequest',
      ],
      ['undo_batch', { workspace_id: WS, provider: 'gmail', batch_id: 'batch-1' }, 'undoBatch'],
    ] as const;

    it.each(cleanerCases)(
      'a VIEWER human calling %s is refused with the fixed 403 before the body',
      async (tool, args, bodyCall) => {
        const { service, calls } = setup(WorkspaceRole.VIEWER);
        const h = await handlers(service, humanUser(`viewer-${tool}`));
        await expect(h[tool](args)).rejects.toMatchObject({
          status: 403,
          message: WORKSPACE_ROLE_FLOOR_MESSAGE,
        });
        expect(calls[bodyCall]).toBeUndefined();
      },
    );

    // EO-MCP-FLOOR-TESTS-1: the PAT refusal is proven PER TOOL, not just for
    // clean_delete: every one of the seven names in the typed cleanerCases list
    // above must refuse a VIEWER's PAT (cleaner:run passes the scope fence, the
    // MEMBER floor does not) with zero calls reaching the connectedAccounts
    // fake. Removing a name from MCP_MAIL_MUTATING_TOOLS drops its refusal and
    // fails exactly that case.
    it.each(cleanerCases)(
      'a VIEWER PAT calling %s is refused (scopes pass, the role floor does not)',
      async (tool, args, bodyCall) => {
        const { service, calls } = setup(WorkspaceRole.VIEWER);
        const viewerPat = patUser(`viewer-cleaner-pat-${tool}`) as User & {
          __patAuth: { scopes: string[] };
        };
        viewerPat.__patAuth.scopes = [...viewerPat.__patAuth.scopes, 'cleaner:run'];
        const h = await handlers(service, viewerPat);
        await expect(h[tool](args)).rejects.toMatchObject({
          status: 403,
          message: WORKSPACE_ROLE_FLOOR_MESSAGE,
        });
        expect(calls[bodyCall]).toBeUndefined();
      },
    );

    it.each(cleanerCases)(
      'a MEMBER human calling %s still reaches the tool body',
      async (tool, args, bodyCall) => {
        const { service, calls } = setup(WorkspaceRole.MEMBER);
        const h = await handlers(service, humanUser(`member-${tool}`));
        await expect(h[tool](args)).resolves.toBeDefined();
        expect(calls[bodyCall]).toBe(1);
      },
    );

    it('an agent-originated plan_cleanup still reaches the tool body (agent path kept)', async () => {
      const { service, calls } = setup(WorkspaceRole.VIEWER);
      const h = await handlers(service, clientUser());
      await expect(
        h['plan_cleanup']({ workspace_id: WS, provider: 'gmail', criteria: {} }),
      ).resolves.toBeDefined();
      expect(calls['planCleanup']).toBe(1);
    });
  });

  // EO-WRITEGATE-FIX-1 EW-3: the three MCP calendar event tools were missing
  // from MCP_MAIL_MUTATING_TOOLS, so a VIEWER human/PAT reached them over MCP
  // while REST (POST/PATCH/DELETE events, EO-VIEWER-WRITE-FIX-1 F-2) refused:
  // with approved=true the body writes the calendar backend directly. Same
  // MEMBER floor now, same fixed 403; the agent NOTICE-draft staging path is
  // untouched.
  describe('EO-WRITEGATE-FIX-1 EW-3 calendar event tools member floor', () => {
    const eventFields = {
      workspace_id: WS,
      mailbox_id: 'mb-1',
      calendar_id: 'cal-1',
      summary: 'floor probe',
      start: '2026-12-20T10:00:00Z',
      end: '2026-12-20T11:00:00Z',
      approved: true,
    };
    const eventCases = [
      ['create_event', eventFields, 'createEvent'],
      ['update_event', { ...eventFields, event_id: 'evt-1' }, 'updateEvent'],
      [
        'cancel_event',
        {
          workspace_id: WS,
          mailbox_id: 'mb-1',
          calendar_id: 'cal-1',
          event_id: 'evt-1',
          approved: true,
        },
        'deleteEvent',
      ],
    ] as const;

    it.each(eventCases)(
      'a VIEWER human calling %s is refused with the fixed 403 before the body',
      async (tool, args, bodyCall) => {
        const { service, calls } = setup(WorkspaceRole.VIEWER);
        const h = await handlers(service, humanUser(`viewer-${tool}`));
        await expect(h[tool](args)).rejects.toMatchObject({
          status: 403,
          message: WORKSPACE_ROLE_FLOOR_MESSAGE,
        });
        expect(calls[bodyCall]).toBeUndefined();
        expect(calls['calendarBackend']).toBeUndefined();
      },
    );

    it.each(eventCases)(
      'a VIEWER PAT calling %s is refused (scopes pass, the role floor does not)',
      async (tool, args, bodyCall) => {
        const { service, calls } = setup(WorkspaceRole.VIEWER);
        const h = await handlers(service, patUser(`viewer-event-pat-${tool}`));
        await expect(h[tool](args)).rejects.toMatchObject({
          status: 403,
          message: WORKSPACE_ROLE_FLOOR_MESSAGE,
        });
        expect(calls[bodyCall]).toBeUndefined();
        expect(calls['calendarBackend']).toBeUndefined();
      },
    );

    it.each(eventCases)(
      'a MEMBER human calling %s still reaches the tool body',
      async (tool, args, bodyCall) => {
        const { service, calls } = setup(WorkspaceRole.MEMBER);
        const h = await handlers(service, humanUser(`member-${tool}`));
        await expect(h[tool](args)).resolves.toBeDefined();
        expect(calls[bodyCall]).toBe(1);
      },
    );

    it('an agent-originated create_event still stages the NOTICE draft (agent path kept)', async () => {
      const { service, calls } = setup(WorkspaceRole.VIEWER);
      const h = await handlers(service, clientUser());
      const { approved: _approved, ...draftArgs } = eventFields;
      await expect(h['create_event'](draftArgs)).resolves.toBeDefined();
      expect(calls['stageCalendarAction']).toBe(1);
      expect(calls['createEvent']).toBeUndefined();
    });
  });
});
