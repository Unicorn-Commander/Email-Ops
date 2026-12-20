/**
 * EO-MCP-INSTRUCTIONS-1: the customer-facing copy returned in
 * initialize.result.instructions of the MCP server (/api/v1/mcp).
 *
 * A new customer's own AI reads this text the moment it connects, so it is
 * product copy: no internal engine names (Apache James, Cleaner Engine), no
 * internal codenames. Every tool named here exists in the MCP tool set of the
 * same build. mcp-instructions.spec.ts compares the initialize result to this
 * constant by exact string, so editing the copy without updating that spec
 * (the audit draft) fails CI.
 */
export const MCP_INITIALIZE_INSTRUCTIONS = `Email-Ops is the home for this workspace's business mailboxes, threads and calendars, and for the approval inbox where agent-written mail waits for a person. Start with list_my_workspaces, then list_connected_accounts, then list_threads or search_mail. Write with compose_email and mode=draft: the message lands in the approval inbox (list_agent_inbox) and a person approves it before it leaves. Cleanup tools stage a request for approval; they do not delete on their own. Calendars: list_calendars, list_events, find_free_time, create_event. Stays with a person: linking Google or Microsoft accounts, approving outbound mail, DNS changes for a mail domain, creating API tokens. Neighbours: people live in Contact-Ops, customer relationships in Customer-Ops, meeting follow-ups come from Meeting-Ops.`;
