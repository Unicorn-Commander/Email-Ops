import { AgentInboxView, ThreadView } from '../email/email.types';

export interface AgentViewMailboxSummary {
  id: string;
  address: string;
  provider: string;
}

export interface AgentViewAgentSummary {
  id: string;
  name: string;
  handle: string;
  avatarUrl?: string;
  mailbox: AgentViewMailboxSummary | null;
}

export interface AgentMailboxStats {
  /**
   * EO-AGENT-VIEW-UNREAD-UNKNOWN-1: null = the counts read for this mailbox
   * FAILED or returned no row although a mailbox exists (unknown, never a fake
   * 0). undefined = the agent has no mailbox (today's answer). A real 0 stays 0.
   */
  unread?: number | null;
  total?: number | null;
  lastActivityAt?: string | null;
}

export interface AgentMailboxViewResponse {
  agent: AgentViewAgentSummary;
  threads: ThreadView[];
  agentInbox: {
    pending: AgentInboxView[];
    counts: {
      pending: number;
      approved: number;
      rejected: number;
    };
  };
  stats: AgentMailboxStats;
}

export interface AgentMailboxRosterItem {
  agent: AgentViewAgentSummary;
  mailbox: {
    address: string | null;
    /** null = the mailbox's counts read FAILED or has no row (unknown, not 0). */
    unread: number | null;
    pending: number;
  };
}

export interface AgentMailboxRosterResponse {
  items: AgentMailboxRosterItem[];
  count: number;
}
