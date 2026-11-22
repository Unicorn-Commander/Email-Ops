import { ForbiddenException } from '@nestjs/common';
import { AgentInboxKind, User } from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';
import { EmailService } from '../email/email.service';
import { WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { clearEffectiveEntitlementsCacheForTests } from '../connected-accounts/entitlement-resolver';
import { EmailOpsTools } from '../mcp/mcp.tools';
import { AgentInboxController } from './agent-inbox.controller';

/**
 * AUD-EO-4: the compose / approve-send gates read the workspace's STORED org
 * entitlement row (Workspace.entitlementCache), not the token's claim.
 * The principal is a cookie session: no __entitlementBearer, so no lookup.
 *  - token claim says email-ops, the stored row says not        -> 403
 *  - token carries NO entitlements claim, the stored row is entitled -> allowed
 */
const storedRow = jest.fn();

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
    storedRow.mockReset();
  });

  /** The workspace's stored row: mapped to org-harbor, holding `entitlements`. */
  const storeRow = (entitlements: string[]) =>
    storedRow.mockResolvedValue({
      opsCenterOrgId: 'org-harbor',
      entitlementCache: { orgId: 'org-harbor', entitlements, syncedAt: '2026-11-21T00:00:00Z' },
    });

  function person(claim: string[] | undefined): User {
    const u = {
      id: 'local-river',
      email: 'river.stone@example.com',
      keycloakId: 'kc-river',
      __ucUid: 'kc-river',
      __workspaceClaim: WS,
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
      {
        assertCanReviewInbox: jest.fn().mockResolvedValue(WS),
        storedOrgEntitlements: storedRow,
      } as unknown as MembershipService,
    );
  }

  function tools(email: Record<string, jest.Mock>) {
    const membership = {
      resolveAndAuthorize: jest.fn().mockResolvedValue(WS),
      assertCanReviewInbox: jest.fn().mockResolvedValue(WS),
      resolveWithRole: jest.fn().mockResolvedValue({ workspaceId: WS, role: 'OWNER' }),
      storedOrgEntitlements: storedRow,
    };
    const blank = {} as never;
    return new EmailOpsTools(
      membership as unknown as MembershipService,
      email as unknown as EmailService,
      blank,
      blank,
      blank,
      blank,
      blank,
      blank,
      blank,
      blank,
    );
  }

  describe('REST approve', () => {
    it('claim says entitled, org says not -> 403 and nothing sends', async () => {
      storeRow(['calendar_access']);
      const approve = jest.fn();
      await expect(
        controller(approve).approve(WS, person(['email-ops']), 'item-1', {}),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(approve).not.toHaveBeenCalled();
    });

    it('no claim on the token, org entitled -> approve goes through', async () => {
      storeRow(['email_ops_access']);
      const approve = jest.fn().mockResolvedValue({ inbox: { state: 'approved' } });
      await expect(
        controller(approve).approve(WS, person(undefined), 'item-1', {}),
      ).resolves.toMatchObject({ inbox: { state: 'approved' } });
      expect(approve).toHaveBeenCalled();
    });
  });

  describe('REST approve, stored row missing or unreadable', () => {
    it('no stored row: a positive email-ops claim is NOT enough -> 403', async () => {
      storedRow.mockResolvedValue(null);
      const approve = jest.fn();
      await expect(
        controller(approve).approve(WS, person(['email-ops']), 'item-1', {}),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(approve).not.toHaveBeenCalled();
    });

    it('row read throws: a positive email-ops claim is dropped -> 403', async () => {
      storedRow.mockRejectedValue(new Error('fixture database outage'));
      const approve = jest.fn();
      await expect(
        controller(approve).approve(WS, person(['email-ops']), 'item-1', {}),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(approve).not.toHaveBeenCalled();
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
      storeRow(['calendar_access']);
      const composeEmail = jest.fn();
      await expect(
        tools({ composeEmail }).composeEmail(person(['email-ops']), args),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(composeEmail).not.toHaveBeenCalled();
    });

    it('no claim on the token, org entitled -> draft is staged', async () => {
      storeRow(['email_ops_access']);
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm1', mode: 'draft' });
      await tools({ composeEmail }).composeEmail(person(undefined), args);
      expect(composeEmail).toHaveBeenCalled();
    });
  });

  describe('MCP approve_agent_inbox_item', () => {
    it('claim says entitled, org says not -> 403', async () => {
      storeRow(['calendar_access']);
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
      storeRow(['email_ops_access']);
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
