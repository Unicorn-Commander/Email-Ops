/**
 * EO-FIRST-RUN-BATCH-1 (E4): the AgentRail status chips render on every page,
 * so their copy must be plain words a paying buyer understands - no internal
 * codenames ("broker token", "read fence"). This module owns that wording so
 * it can be tested without rendering the whole shell.
 */

export type AgentRailTone = 'success' | 'warning' | 'info';

export interface AgentRailRow {
  tone: AgentRailTone;
  title: string;
  body: string;
}

export function agentRailStatusRows(input: {
  linked: boolean;
  providerLabel: string;
  paused: boolean;
}): AgentRailRow[] {
  const { linked, providerLabel, paused } = input;
  return [
    {
      tone: linked ? 'success' : 'warning',
      title: linked ? `${providerLabel} connected` : `${providerLabel} not connected`,
      body: linked
        ? `${providerLabel} is signed in, so Email-Ops can read and analyze it.`
        : `Sign in with ${providerLabel} to let Email-Ops read and analyze it.`,
    },
    {
      tone: 'info',
      title: 'Read-only access on',
      body: 'Dashboard and insights read summary stats only. Nothing on them sends or deletes mail.',
    },
    {
      tone: paused ? 'warning' : 'success',
      title: paused ? 'Agents paused globally' : 'Agent watches, does not act',
      body: paused
        ? 'Autonomous work is stopped until resumed.'
        : 'The agent can log observations and stage items for your review, but it does not make changes on its own.',
    },
  ];
}
