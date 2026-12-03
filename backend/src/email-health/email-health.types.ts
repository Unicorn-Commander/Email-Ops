/**
 * Email-Ops health + setup report (the "email steward" surface).
 *
 * A workspace-scoped read of "is email healthy and how is it set up?" — the mail
 * engine, the deliverable mailboxes, the approval queue, recent send failures,
 * and the registered agent fleet. Surfaced to a human (a UI panel) AND to a
 * Mail-Ops steward agent (an MCP tool), so the agent has knowledge of the current
 * setup and can run health checks. snake_case wire shape.
 */

export type HealthLevel = 'ok' | 'warn' | 'fail';

/** One health signal. */
export interface EmailHealthCheck {
  key: string;
  label: string;
  status: HealthLevel;
  detail: string;
}

export interface EmailHealthReport {
  /** Overall: degraded if any check fails, attention if any warns, else ok. */
  status: 'ok' | 'attention' | 'degraded';
  checks: EmailHealthCheck[];
  setup: {
    engine_configured: boolean;
    default_mailbox: string | null;
    mailbox_count: number;
    /** Active registered agents. */
    agent_count: number;
    /** Active L2 agents (may send without per-message approval). */
    autonomous_agents: number;
  };
  queue: {
    pending_approvals: number;
    oldest_pending_age_hours: number | null;
    /**
     * Non-delivered terminal sends in the last 7 days: FAILED + BOUNCED +
     * UNKNOWN_OUTCOME. Includes unknown_outcome (a send whose provider result was
     * never confirmed), so a silent outage cannot read as "no failed sends".
     */
    failed_sends_7d: number;
    /** Sends in the last 7 days whose outcome is unknown (message_status unknown_outcome). Subset of failed_sends_7d. */
    unknown_outcome_7d: number;
    /** Age in hours of the oldest unknown_outcome send in the last 7 days; null when there are none. */
    oldest_unknown_outcome_age_hours: number | null;
    /**
     * EO-168-G-2: inbound messages the watcher finished as failed (failedAt set,
     * the rules/reply retries gave up at its attempt cap) in the last 24 hours.
     * Count only - no message content, ids, or addresses.
     */
    inbound_failed_24h: number;
  };
  generated_at: string;
}
