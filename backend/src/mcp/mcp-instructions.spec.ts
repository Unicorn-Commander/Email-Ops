import { User } from '@prisma/client';
import { McpService } from './mcp.service';

/**
 * EO-MCP-INSTRUCTIONS-1: the MCP server's initialize instructions are
 * customer-facing copy (a new customer's own AI reads them on connect), so the
 * text must be the audit draft verbatim — no internal engine names, no jargon.
 *
 * This spec holds the audit draft (launch seat CLFT-1217A-295 item 4) verbatim
 * and runs a REAL initialize handshake over the SDK's in-memory transport
 * (real McpServer, real Client, no mock), asserting initialize returns the
 * draft exactly (string compare). Every tool the text names exists in
 * mcp.service.ts on main, so no tool-name substitution was needed.
 *
 * Fictional data only (example.test). No network, no database.
 */

// The audit draft, verbatim.
const AUDIT_INSTRUCTIONS = `Email-Ops is the home for this workspace's business mailboxes, threads and calendars, and for the approval inbox where agent-written mail waits for a person. Start with list_my_workspaces, then list_connected_accounts, then list_threads or search_mail. Write with compose_email and mode=draft: the message lands in the approval inbox (list_agent_inbox) and a person approves it before it leaves. Cleanup tools stage a request for approval; they do not delete on their own. Calendars: list_calendars, list_events, find_free_time, create_event. Stays with a person: linking Google or Microsoft accounts, approving outbound mail, DNS changes for a mail domain, creating API tokens. Neighbours: people live in Contact-Ops, customer relationships in Customer-Ops, meeting follow-ups come from Meeting-Ops.`;

const USER = { id: 'user-1', keycloakId: 'kc-1', email: 'owner@example.test' } as unknown as User;

function buildService(): McpService {
  return new McpService(
    {} as never, // membership
    {} as never, // email
    {} as never, // connectedAccounts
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
    {} as never, // calendar
  );
}

describe('MCP initialize instructions (EO-MCP-INSTRUCTIONS-1)', () => {
  it('initialize returns the audit draft exactly (string compare)', async () => {
    const service = buildService();
    const server = await service.createServerForUser(USER);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Client } = require('@modelcontextprotocol/sdk/client');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'eo-instructions-spec', version: '0.0.0' });
    try {
      await client.connect(clientTransport);
      expect(client.getInstructions()).toBe(AUDIT_INSTRUCTIONS);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('keeps the mail-domain DNS work on the person (the draft names no engine)', () => {
    for (const internalName of ['James', 'Cleaner Engine', 'Keycloak', 'Postmark', 'JMAP']) {
      expect(AUDIT_INSTRUCTIONS).not.toContain(internalName);
    }
  });
});
