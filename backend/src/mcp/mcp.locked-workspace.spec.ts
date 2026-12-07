import { ForbiddenException } from '@nestjs/common';
import { User } from '@prisma/client';
import { workspaceInactiveProblem } from '../common/workspace/membership.service';
import { McpService } from './mcp.service';

/**
 * EO-STATE-2: the MCP write seam.
 *
 * A suspended / archived / deleting workspace must refuse a WRITE tool in the
 * MCP dispatch BEFORE the tool body runs, while reads and the stop / preview /
 * draft-lookup tools keep working. The SDK is faked so createServerForUser
 * records each registered handler without a transport; invoking the recorded
 * handler runs the REAL dispatch wrapper (enforceMcpToolScope + the writable
 * gate inside guardToolCall) and the REAL tool body against fake services, so
 * "refused before the body" is proven by the fake email/agents method never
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

const WS_LOCKED = '00000000-0000-4000-8000-00000000000a';
const USER = { id: 'user-1', keycloakId: 'kc-1', email: 'owner@example.test' } as unknown as User;
// A credential-tagged caller: get_agent_inbox_draft fences to the credential
// that staged the draft, so the lookup needs one to reach the service call.
const CLIENT_USER = {
  id: 'user-2',
  keycloakId: 'kc-2',
  email: 'app@example.test',
  __clientId: 'client-fictional',
} as unknown as User;

function setup(
  workspaceStatus: string,
  opts: { tenancyEnabled?: boolean; resolveThrows?: Error } = {},
) {
  const calls: Record<string, number> = {};
  const bump = (k: string) => {
    calls[k] = (calls[k] ?? 0) + 1;
  };
  const tenancyEnabled = opts.tenancyEnabled !== false;

  const membership: any = {
    resolveAndAuthorize: jest.fn(async () => {
      bump('resolveAndAuthorize');
      if (opts.resolveThrows) throw opts.resolveThrows;
      return WS_LOCKED;
    }),
    // The gate: throws the workspace-inactive 403 for a non-active workspace,
    // exactly like the real assertWorkspaceActive (EO-STATE r2-5: the status
    // check is INDEPENDENT of the tenancy flag, so it throws with the flag off
    // too).
    assertWorkspaceActive: jest.fn(async () => {
      bump('assertWorkspaceActive');
      if (workspaceStatus !== 'active') {
        throw new ForbiddenException(workspaceInactiveProblem(WS_LOCKED, workspaceStatus));
      }
    }),
    // The REST half: with tenancy OFF the real assertWorkspaceWritable no-ops.
    // The seam must not use it (EO-STATE r2-5), so it is never called here.
    assertWorkspaceWritable: jest.fn(async () => {
      bump('assertWorkspaceWritable');
      if (tenancyEnabled && workspaceStatus !== 'active') {
        throw new ForbiddenException(workspaceInactiveProblem(WS_LOCKED, workspaceStatus));
      }
    }),
    resolveWithRole: jest.fn(async () => ({ workspaceId: WS_LOCKED, role: 'OWNER' })),
  };

  const email: any = {
    composeEmail: jest.fn(async () => {
      bump('composeEmail');
      return { id: 'msg-1', status: 'sent' };
    }),
    createMailboxFolder: jest.fn(async () => {
      bump('createMailboxFolder');
      return { id: 'folder-1' };
    }),
    approveAgentInboxItem: jest.fn(async () => {
      bump('approveAgentInboxItem');
      return { inbox: {}, message: null };
    }),
    listThreads: jest.fn(async () => {
      bump('listThreads');
      return { threads: [] };
    }),
    listAggregateInbox: jest.fn(async () => {
      bump('listThreads');
      return [];
    }),
    getAgentInboxDraft: jest.fn(async () => {
      bump('getAgentInboxDraft');
      return { state: 'pending', message_status: 'PENDING_APPROVAL' };
    }),
  };
  const agents: any = {
    setPaused: jest.fn(async () => {
      bump('setPaused');
      return { id: 'agent-1', paused: true };
    }),
  };

  const service = new McpService(
    membership,
    email,
    {} as never, // connectedAccounts
    agents,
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
    {} as never, // calendar
  );
  return { service, membership, calls, bump };
}

async function handlers(
  service: McpService,
  user: User = USER,
): Promise<Record<string, (a: any) => Promise<unknown>>> {
  const server: any = await service.createServerForUser(user);
  return server.registered;
}

describe('EO-STATE-2 MCP write seam refuses a locked workspace', () => {
  const WRITE_TOOLS: Array<[string, string, Record<string, unknown>]> = [
    ['compose_email', 'composeEmail', { to_address: 'x@example.test', subject: 's', body: 'b', mode: 'send', external_source: 'a', external_ref: 'r' }],
    ['create_folder', 'createMailboxFolder', { mailbox_id: 'mb-1', name: 'Fictional' }],
    ['approve_agent_inbox_item', 'approveAgentInboxItem', { item_id: 'item-1' }],
  ];

  it.each(WRITE_TOOLS)(
    '%s on a suspended workspace is refused before the tool body runs',
    async (tool, bodyMethod, args) => {
      const { service, membership, calls } = setup('suspended');
      const h = await handlers(service);
      await expect(h[tool]({ ...args, workspace_id: WS_LOCKED })).rejects.toMatchObject({
        response: expect.objectContaining({
          type: expect.stringContaining('/problems/workspace-inactive'),
          status: 403,
          workspace_status: 'suspended',
        }),
      });
      // The gate ran (workspace resolved + status asserted) and the tool body
      // never executed.
      expect(membership.assertWorkspaceActive).toHaveBeenCalledWith(WS_LOCKED);
      expect(calls[bodyMethod]).toBeUndefined();
    },
  );

  it('list_threads (read scope) still runs on a suspended workspace', async () => {
    const { service, membership, calls } = setup('suspended');
    const h = await handlers(service);
    await expect(h['list_threads']({ workspace_id: WS_LOCKED })).resolves.toBeDefined();
    expect(membership.assertWorkspaceActive).not.toHaveBeenCalled();
    expect(calls['listThreads']).toBe(1);
  });

  it('pause_agent (exempt stop tool) still runs on a suspended workspace', async () => {
    const { service, membership, calls } = setup('suspended');
    const h = await handlers(service);
    await expect(
      h['pause_agent']({ workspace_id: WS_LOCKED, agent_id: 'agent-1' }),
    ).resolves.toBeDefined();
    expect(membership.assertWorkspaceActive).not.toHaveBeenCalled();
    expect(calls['setPaused']).toBe(1);
  });

  it('EO-STATE r2-3: get_agent_inbox_draft (a READ) still answers on a locked workspace', async () => {
    const { service, membership, calls } = setup('suspended');
    const h = await handlers(service, CLIENT_USER);
    await expect(
      h['get_agent_inbox_draft']({
        workspace_id: WS_LOCKED,
        external_source: 'fictional-app',
        external_ref: 'ref-1',
      }),
    ).resolves.toBeDefined();
    // The write gate never ran; the lookup body did.
    expect(membership.assertWorkspaceActive).not.toHaveBeenCalled();
    expect(calls['getAgentInboxDraft']).toBe(1);
  });

  it('EO-STATE r2-5: the seam refuses with EMAIL_OPS_TENANCY_ENABLED=false too', async () => {
    // Flag off: the real assertWorkspaceWritable no-ops (the fake above models
    // that). The seam must go through assertWorkspaceActive, which refuses
    // regardless of the flag, exactly like compose / approve.
    const { service, membership, calls } = setup('suspended', { tenancyEnabled: false });
    const h = await handlers(service);
    await expect(
      h['compose_email']({
        to_address: 'x@example.test',
        subject: 's',
        body: 'b',
        mode: 'send',
        external_source: 'a',
        external_ref: 'r',
        workspace_id: WS_LOCKED,
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        type: expect.stringContaining('/problems/workspace-inactive'),
        status: 403,
        workspace_status: 'suspended',
      }),
    });
    expect(membership.assertWorkspaceWritable).not.toHaveBeenCalled();
    expect(calls['composeEmail']).toBeUndefined();
  });

  it('EO-STATE r2-4: an internal (non-HTTP) failure of the seam is redacted (ERR-EO-3)', async () => {
    const secret = new Error('connect ECONNREFUSED db-internal.example.test:5432 secret-token=abc');
    const { service, calls } = setup('active', { resolveThrows: secret });
    const h = await handlers(service);
    await expect(
      h['compose_email']({
        to_address: 'x@example.test',
        subject: 's',
        body: 'b',
        mode: 'send',
        external_source: 'a',
        external_ref: 'r',
        workspace_id: WS_LOCKED,
      }),
    ).rejects.toThrowError('tool_execution_failed');
    expect(calls['composeEmail']).toBeUndefined();
  });

  it('an ACTIVE workspace passes the seam and the write tool body runs', async () => {
    const { service, calls } = setup('active');
    const h = await handlers(service);
    await h['create_folder']({ workspace_id: WS_LOCKED, mailbox_id: 'mb-1', name: 'Fictional' });
    expect(calls['createMailboxFolder']).toBe(1);
  });
});
