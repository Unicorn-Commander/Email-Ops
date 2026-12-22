import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { MailboxAccount, MailboxOwnerKind, MailboxProvisionState } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MailEngineAdminPort } from '../mail-engine-admin/mail-engine-admin.port';
import { DeviceConfigService } from './device-config.service';
import { MailboxAccountsService } from './mailbox-accounts.service';

describe('MailboxAccountsService.deleteMailbox', () => {
  const WS = '0190a000-7e57-7000-8000-00000000c002';

  const mailbox = {
    id: 'mb-delete',
    workspaceId: WS,
    emailAddress: 'delete-me@example.com',
    displayName: null,
    ownerKind: MailboxOwnerKind.SHARED,
    ownerKey: null,
    kind: 'shared',
    provider: 'stalwart',
    provisionState: MailboxProvisionState.PROVISIONED,
    isDefault: false,
    postmarkLane: false,
    active: false,
    createdAt: new Date('2026-11-06T00:00:00Z'),
    updatedAt: new Date('2026-11-06T00:00:00Z'),
  } as MailboxAccount;

  function make(
    overrides: {
      messages?: Array<{ threadId: string | null }>;
      agents?: number;
      kits?: number;
      standingApprovals?: number;
      row?: Partial<MailboxAccount> & { adoptHoldReason?: string | null };
      claimSeconds?: number | null;
      engine?: Record<string, unknown>;
    } = {},
  ) {
    const tx = {
      mailboxAccount: {
        findFirst: jest.fn().mockResolvedValue({ ...mailbox, ...(overrides.row ?? {}) }),
        delete: jest.fn().mockResolvedValue(mailbox),
      },
      emailMessage: {
        findMany: jest.fn().mockResolvedValue(overrides.messages ?? []),
      },
      agent: { count: jest.fn().mockResolvedValue(overrides.agents ?? 0) },
      agentSendKit: { count: jest.fn().mockResolvedValue(overrides.kits ?? 0) },
      standingApproval: {
        count: jest.fn().mockResolvedValue(overrides.standingApprovals ?? 0),
      },
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      $executeRaw: jest.fn().mockResolvedValue(0),
      // the claim age in seconds on the database clock (null = no claim)
      $queryRaw: jest.fn().mockResolvedValue([{ claim_s: overrides.claimSeconds ?? null }]),
    };
    const prisma = {
      withWorkspace: jest.fn((_ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
        fn(tx),
      ),
    };
    const service = new MailboxAccountsService(
      prisma as unknown as PrismaService,
      (overrides.engine ?? {}) as unknown as MailEngineAdminPort,
      {} as DeviceConfigService,
    );
    return { service, tx };
  }

  it('deletes a parked mailbox with no references', async () => {
    const { service, tx } = make();

    await expect(service.deleteMailbox(WS, 'owner-1', mailbox.id)).resolves.toEqual({
      id: mailbox.id,
      deleted: true,
    });
    expect(tx.mailboxAccount.delete).toHaveBeenCalledWith({ where: { id: mailbox.id } });
  });

  it('returns every reference class as a 409 blocker and does not delete', async () => {
    const { service, tx } = make({
      messages: [{ threadId: 'thread-1' }, { threadId: 'thread-1' }, { threadId: null }],
      agents: 2,
      kits: 1,
      standingApprovals: 1,
    });

    let error: unknown;
    try {
      await service.deleteMailbox(WS, 'owner-1', mailbox.id);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toEqual({
      message: 'Mailbox cannot be deleted while it is still referenced.',
      blockers: {
        messages: 3,
        threads: 1,
        agents: 2,
        kits: 1,
        standing_approvals: 1,
      },
    });
    expect(tx.mailboxAccount.delete).not.toHaveBeenCalled();
  });

  describe('a row held by an unfinished adoption (EO-ADOPT-ENGINE-ACCOUNT-1)', () => {
    const held = { adoptHoldReason: 'delegation_granted' };
    const engineWith = (revoke: jest.Mock) => ({
      jmapPrincipal: jest.fn(() => 'hq@example.com'),
      isConfigured: jest.fn(() => true),
      revokeJmapDelegation: revoke,
    });

    it('takes the grant back first, then deletes', async () => {
      const revoke = jest.fn().mockResolvedValue({ provisioned: true, reason: null });
      const { service, tx } = make({ row: held, engine: engineWith(revoke) });
      await expect(service.deleteMailbox(WS, 'owner-1', mailbox.id)).resolves.toEqual({
        id: mailbox.id,
        deleted: true,
      });
      expect(revoke).toHaveBeenCalledWith(mailbox.emailAddress, 'hq@example.com');
      expect(revoke.mock.invocationCallOrder[0]).toBeLessThan(
        tx.mailboxAccount.delete.mock.invocationCallOrder[0],
      );
    });

    it('a claim younger than two minutes: 409, nothing revoked, row stays', async () => {
      const revoke = jest.fn();
      const { service, tx } = make({
        row: held,
        claimSeconds: 60,
        engine: engineWith(revoke),
      });
      const err: any = await service.deleteMailbox(WS, 'owner-1', mailbox.id).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toBe('This adoption is still running. Try again in two minutes.');
      expect(revoke).not.toHaveBeenCalled();
      expect(tx.mailboxAccount.delete).not.toHaveBeenCalled();
      // the same address lock as adoption transaction A
      expect(tx.$executeRaw).toHaveBeenCalled();
    });

    it('a claim older than two minutes does not stop the delete', async () => {
      const revoke = jest.fn().mockResolvedValue({ provisioned: true, reason: null });
      const { service } = make({ row: held, claimSeconds: 180, engine: engineWith(revoke) });
      await expect(service.deleteMailbox(WS, 'owner-1', mailbox.id)).resolves.toEqual({
        id: mailbox.id,
        deleted: true,
      });
    });

    it.each([
      ['answers no', jest.fn().mockResolvedValue({ provisioned: false, reason: 'x' })],
      ['throws', jest.fn().mockRejectedValue(new Error('timeout'))],
    ])('the revoke %s: 503 and the row stays', async (_n, revoke) => {
      const { service, tx } = make({ row: held, engine: engineWith(revoke) });
      await expect(service.deleteMailbox(WS, 'owner-1', mailbox.id)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(tx.mailboxAccount.delete).not.toHaveBeenCalled();
    });

    it('a row that is not held never touches the engine', async () => {
      const revoke = jest.fn();
      const { service } = make({ engine: engineWith(revoke) });
      await service.deleteMailbox(WS, 'owner-1', mailbox.id);
      expect(revoke).not.toHaveBeenCalled();
    });
  });
});
