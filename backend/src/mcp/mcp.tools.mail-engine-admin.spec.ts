import { ConflictException, ForbiddenException } from '@nestjs/common';
import { User, WorkspaceRole } from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';
import { withMailboxPrincipalScope } from '../common/mailbox/mailbox-principal';
import { MailDomainService } from '../mail-engine-admin/mail-domain.service';
import { DEFAULT_MAILBOX_QUOTA_BYTES } from '../mail-engine-admin/mail-engine-admin.constants';
import { MailEngineAdminPort } from '../mail-engine-admin/mail-engine-admin.port';
import { MailboxAccountsService } from '../mailbox-accounts/mailbox-accounts.service';
import { EmailOpsTools } from './mcp.tools';

describe('EmailOpsTools mail-engine admin tenancy', () => {
  const user = {
    id: 'user-1',
    __ucUid: 'uc-user-1',
    __workspaceClaim: 'ws-1',
  } as unknown as User;

  const membership = {
    resolveAndAuthorize: jest.fn().mockResolvedValue('ws-1'),
    resolveWithRole: jest
      .fn()
      .mockResolvedValue({ workspaceId: 'ws-1', role: WorkspaceRole.OWNER }),
  } as unknown as MembershipService;

  const admin = {
    isConfigured: jest.fn().mockReturnValue(true),
    listDomains: jest
      .fn()
      .mockResolvedValue([{ domain: 'owned.test' }, { domain: 'foreign.test' }]),
    listAccounts: jest
      .fn()
      .mockResolvedValue([{ address: 'alice@owned.test' }, { address: 'mallory@foreign.test' }]),
    ensureDomain: jest.fn().mockResolvedValue({ provisioned: true, reason: null }),
    removeDomain: jest.fn().mockResolvedValue({ provisioned: true, reason: null }),
    setQuota: jest.fn().mockResolvedValue({ provisioned: true, reason: null }),
    removeAccount: jest.fn().mockResolvedValue({ provisioned: true, reason: null }),
  } as unknown as MailEngineAdminPort;

  const binding = {
    id: 'domain-1',
    workspaceId: 'ws-1',
    domain: 'owned.test',
    verified: false,
    verificationToken: null,
    verificationRequestedAt: null,
    verifiedAt: null,
    lastVerificationCheckAt: null,
    lastVerificationError: null,
    createdAt: new Date('2026-07-17T12:00:00.000Z'),
    updatedAt: new Date('2026-07-17T12:00:00.000Z'),
  };

  const mailDomains = {
    bindDomain: jest.fn().mockResolvedValue(binding),
    listDomains: jest.fn().mockResolvedValue([binding]),
    assertWorkspaceOwnsDomain: jest.fn().mockResolvedValue(binding),
    assertDomainUnused: jest.fn().mockResolvedValue(binding),
    deleteDomainClaim: jest.fn().mockResolvedValue(binding),
    getDomainVerification: jest.fn().mockResolvedValue({
      id: 'domain-1',
      domain: 'owned.test',
      verified: false,
      verificationRequestedAt: null,
      verifiedAt: null,
      lastVerificationCheckAt: null,
      lastVerificationError: null,
      recordName: '_emailops-verify.owned.test',
      recordType: 'TXT',
      recordValue: 'emailops-verify=token',
    }),
    domainOf: jest.fn((address: string) =>
      address.slice(address.lastIndexOf('@') + 1).toLowerCase(),
    ),
    canonicalDomain: jest.fn((domain: string) => domain.trim().replace(/\.$/, '').toLowerCase()),
  } as unknown as MailDomainService;

  const mailboxes = {
    listMailboxes: jest.fn(),
  } as unknown as MailboxAccountsService;

  function makeTools(): EmailOpsTools {
    return new EmailOpsTools(
      membership,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      mailboxes,
      {} as never,
      {} as never,
      admin,
      mailDomains,
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    (membership.resolveAndAuthorize as jest.Mock).mockResolvedValue('ws-1');
    (membership.resolveWithRole as jest.Mock).mockResolvedValue({
      workspaceId: 'ws-1',
      role: WorkspaceRole.OWNER,
    });
    (admin.isConfigured as jest.Mock).mockReturnValue(true);
    (admin.listDomains as jest.Mock).mockResolvedValue([
      { domain: 'owned.test' },
      { domain: 'foreign.test' },
    ]);
    (admin.listAccounts as jest.Mock).mockResolvedValue([
      { address: 'alice@owned.test' },
      { address: 'mallory@foreign.test' },
    ]);
    (mailDomains.bindDomain as jest.Mock).mockResolvedValue(binding);
    (mailDomains.listDomains as jest.Mock).mockResolvedValue([binding]);
    (mailDomains.assertWorkspaceOwnsDomain as jest.Mock).mockResolvedValue(binding);
    (mailboxes.listMailboxes as jest.Mock).mockResolvedValue([
      {
        id: 'mailbox-alice',
        email_address: 'alice@owned.test',
        display_name: 'Alice Example',
        provider: 'james',
        owner_kind: 'HUMAN',
        is_default: true,
      },
    ]);
    (mailDomains.assertDomainUnused as jest.Mock).mockResolvedValue(binding);
    (mailDomains.deleteDomainClaim as jest.Mock).mockResolvedValue(binding);
  });

  it('binds ensure_mail_domain before provisioning the canonical domain', async () => {
    (mailDomains.bindDomain as jest.Mock).mockResolvedValue({ ...binding, verified: true });
    await expect(
      makeTools().ensureMailDomain(user, { domain: 'OWNED.test.' }),
    ).resolves.toMatchObject({ status: 'ok' });

    expect(mailDomains.bindDomain).toHaveBeenCalledWith('ws-1', 'uc-user-1', 'OWNED.test.');
    expect(admin.ensureDomain).toHaveBeenCalledWith('owned.test');
    expect((mailDomains.bindDomain as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (admin.ensureDomain as jest.Mock).mock.invocationCallOrder[0],
    );
  });

  it('returns only bound domains and accounts from global engine list responses', async () => {
    await expect(makeTools().listMailDomains(user, {})).resolves.toEqual({
      domains: [
        {
          domain: 'owned.test',
          id: 'domain-1',
          verified: false,
          verifiedAt: null,
          lastVerificationCheckAt: null,
        },
      ],
    });
    await expect(makeTools().listMailAccounts(user, {})).resolves.toEqual({
      accounts: [
        {
          id: 'mailbox-alice',
          address: 'alice@owned.test',
          display_name: 'Alice Example',
          provider: 'james',
          role: 'human',
          is_default: true,
        },
      ],
    });
    expect(mailDomains.listDomains).toHaveBeenCalledWith('ws-1', 'uc-user-1');
    expect(mailboxes.listMailboxes).toHaveBeenCalledWith('ws-1', 'uc-user-1');
  });

  it('filters engine accounts through a scoped PAT mailbox allowlist', async () => {
    (admin.listAccounts as jest.Mock).mockResolvedValue([
      { address: 'alice@owned.test' },
      { address: 'bob@owned.test' },
    ]);

    await withMailboxPrincipalScope(['mailbox-alice'], async () => {
      await expect(makeTools().listMailAccounts(user, {})).resolves.toEqual({
        accounts: [
          {
            id: 'mailbox-alice',
            address: 'alice@owned.test',
            display_name: 'Alice Example',
            provider: 'james',
            role: 'human',
            is_default: true,
          },
        ],
      });
    });
    expect(mailboxes.listMailboxes).toHaveBeenCalledWith('ws-1', 'uc-user-1');
  });

  it('reads one domain verification state, including TXT instructions', async () => {
    await expect(
      makeTools().getMailDomainVerification(user, { domain_id: 'domain-1' }),
    ).resolves.toMatchObject({
      recordName: '_emailops-verify.owned.test',
      recordValue: 'emailops-verify=token',
    });
    expect(mailDomains.getDomainVerification).toHaveBeenCalledWith('ws-1', 'uc-user-1', 'domain-1');
  });

  it.each([
    [
      'remove_mail_domain',
      (tools: EmailOpsTools) => tools.removeMailDomain(user, { domain: 'foreign.test' }),
    ],
    [
      'set_mailbox_quota',
      (tools: EmailOpsTools) => tools.setMailboxQuota(user, { address: 'user@foreign.test' }),
    ],
    [
      'remove_mailbox_engine',
      (tools: EmailOpsTools) => tools.removeMailboxEngine(user, { address: 'user@foreign.test' }),
    ],
  ])('refuses %s for an unbound domain before calling James', async (_name, invoke) => {
    (mailDomains.assertWorkspaceOwnsDomain as jest.Mock).mockRejectedValueOnce(
      new ForbiddenException('domain is not bound'),
    );

    await expect(invoke(makeTools())).rejects.toThrow(ForbiddenException);
    expect(admin.removeDomain).not.toHaveBeenCalled();
    expect(admin.setQuota).not.toHaveBeenCalled();
    expect(admin.removeAccount).not.toHaveBeenCalled();
  });

  it('applies the 5 GiB default quota only when quota_bytes is omitted', async () => {
    await makeTools().setMailboxQuota(user, { address: 'user@owned.test' });
    expect(mailDomains.assertWorkspaceOwnsDomain).toHaveBeenCalledWith(
      'ws-1',
      'uc-user-1',
      'owned.test',
    );
    expect(admin.setQuota).toHaveBeenCalledWith('user@owned.test', DEFAULT_MAILBOX_QUOTA_BYTES);

    await makeTools().setMailboxQuota(user, {
      address: 'user@owned.test',
      quota_bytes: null,
    });
    expect(admin.setQuota).toHaveBeenLastCalledWith('user@owned.test', null);
  });

  it('AUD-EO-6: an unverified binding is NOT added to the shared engine', async () => {
    (mailDomains as unknown as { verificationView: jest.Mock }).verificationView = jest.fn(() => ({
      domain: 'owned.test',
      verified: false,
    }));
    await expect(makeTools().ensureMailDomain(user, { domain: 'owned.test' })).resolves.toEqual({
      status: 'verification_required',
      result: { domain: 'owned.test', verified: false },
    });
    expect(mailDomains.bindDomain).toHaveBeenCalled();
    expect(admin.ensureDomain).not.toHaveBeenCalled();
  });

  it('keeps domain bindings even when James is dormant', async () => {
    (admin.isConfigured as jest.Mock).mockReturnValue(false);
    (mailDomains.bindDomain as jest.Mock).mockResolvedValue({ ...binding, verified: true });

    await expect(makeTools().ensureMailDomain(user, { domain: 'owned.test' })).resolves.toEqual({
      status: 'engine_not_configured',
    });
    expect(mailDomains.bindDomain).toHaveBeenCalled();
    expect(admin.ensureDomain).not.toHaveBeenCalled();
  });

  it('removes the engine domain and then deletes the workspace claim', async () => {
    await expect(
      makeTools().removeMailDomain(user, { domain: 'owned.test' }),
    ).resolves.toMatchObject({ status: 'ok' });

    expect(mailDomains.assertDomainUnused).toHaveBeenCalledWith('ws-1', 'uc-user-1', 'domain-1');
    expect(admin.removeDomain).toHaveBeenCalledWith('owned.test');
    expect(mailDomains.deleteDomainClaim).toHaveBeenCalledWith('ws-1', 'uc-user-1', 'domain-1');
    expect((admin.removeDomain as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (mailDomains.deleteDomainClaim as jest.Mock).mock.invocationCallOrder[0],
    );
  });

  it('does not touch the engine when mailbox use blocks domain removal', async () => {
    (mailDomains.assertDomainUnused as jest.Mock).mockRejectedValueOnce(
      new ConflictException({ blockers: { mailboxes: 1 } }),
    );

    await expect(
      makeTools().removeMailDomain(user, { domain: 'owned.test' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(admin.removeDomain).not.toHaveBeenCalled();
    expect(mailDomains.deleteDomainClaim).not.toHaveBeenCalled();
  });
});
