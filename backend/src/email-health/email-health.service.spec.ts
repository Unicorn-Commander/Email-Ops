import { AgentAutonomyLevel, EmailMessageStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { EmailHealthService, isHealthOperator } from './email-health.service';

/**
 * EmailHealthService unit tests: the health/setup report over a mocked workspace
 * tx + a fake engine. Covers the overall-status rollup (ok/attention/degraded),
 * the engine + default-mailbox + stale-queue + failed-sends + agents-without-
 * mailbox checks, and the setup counts (autonomous agents).
 */
describe('EmailHealthService', () => {
  it('hides federation startup errors in the health detail', () => {
    const sentinel = 'federation-secret.example.com';
    const service = Object.create(EmailHealthService.prototype) as EmailHealthService;
    const warn = jest.fn();
    (service as any).logger = { warn };
    (service as any).federationPrincipals = {
      getStatus: () => ({ checked: true, error: sentinel }),
    };
    const detail = (service as any).federationCheck(false).detail as string;
    const ref = detail.match(
      /^The startup check could not run\. Federation health is UNKNOWN\. \(ref ([0-9a-f]{8})\)$/,
    )?.[1];
    expect(ref).toBeDefined();
    expect(warn.mock.calls[0][0]).toContain(ref);
    expect(warn.mock.calls[0][0]).toContain(sentinel);
    expect(detail).not.toContain(sentinel);
  });
  const WS = '0190a000-7e57-7000-8000-00000000e001';
  const UID = 'uc-uid';

  /** The tx of the most recent make(), so a test can inspect the queries the report ran. */
  let lastEmailMessage: { count: jest.Mock; findFirst: jest.Mock };
  let lastInbound: { count: jest.Mock };

  function make(opts: {
    engineConfigured: boolean;
    mailboxes: Array<{ emailAddress: string; isDefault: boolean }>;
    agents: Array<{ autonomyLevel: AgentAutonomyLevel; mailboxAccountId: string | null }>;
    pending: Array<{ createdAt: Date }>;
    failed7d: number;
    /** Count of UNKNOWN_OUTCOME sends in the window (a subset of failed7d). */
    unknown7d?: number;
    /** createdAt of the oldest UNKNOWN_OUTCOME send in the window. */
    oldestUnknownAt?: Date | null;
    /** EO-168-G-2: inbound messages finished as failed (failedAt) in the last 24 h. */
    inboundFailed24h?: number;
  }) {
    const count = jest.fn(({ where }: { where: { status: unknown } }) =>
      Promise.resolve(
        where.status === EmailMessageStatus.UNKNOWN_OUTCOME ? (opts.unknown7d ?? 0) : opts.failed7d,
      ),
    );
    const inboundCount = jest.fn().mockResolvedValue(opts.inboundFailed24h ?? 0);
    const tx = {
      mailboxAccount: { findMany: jest.fn().mockResolvedValue(opts.mailboxes) },
      agent: { findMany: jest.fn().mockResolvedValue(opts.agents) },
      agentInboxItem: { findMany: jest.fn().mockResolvedValue(opts.pending) },
      inboundProcessedMessage: { count: inboundCount },
      emailMessage: {
        count,
        findFirst: jest
          .fn()
          .mockResolvedValue(opts.oldestUnknownAt ? { createdAt: opts.oldestUnknownAt } : null),
      },
    };
    lastEmailMessage = tx.emailMessage;
    lastInbound = tx.inboundProcessedMessage;
    const prisma = {
      withWorkspace: jest.fn((_ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
        fn(tx),
      ),
    } as unknown as PrismaService;
    const stalwart = { isConfigured: () => opts.engineConfigured } as unknown as StalwartPort;
    // FederationPrincipalCheck is process-level; these specs assert the
    // workspace-scoped signals, so a stub that reports "not yet checked" keeps
    // them focused. Its own behaviour is covered in federation-principal.check.spec.ts.
    const federationPrincipals = {
      getStatus: () => ({
        checked: true,
        checkedAt: '2026-08-11T00:00:00.000Z',
        actors: [],
        requiredPairs: [],
        missingRequired: [],
        unlistedActorRows: [],
        absentOptional: [],
        error: null,
      }),
    } as any;
    return new EmailHealthService(prisma, stalwart, federationPrincipals);
  }

  const check = (
    r: { checks: Array<{ key: string; status: string; detail: string }> },
    key: string,
  ) => r.checks.find((c) => c.key === key);

  it('reports OK when the engine is configured, a default mailbox exists, queue empty, no failures', async () => {
    const svc = make({
      engineConfigured: true,
      mailboxes: [{ emailAddress: 'desk@magicunicorn.tech', isDefault: true }],
      agents: [{ autonomyLevel: AgentAutonomyLevel.L1_APPROVE_TO_SEND, mailboxAccountId: 'mb1' }],
      pending: [],
      failed7d: 0,
    });
    const r = await svc.getReport(WS, UID);
    expect(r.status).toBe('ok');
    expect(r.setup).toMatchObject({
      engine_configured: true,
      default_mailbox: 'desk@magicunicorn.tech',
      mailbox_count: 1,
      agent_count: 1,
      autonomous_agents: 0,
    });
    expect(r.queue.pending_approvals).toBe(0);
    expect(check(r, 'engine')?.status).toBe('ok');
    expect(typeof r.generated_at).toBe('string');
  });

  it('reports DEGRADED when the mail engine is not configured', async () => {
    const svc = make({
      engineConfigured: false,
      mailboxes: [{ emailAddress: 'desk@x.dev', isDefault: true }],
      agents: [],
      pending: [],
      failed7d: 0,
    });
    const r = await svc.getReport(WS, UID);
    expect(r.status).toBe('degraded');
    expect(check(r, 'engine')?.status).toBe('fail');
  });

  it('warns (ATTENTION) when the oldest pending approval is stale (> 24h)', async () => {
    const svc = make({
      engineConfigured: true,
      mailboxes: [{ emailAddress: 'desk@x.dev', isDefault: true }],
      agents: [],
      pending: [{ createdAt: new Date(Date.now() - 50 * 3_600_000) }],
      failed7d: 0,
    });
    const r = await svc.getReport(WS, UID);
    expect(r.status).toBe('attention');
    expect(r.queue.pending_approvals).toBe(1);
    expect(r.queue.oldest_pending_age_hours).toBeGreaterThan(24);
    expect(check(r, 'pending_queue')?.status).toBe('warn');
  });

  it('counts L2 (autonomous) agents and warns on agents without a mailbox + recent failures', async () => {
    const svc = make({
      engineConfigured: true,
      mailboxes: [{ emailAddress: 'desk@x.dev', isDefault: true }],
      agents: [
        { autonomyLevel: AgentAutonomyLevel.L2_AUTONOMOUS_AUDIT, mailboxAccountId: null },
        { autonomyLevel: AgentAutonomyLevel.L2_AUTONOMOUS_AUDIT, mailboxAccountId: 'mb1' },
      ],
      pending: [],
      failed7d: 2,
    });
    const r = await svc.getReport(WS, UID);
    expect(r.setup.autonomous_agents).toBe(2);
    expect(check(r, 'agents_without_mailbox')?.status).toBe('warn');
    expect(check(r, 'failed_sends')?.status).toBe('warn');
    expect(r.queue.failed_sends_7d).toBe(2);
    expect(r.status).toBe('attention');
  });

  it('counts unknown_outcome sends as failed: N unknown items make the report non-green with count N', async () => {
    const N = 64;
    const oldestAgeHours = 100;
    const svc = make({
      engineConfigured: true,
      mailboxes: [{ emailAddress: 'desk@example.com', isDefault: true }],
      agents: [],
      pending: [],
      failed7d: N,
      unknown7d: N,
      oldestUnknownAt: new Date(Date.now() - oldestAgeHours * 3_600_000),
    });
    const r = await svc.getReport(WS, UID);
    expect(r.status).toBe('attention');
    expect(r.queue.failed_sends_7d).toBe(N);
    expect(r.queue.unknown_outcome_7d).toBe(N);
    expect(r.queue.oldest_unknown_outcome_age_hours).toBeCloseTo(oldestAgeHours, 0);
    expect(check(r, 'failed_sends')?.status).toBe('warn');
    expect(check(r, 'failed_sends')?.detail).toContain(`${N} of them unknown outcome`);
    expect(check(r, 'failed_sends')?.detail).not.toBe('No failed sends in the last 7 days.');
  });

  it('counts FAILED + BOUNCED + UNKNOWN_OUTCOME as failed, never REJECTED or WITHDRAWN', async () => {
    const svc = make({
      engineConfigured: true,
      mailboxes: [{ emailAddress: 'desk@example.com', isDefault: true }],
      agents: [],
      pending: [],
      failed7d: 0,
    });
    const r = await svc.getReport(WS, UID);
    const failedWhere = lastEmailMessage.count.mock.calls[0][0].where;
    expect(failedWhere.status.in).toEqual([
      EmailMessageStatus.FAILED,
      EmailMessageStatus.BOUNCED,
      EmailMessageStatus.UNKNOWN_OUTCOME,
    ]);
    expect(failedWhere.status.in).not.toContain(EmailMessageStatus.REJECTED);
    expect(failedWhere.status.in).not.toContain(EmailMessageStatus.WITHDRAWN);
    expect(r.queue.unknown_outcome_7d).toBe(0);
    expect(r.queue.oldest_unknown_outcome_age_hours).toBeNull();
    expect(check(r, 'failed_sends')?.status).toBe('ok');
  });

  it('flags a missing default mailbox (warn) when mailboxes exist but none is default', async () => {
    const svc = make({
      engineConfigured: true,
      mailboxes: [{ emailAddress: 'desk@x.dev', isDefault: false }],
      agents: [],
      pending: [],
      failed7d: 0,
    });
    const r = await svc.getReport(WS, UID);
    expect(r.setup.default_mailbox).toBeNull();
    expect(check(r, 'default_mailbox')?.status).toBe('warn');
    expect(r.status).toBe('attention');
  });

  // ------------------------------------------------- EO-168-G-2 inbound failedAt

  it('EO-168-G-2: counts inbound messages finished as failed in the last 24 h (warn)', async () => {
    const before = Date.now();
    const svc = make({
      engineConfigured: true,
      mailboxes: [{ emailAddress: 'desk@example.com', isDefault: true }],
      agents: [],
      pending: [],
      failed7d: 0,
      inboundFailed24h: 3,
    });
    const r = await svc.getReport(WS, UID);
    expect(r.queue.inbound_failed_24h).toBe(3);
    expect(check(r, 'inbound_failures')?.status).toBe('warn');
    expect(check(r, 'inbound_failures')?.detail).toContain('3 inbound messages');
    expect(r.status).toBe('attention');
    const where = lastInbound.count.mock.calls[0][0].where;
    expect(where.workspaceId).toBe(WS);
    expect(where.failedAt.gte.getTime()).toBeGreaterThanOrEqual(before - 24 * 3_600_000);
    expect(where.failedAt.gte.getTime()).toBeLessThanOrEqual(Date.now() - 23.9 * 3_600_000);
  });

  it('EO-168-G-2: zero inbound failures in the window is an ok check', async () => {
    const svc = make({
      engineConfigured: true,
      mailboxes: [{ emailAddress: 'desk@example.com', isDefault: true }],
      agents: [],
      pending: [],
      failed7d: 0,
      inboundFailed24h: 0,
    });
    const r = await svc.getReport(WS, UID);
    expect(r.queue.inbound_failed_24h).toBe(0);
    expect(check(r, 'inbound_failures')?.status).toBe('ok');
    expect(r.status).toBe('ok');
  });

  // ------------------------------------------- EO-OPERATOR-HINT-1 env-name wording

  /** A federation status in the "actors allow-listed, no REQUIRED pairs" state —
   *  the one whose operator hint (`Set EMAIL_OPS_FEDERATION_REQUIRED_WORKSPACES.`)
   *  leaked onto the customer dashboard (KIT-385-WALK1). */
  function federationWarnService() {
    const service = Object.create(EmailHealthService.prototype) as EmailHealthService;
    (service as any).logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    (service as any).federationPrincipals = {
      getStatus: () => ({
        checked: true,
        checkedAt: '2026-12-17T00:00:00.000Z',
        actors: ['customer-ops'],
        requiredPairs: [],
        missingRequired: [],
        unlistedActorRows: [],
        absentOptional: [],
        error: null,
      }),
    };
    return service;
  }

  it('EO-OPERATOR-HINT-1: a normal workspace member does not see the env setting name', () => {
    const detail = (federationWarnService() as any).federationCheck(false).detail as string;
    expect(detail).toBe('Mail federation is not set up for this workspace yet.');
    expect(detail).not.toContain('EMAIL_OPS_');
    expect(detail).not.toContain('customer-ops');
  });

  it('EO-OPERATOR-HINT-1: a platform admin still sees the operator setting name', () => {
    const detail = (federationWarnService() as any).federationCheck(true).detail as string;
    expect(detail).toContain('EMAIL_OPS_FEDERATION_REQUIRED_WORKSPACES');
  });

  it('EO-OPERATOR-HINT-1: the same check status for both audiences (wording only)', () => {
    const customer = (federationWarnService() as any).federationCheck(false);
    const operator = (federationWarnService() as any).federationCheck(true);
    expect(customer.status).toBe('warn');
    expect(operator.status).toBe(customer.status);
    expect(customer.key).toBe(operator.key);
  });

  it('EO-OPERATOR-HINT-1: a default getReport (no audience opts) never names an env setting', async () => {
    const svc = make({
      engineConfigured: true,
      mailboxes: [{ emailAddress: 'desk@example.com', isDefault: true }],
      agents: [],
      pending: [],
      failed7d: 0,
    });
    (svc as any).federationPrincipals = {
      getStatus: () => ({
        checked: true,
        checkedAt: '2026-12-17T00:00:00.000Z',
        actors: ['customer-ops'],
        requiredPairs: [],
        missingRequired: [],
        unlistedActorRows: [],
        absentOptional: [],
        error: null,
      }),
    };
    const r = await svc.getReport(WS, UID);
    expect(JSON.stringify(r)).not.toContain('EMAIL_OPS_');
    expect(check(r, 'federation_principals')?.detail).toBe(
      'Mail federation is not set up for this workspace yet.',
    );
  });

  it('EO-OPERATOR-HINT-1: operatorView getReport keeps the operator hint', async () => {
    const svc = make({
      engineConfigured: true,
      mailboxes: [{ emailAddress: 'desk@example.com', isDefault: true }],
      agents: [],
      pending: [],
      failed7d: 0,
    });
    (svc as any).federationPrincipals = {
      getStatus: () => ({
        checked: true,
        checkedAt: '2026-12-17T00:00:00.000Z',
        actors: ['customer-ops'],
        requiredPairs: [],
        missingRequired: [],
        unlistedActorRows: [],
        absentOptional: [],
        error: null,
      }),
    };
    const r = await svc.getReport(WS, UID, { operatorView: true });
    expect(check(r, 'federation_principals')?.detail).toContain(
      'EMAIL_OPS_FEDERATION_REQUIRED_WORKSPACES',
    );
  });

  it('isHealthOperator matches the allow-list emails, case-insensitively, and defaults deny', () => {
    expect(
      isHealthOperator('Aaron@MagicUnicorn.Tech', 'aaron@magicunicorn.tech, ops@example.com'),
    ).toBe(true);
    expect(isHealthOperator('member@example.com', 'aaron@magicunicorn.tech')).toBe(false);
    expect(isHealthOperator('member@example.com', undefined)).toBe(false);
    expect(isHealthOperator(null, 'aaron@magicunicorn.tech')).toBe(false);
  });
});
