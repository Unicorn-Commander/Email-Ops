import { MailboxOwnerKind, MembershipStatus, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MailEngineAdminPort } from '../mail-engine-admin/mail-engine-admin.port';
import { DeviceConfigService } from './device-config.service';
import { MailboxAccountsService } from './mailbox-accounts.service';

/**
 * updateMailbox(ownerKey) is ADMIN+. A caller holding a membership row under
 * BOTH keys (legacy User.id and keycloakId) must be judged by the keycloakId
 * row, whichever key the auth path passed.
 */
describe('MailboxAccountsService.updateMailbox ownerKey (dual membership rows)', () => {
  const WS = '0190a000-7e57-7000-8000-00000000d002';
  const mailbox = {
    id: 'mb-1',
    workspaceId: WS,
    emailAddress: 'shared@example.com',
    ownerKind: MailboxOwnerKind.SHARED,
    ownerKey: null,
    active: true,
    isDefault: false,
  };

  function make(rows: Record<string, { role: WorkspaceRole; status: MembershipStatus }>) {
    const full = (key: string) =>
      rows[key] ? { ...rows[key], mailboxScope: 'ALL', userKey: key } : null;
    const tx = {
      user: { findFirst: jest.fn().mockResolvedValue({ id: 'legacy-id', keycloakId: 'kc-sub' }) },
      membership: {
        findUnique: jest.fn(async (args: { where: { userKey_workspaceId: { userKey: string } } }) =>
          full(args.where.userKey_workspaceId.userKey),
        ),
        findFirst: jest.fn().mockResolvedValue(full('legacy-id')),
      },
      mailboxAccount: {
        findFirst: jest.fn().mockResolvedValue(mailbox),
        findMany: jest.fn().mockResolvedValue([mailbox]),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          ...mailbox,
          ...data,
        })),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      agentMailbox: { count: jest.fn().mockResolvedValue(0) },
      agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      withWorkspace: jest.fn((_ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
        fn(tx),
      ),
    };
    const service = new MailboxAccountsService(
      prisma as unknown as PrismaService,
      { isConfigured: () => false } as unknown as MailEngineAdminPort,
      {} as DeviceConfigService,
    );
    return { service, tx };
  }

  const member = { role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE };
  const owner = { role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE };

  it.each(['kc-sub', 'legacy-id'])(
    'refuses when the keycloakId row is MEMBER and the legacy row is OWNER (caller key %s)',
    async (passedKey) => {
      const { service, tx } = make({ 'kc-sub': member, 'legacy-id': owner });
      await expect(
        service.updateMailbox(WS, passedKey, 'mb-1', { ownerKey: 'someone-else' }),
      ).rejects.toThrow(/admin or owner/i);
      expect(tx.mailboxAccount.update).not.toHaveBeenCalled();
    },
  );

  it.each(['kc-sub', 'legacy-id'])(
    'allows when the keycloakId row is OWNER and the legacy row is MEMBER (caller key %s)',
    async (passedKey) => {
      const { service, tx } = make({ 'kc-sub': owner, 'legacy-id': member });
      await service.updateMailbox(WS, passedKey, 'mb-1', { ownerKey: 'someone-else' });
      expect(tx.mailboxAccount.update).toHaveBeenCalled();
    },
  );

  describe('a row held by an unfinished adoption cannot be switched on (EO-ADOPT-ENGINE-ACCOUNT-1)', () => {
    const heldRow = { ...mailbox, active: false, adoptHoldReason: 'delegation_granted' };
    it.each([{ active: true }, { isDefault: true }, { active: true, isDefault: true }])(
      '%j is 409 with the fixed text and writes nothing',
      async (patch) => {
        const { service, tx } = make({ 'kc-sub': owner });
        tx.mailboxAccount.findFirst.mockResolvedValue(heldRow);
        const err: any = await service.updateMailbox(WS, 'kc-sub', 'mb-1', patch).catch((e) => e);
        expect(err.getStatus()).toBe(409);
        expect(err.message).toMatch(/held by an unfinished adoption/);
        expect(tx.mailboxAccount.update).not.toHaveBeenCalled();
      },
    );

    it('an unrelated edit (display name) is still allowed', async () => {
      const { service, tx } = make({ 'kc-sub': owner });
      tx.mailboxAccount.findFirst.mockResolvedValue(heldRow);
      await service.updateMailbox(WS, 'kc-sub', 'mb-1', { displayName: 'Dana' });
      expect(tx.mailboxAccount.update).toHaveBeenCalled();
    });
  });
});
