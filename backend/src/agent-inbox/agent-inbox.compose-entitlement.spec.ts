import { ForbiddenException } from '@nestjs/common';
import { AgentInboxKind, User } from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';
import { EmailService } from '../email/email.service';
import { WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { clearEffectiveEntitlementsCacheForTests } from '../connected-accounts/entitlement-resolver';
import { EmailOpsTools } from '../mcp/mcp.tools';
import { AgentInboxController } from './agent-inbox.controller';

/**
 * AUD-EO-4: the compose / approve-send gates read the verified Ops-Center org
 * entitlement (resolveEffectiveEntitlements), not only the token's claim.
 *  - token claim says email-ops, the org snapshot says not      -> 403
 *  - token carries NO entitlements claim, the org is entitled   -> allowed
 * The Ops-Center lookup is mocked at the client seam (no network).
 */
const orgLookup = jest.fn();
jest.mock('../auth/org-entitlements.client', () => ({
  ...jest.requireActual('../auth/org-entitlements.client'),
  resolveOrgEntitlement: (...args: unknown[]) => orgLookup(...args),
}));

describe('compose/approve gates use the resolved org entitlements (AUD-EO-4)', () => {
  const WS = '0190a000-7e57-7000-8000-00000000e401';
  const ENV = {
    UC_ENTITLEMENT_MODE: 'enforce',
    EMAIL_OPS_ENTITLEMENTS_ENABLED: 'true',
    UC_ENTITLEMENTS_URL: 'https://ops.example.com/api/v1/entitlements',
  };
  const saved: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const [k, v] of Object.entries(ENV)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });
  afterAll(() => {
    for (const k of Object.keys(ENV)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  beforeEach(() => {
    clearEffectiveEntitlementsCacheForTests();
    orgLookup.mockReset();
  });

  const org = (entitlements: string[]) => ({
    orgId: 'org-harbor',
    orgName: 'Harbor Example',
    tier: 'team',
    role: 'owner',
    entitlements,
    allowed: entitlements.includes('email_ops_access'),
    entitled: entitlements.includes('email_ops_access'),
  });

  function person(claim: string[] | undefined): User {
    const u = {
      id: 'local-river',
      email: 'river.stone@example.com',
      keycloakId: 'kc-river',
      __ucUid: 'kc-river',
      __workspaceClaim: WS,
      __entitlementBearer: 'fixture-bearer',
      __humanSession: true,
      ...(claim ? { __entitlements: claim } : {}),
    } as unknown as WithWorkspaceClaim;
    return u as unknown as User;
  }

  function controller(approveAgentInboxItem: jest.Mock) {
    return new AgentInboxController(
      {
        peekAgentInboxKind: jest.fn().mockResolvedValue(AgentInboxKind.EMAIL),
        approveAgentInboxItem,
      } as unknown as EmailService,
      { assertCanReviewInbox: jest.fn().mockResolvedValue(WS) } as unknown as MembershipService,
    );
  }

  function tools(email: Record<string, jest.Mock>) {
    const membership = {
      resolveAndAuthorize: jest.fn().mockResolvedValue(WS),
      assertCanReviewInbox: jest.fn().mockResolvedValue(WS),
      resolveWithRole: jest.fn().mockResolvedValue({ workspaceId: WS, role: 'OWNER' }),
    };
    const blank = {} as never;
    return new EmailOpsTools(
      membership as unknown as MembershipService,
      email as unknown as EmailService,
      blank, blank, blank, blank, blank, blank, blank, blank,
    );
  }

  describe('REST approve', () => {
    it('claim says entitled, org says not -> 403 and nothing sends', async () => {
      orgLookup.mockResolvedValue(org(['calendar_access']));
      const approve = jest.fn();
      await expect(
        controller(approve).approve(WS, person(['email-ops']), 'item-1', {}),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(approve).not.toHaveBeenCalled();
    });

    it('no claim on the token, org entitled -> approve goes through', async () => {
      orgLookup.mockResolvedValue(org(['email_ops_access']));
      const approve = jest.fn().mockResolvedValue({ inbox: { state: 'approved' } });
      await expect(
        controller(approve).approve(WS, person(undefined), 'item-1', {}),
      ).resolves.toMatchObject({ inbox: { state: 'approved' } });
      expect(approve).toHaveBeenCalled();
    });
  });

  describe('MCP compose_email', () => {
    const args = {
      workspace_id: WS,
      to_address: 'lee@example.com',
      subject: 'Hello',
      body: 'Body',
      mode: 'draft' as const,
      external_source: 'email-ops-mcp',
      external_ref: 'ref-1',
    };

    it('claim says entitled, org says not -> 403', async () => {
      orgLookup.mockResolvedValue(org(['calendar_access']));
      const composeEmail = jest.fn();
      await expect(
        tools({ composeEmail }).composeEmail(person(['email-ops']), args),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(composeEmail).not.toHaveBeenCalled();
    });

    it('no claim on the token, org entitled -> draft is staged', async () => {
      orgLookup.mockResolvedValue(org(['email_ops_access']));
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm1', mode: 'draft' });
      await tools({ composeEmail }).composeEmail(person(undefined), args);
      expect(composeEmail).toHaveBeenCalled();
    });
  });

  describe('MCP approve_agent_inbox_item', () => {
    it('claim says entitled, org says not -> 403', async () => {
      orgLookup.mockResolvedValue(org(['calendar_access']));
      const approveAgentInboxItem = jest.fn();
      const t = tools({
        peekAgentInboxKind: jest.fn().mockResolvedValue(AgentInboxKind.EMAIL),
        approveAgentInboxItem,
      });
      await expect(
        t.approveAgentInboxItem(person(['email-ops']), { workspace_id: WS, item_id: 'item-1' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(approveAgentInboxItem).not.toHaveBeenCalled();
    });

    it('no claim on the token, org entitled -> approved', async () => {
      orgLookup.mockResolvedValue(org(['email_ops_access']));
      const approveAgentInboxItem = jest.fn().mockResolvedValue({ inbox: {} });
      const t = tools({
        peekAgentInboxKind: jest.fn().mockResolvedValue(AgentInboxKind.EMAIL),
        approveAgentInboxItem,
      });
      await expect(
        t.approveAgentInboxItem(person(undefined), { workspace_id: WS, item_id: 'item-1' }),
      ).resolves.toMatchObject({ ok: true });
    });
  });
});
