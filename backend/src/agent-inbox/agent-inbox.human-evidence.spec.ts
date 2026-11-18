import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AgentInboxKind, WorkspaceRole } from '@prisma/client';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { isReviewerCredential } from '../auth/credential-identity';
import { MembershipService } from '../common/workspace/membership.service';
import { EmailService } from '../email/email.service';
import { AgentInboxController } from './agent-inbox.controller';

/**
 * EO-3: approval needs POSITIVE human evidence. Real JwtStrategy.validate
 * tags the resolved user; the controller must refuse anything that is not a
 * person's verified realm token or a local session, even when the resolved
 * user holds reviewer membership. Fictional people and hosts only.
 */
const WS = '0190a000-7e57-7000-8000-00000000e003';
const ISSUER = 'https://sso.example.com/realms/eo';
const exp = () => Math.floor(Date.now() / 1000) + 600;

const reviewer = {
  id: 'local-user-3',
  email: 'grace@example.com',
  username: 'grace',
  keycloakId: 'kc-sub-grace',
  isActive: true,
};

function harness() {
  const config = new ConfigService({
    JWT_SECRET: 'human-evidence-tests-only',
    KEYCLOAK_URL: 'https://sso.example.com',
    KEYCLOAK_REALM: 'eo',
  });
  const strategy = new JwtStrategy(config, {
    validateJwtPayload: jest.fn().mockResolvedValue({ ...reviewer }),
  } as any);
  const email = {
    peekAgentInboxKind: jest.fn().mockResolvedValue(AgentInboxKind.NOTICE),
    approveAgentInboxItem: jest.fn().mockResolvedValue({ inbox: { state: 'approved' } }),
    rejectAgentInboxItem: jest.fn().mockResolvedValue({ inbox: { state: 'rejected' } }),
    bulkApproveAgentInboxItems: jest.fn(),
    approveSendKit: jest.fn(),
  };
  const membership = {
    assertCanReviewInbox: jest.fn().mockResolvedValue(WS),
  };
  const ctrl = new AgentInboxController(
    email as unknown as EmailService,
    membership as unknown as MembershipService,
  );
  return { strategy, email, ctrl };
}

describe('EO-3 approval needs positive human evidence', () => {
  const saved = process.env.UC_ENTITLEMENT_MODE;
  beforeAll(() => {
    process.env.UC_ENTITLEMENT_MODE = 'open';
  });
  afterAll(() => {
    process.env.UC_ENTITLEMENT_MODE = saved;
  });

  it('1. a client-credentials token with reviewer membership cannot approve, reject, bulk-approve or approve a send kit', async () => {
    const { strategy, ctrl, email } = harness();
    const user = await strategy.validate({
      iss: ISSUER,
      aud: 'email-ops',
      exp: exp(),
      sub: 'svc-sub',
      client_id: 'robot-app',
      azp: 'robot-app',
    });
    await expect(ctrl.approve(WS, user, 'item-1', {})).rejects.toThrow(
      "approvals need a person's sign-in",
    );
    await expect(ctrl.reject(WS, user, 'item-1', {})).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      ctrl.bulkApprove(WS, user, { item_ids: ['item-1'] }, WorkspaceRole.MEMBER),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      ctrl.approveSendKitProposal(WS, user, 'kit-1', { template_sha256: 'a'.repeat(64) }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(email.approveAgentInboxItem).not.toHaveBeenCalled();
    expect(email.rejectAgentInboxItem).not.toHaveBeenCalled();
    expect(email.bulkApproveAgentInboxItems).not.toHaveBeenCalled();
    expect(email.approveSendKit).not.toHaveBeenCalled();
  });

  it('2. an azp-only token (no email, not a service-account name) cannot approve, and withdraw stays refused', async () => {
    const { strategy, ctrl, email } = harness();
    const user = await strategy.validate({
      iss: ISSUER,
      aud: 'email-ops',
      exp: exp(),
      sub: 'odd-sub',
      azp: 'email-ops-web',
      preferred_username: 'grace',
    });
    await expect(ctrl.approve(WS, user, 'item-1', {})).rejects.toThrow(
      "approvals need a person's sign-in",
    );
    expect(email.approveAgentInboxItem).not.toHaveBeenCalled();
    // withdraw is for the staging application only: this credential is a reviewer-class one.
    expect(isReviewerCredential(user)).toBe(true);
  });

  it("3. a person's verified realm token with reviewer membership approves", async () => {
    const { strategy, ctrl, email } = harness();
    const user = await strategy.validate({
      iss: ISSUER,
      aud: 'email-ops',
      exp: exp(),
      sub: 'kc-sub-grace',
      email: 'grace@example.com',
      email_verified: true,
      azp: 'email-ops-web',
    });
    await expect(ctrl.approve(WS, user, 'item-1', {})).resolves.toBeTruthy();
    expect(email.approveAgentInboxItem).toHaveBeenCalledTimes(1);
  });

  it('4. a local session JWT reviewer approves', async () => {
    const { strategy, ctrl, email } = harness();
    const user = await strategy.validate({ sub: reviewer.id, exp: exp() });
    await expect(ctrl.approve(WS, user, 'item-1', {})).resolves.toBeTruthy();
    await expect(ctrl.reject(WS, user, 'item-1', {})).resolves.toBeTruthy();
    expect(email.approveAgentInboxItem).toHaveBeenCalledTimes(1);
  });
});
