import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { User, WorkspaceRole } from '@prisma/client';
import { WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { ProvisioningPolicyService } from '../provisioning/provisioning-policy.service';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { MailboxAccountsController } from './mailbox-accounts.controller';
import { MailboxAccountsService } from './mailbox-accounts.service';
import { MailSignaturesService } from './mail-signatures.service';
import { MailContactsService } from './mail-contacts.service';
import { MailVacationService } from './mail-vacation.service';

describe('MailboxAccountsController (device connection)', () => {
  const WS = '0190a000-7e57-7000-8000-00000000c001';

  function user(): User {
    const u: WithWorkspaceClaim = {
      id: 'local-user-1',
      email: 'aaron@example.test',
      username: 'aaron',
      firstName: 'Aaron',
      lastName: 'S',
      avatarUrl: null,
      keycloakId: 'kc-aaron',
      passwordHash: null,
      kcRefreshTokenEnc: null,
      kcRefreshUpdatedAt: null,
      isActive: true,
      lastLoginAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      __ucUid: 'kc-aaron',
      __entitlements: [],
      __workspaceClaim: WS,
    };
    return u as User;
  }

  function make(mailboxesMock: Partial<jest.Mocked<MailboxAccountsService>>) {
    return new MailboxAccountsController(
      mailboxesMock as unknown as MailboxAccountsService,
      {} as ProvisioningPolicyService,
      {} as MailProviderPort,
      {} as MailSignaturesService,
      {} as MailContactsService,
      {} as MailVacationService,
    );
  }

  it('serves mobileconfig with nosniff and a sandbox CSP', async () => {
    const xml = '<plist></plist>';
    const buildOwnAppleMobileconfig = jest
      .fn()
      .mockResolvedValue({ filename: 'mail.mobileconfig', xml });
    const res = { set: jest.fn(), send: jest.fn() } as any;
    await make({ buildOwnAppleMobileconfig }).mobileconfig(WS, user(), 'mb-1', res);
    expect(res.set).toHaveBeenCalledWith(
      expect.objectContaining({
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'",
      }),
    );
    expect(res.send).toHaveBeenCalledWith(xml);
  });

  it('F89b: a mailbox name with quotes/CRLF/non-ASCII yields an RFC 6266-safe Content-Disposition', async () => {
    const xml = '<plist></plist>';
    const dangerous = 'bo"b\r\nX-Injected: evil\nc-dé.mobileconfig';
    const buildOwnAppleMobileconfig = jest.fn().mockResolvedValue({ filename: dangerous, xml });
    const res = { set: jest.fn(), send: jest.fn() } as any;
    await make({ buildOwnAppleMobileconfig }).mobileconfig(WS, user(), 'mb-1', res);

    const cd: string = res.set.mock.calls[0][0]['Content-Disposition'];
    // The header value itself must carry NO raw CR/LF (no injection) and the
    // plain filename fallback must stay inside [A-Za-z0-9._-].
    expect(cd).not.toMatch(/[\r\n]/);
    expect(cd).toMatch(/^attachment; filename="[A-Za-z0-9._-]+"; filename\*=UTF-8''[^"\r\n]*$/);
    const [, fallback, encoded] =
      cd.match(/^attachment; filename="([^"]*)"; filename\*=UTF-8''(.*)$/) ?? [];
    expect(fallback).toBe('bo_b__X-Injected__evil_c-d_.mobileconfig');
    // filename* is the exact name, UTF-8 percent-encoded (RFC 5987 form).
    expect(decodeURIComponent(encoded)).toBe(dangerous);
    expect(encoded).not.toMatch(/["\\\r\n]/);
  });

  it('F89b: a plain ASCII filename still yields a working dual-form header', async () => {
    const xml = '<plist></plist>';
    const buildOwnAppleMobileconfig = jest
      .fn()
      .mockResolvedValue({ filename: 'aaron-fabrikam-email.mobileconfig', xml });
    const res = { set: jest.fn(), send: jest.fn() } as any;
    await make({ buildOwnAppleMobileconfig }).mobileconfig(WS, user(), 'mb-1', res);
    expect(res.set.mock.calls[0][0]['Content-Disposition']).toBe(
      'attachment; filename="aaron-fabrikam-email.mobileconfig"; filename*=UTF-8\'\'aaron-fabrikam-email.mobileconfig',
    );
  });

  it('GET connection delegates with the caller ucUid and returns settings', async () => {
    const getOwnConnectionSettings = jest.fn().mockResolvedValue({
      email: 'aaron@example.test',
      username: 'aaron@example.test',
      imap: { host: 'mail.example.test', port: 993, security: 'ssl' },
      smtp: { host: 'mail.example.test', port: 587, security: 'starttls' },
      jmap: { url: 'https://mail.example.test/jmap' },
      notes: [],
      manual: [],
    });

    const out = await make({ getOwnConnectionSettings }).connection(WS, user(), 'mb-1');

    expect(getOwnConnectionSettings).toHaveBeenCalledWith(WS, 'kc-aaron', 'mb-1');
    expect(out.email).toBe('aaron@example.test');
  });

  it('GET connection maps a missing mailbox to 404', async () => {
    const getOwnConnectionSettings = jest.fn().mockResolvedValue(null);
    await expect(
      make({ getOwnConnectionSettings }).connection(WS, user(), 'missing'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('GET connection preserves owner-scope denial as 403', async () => {
    const getOwnConnectionSettings = jest
      .fn()
      .mockRejectedValue(new ForbiddenException('not owner'));
    await expect(
      make({ getOwnConnectionSettings }).connection(WS, user(), 'mb-2'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('POST app-password reset delegates with the caller ucUid', async () => {
    const resetOwnAppPassword = jest.fn().mockResolvedValue({ password: 'abc-def' });
    const out = await make({ resetOwnAppPassword }).resetAppPassword(WS, user(), 'mb-1');
    expect(resetOwnAppPassword).toHaveBeenCalledWith(WS, 'kc-aaron', 'mb-1');
    expect(out).toEqual({ password: 'abc-def' });
  });

  it('DELETE is owner-only and delegates the scoped reference check', async () => {
    const deleteMailbox = jest.fn().mockResolvedValue({ id: 'mb-1', deleted: true });
    await expect(
      make({ deleteMailbox }).remove(WS, user(), WorkspaceRole.OWNER, 'mb-1'),
    ).resolves.toEqual({
      id: 'mb-1',
      deleted: true,
    });
    expect(deleteMailbox).toHaveBeenCalledWith(WS, 'kc-aaron', 'mb-1');

    await expect(
      make({ deleteMailbox }).remove(WS, user(), WorkspaceRole.ADMIN, 'mb-1'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(deleteMailbox).toHaveBeenCalledTimes(1);
  });
});
