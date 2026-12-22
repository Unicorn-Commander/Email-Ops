import { ForbiddenException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { MembershipStatus, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MailEngineAdminPort } from '../mail-engine-admin/mail-engine-admin.port';
import { DeviceConfigService } from './device-config.service';
import { MailboxAccountsService } from './mailbox-accounts.service';

/**
 * EO-ADOPT-ENGINE-ACCOUNT-1 (L2): assertWorkspaceOwner admits ONLY an ACTIVE
 * member whose role in THAT workspace is OWNER, read from the database, never
 * from a token claim. The adoption door runs it; this pins the
 * refusal matrix (403) and the database-failure answer (503). Hermetic: a
 * fake tx client, no database, no network.
 */
describe('MailboxAccountsService.assertWorkspaceOwner (OWNER-only)', () => {
  const WS = '0190a000-7e57-7000-8000-00000000d101';
  const OTHER_WS = '0190a000-7e57-7000-8000-00000000d102';
  const REFUSED_MESSAGE = 'Only an active workspace owner may adopt a mail engine account.';

  const owner = { role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE };
  const admin = { role: WorkspaceRole.ADMIN, status: MembershipStatus.ACTIVE };
  const member = { role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE };
  const suspendedOwner = { role: WorkspaceRole.OWNER, status: MembershipStatus.SUSPENDED };
  const revokedOwner = { role: WorkspaceRole.OWNER, status: MembershipStatus.REVOKED };

  /**
   * Fake tx honouring the workspace fence: membership rows are keyed
   * `${workspaceId}:${userKey}`, so a row for another workspace is invisible.
   */
  function makeService(opts: {
    user?: { id: string; keycloakId: string } | null;
    memberships?: Record<string, { role: WorkspaceRole; status: MembershipStatus }>;
    dbError?: Error;
  }) {
    const memberships = opts.memberships ?? {};
    const tx = {
      user: {
        findFirst: opts.dbError
          ? jest.fn().mockRejectedValue(opts.dbError)
          : jest.fn().mockResolvedValue(opts.user ?? null),
      },
      membership: {
        findUnique: opts.dbError
          ? jest.fn().mockRejectedValue(opts.dbError)
          : jest.fn(
              async (args: {
                where: { userKey_workspaceId: { userKey: string; workspaceId: string } };
              }) => {
                const { userKey, workspaceId } = args.where.userKey_workspaceId;
                const row = memberships[`${workspaceId}:${userKey}`];
                return row ? { ...row, mailboxScope: 'ALL', userKey } : null;
              },
            ),
      },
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

  it('admits an ACTIVE OWNER of the workspace, by keycloakId or legacy id', async () => {
    const { service, tx } = makeService({
      user: { id: 'legacy-id', keycloakId: 'kc-sub' },
      memberships: { [`${WS}:kc-sub`]: owner, [`${WS}:legacy-id`]: owner },
    });
    await expect(service.assertWorkspaceOwner(tx, WS, 'kc-sub')).resolves.toBeUndefined();
    await expect(service.assertWorkspaceOwner(tx, WS, 'legacy-id')).resolves.toBeUndefined();
  });

  it('admits the OWNER even when the caller key only resolves via the User row', async () => {
    const { service, tx } = makeService({
      // The caller key matches neither keycloakId nor id directly; the User
      // lookup resolves it, and the canonical keycloakId row is OWNER.
      user: { id: 'resolved-id', keycloakId: 'resolved-kc' },
      memberships: { [`${WS}:resolved-kc`]: owner },
    });
    await expect(
      service.assertWorkspaceOwner(tx, WS, 'opaque-caller-key'),
    ).resolves.toBeUndefined();
  });

  it('refuses an ACTIVE ADMIN of the workspace (admins may manage, never adopt)', async () => {
    const { service, tx } = makeService({
      user: { id: 'legacy-id', keycloakId: 'kc-sub' },
      memberships: { [`${WS}:kc-sub`]: admin },
    });
    await expect(service.assertWorkspaceOwner(tx, WS, 'kc-sub')).rejects.toThrow(
      new ForbiddenException(REFUSED_MESSAGE),
    );
    await expect(service.assertWorkspaceOwner(tx, WS, 'kc-sub')).rejects.toMatchObject({
      status: 403,
    });
  });

  it('refuses an ACTIVE MEMBER of the workspace', async () => {
    const { service, tx } = makeService({
      user: { id: 'legacy-id', keycloakId: 'kc-sub' },
      memberships: { [`${WS}:kc-sub`]: member },
    });
    await expect(service.assertWorkspaceOwner(tx, WS, 'kc-sub')).rejects.toThrow(
      new ForbiddenException(REFUSED_MESSAGE),
    );
  });

  it('refuses a SUSPENDED owner of the workspace', async () => {
    const { service, tx } = makeService({
      user: { id: 'legacy-id', keycloakId: 'kc-sub' },
      memberships: { [`${WS}:kc-sub`]: suspendedOwner },
    });
    await expect(service.assertWorkspaceOwner(tx, WS, 'kc-sub')).rejects.toThrow(
      new ForbiddenException(REFUSED_MESSAGE),
    );
  });

  it('refuses a removed (REVOKED) owner of the workspace', async () => {
    const { service, tx } = makeService({
      user: { id: 'legacy-id', keycloakId: 'kc-sub' },
      memberships: { [`${WS}:kc-sub`]: revokedOwner },
    });
    await expect(service.assertWorkspaceOwner(tx, WS, 'kc-sub')).rejects.toThrow(
      new ForbiddenException(REFUSED_MESSAGE),
    );
  });

  it('refuses an OWNER of ANOTHER workspace (the lookup is fenced to this one)', async () => {
    const { service, tx } = makeService({
      user: { id: 'legacy-id', keycloakId: 'kc-sub' },
      memberships: { [`${OTHER_WS}:kc-sub`]: owner },
    });
    await expect(service.assertWorkspaceOwner(tx, WS, 'kc-sub')).rejects.toThrow(
      new ForbiddenException(REFUSED_MESSAGE),
    );
    // The very same caller is admitted in the workspace they own.
    await expect(service.assertWorkspaceOwner(tx, OTHER_WS, 'kc-sub')).resolves.toBeUndefined();
  });

  it('refuses a platform admin who holds no membership here at all', async () => {
    const { service, tx } = makeService({
      user: { id: 'platform-admin-id', keycloakId: 'platform-admin-kc' },
      memberships: {},
    });
    await expect(service.assertWorkspaceOwner(tx, WS, 'platform-admin-kc')).rejects.toThrow(
      new ForbiddenException(REFUSED_MESSAGE),
    );
  });

  it('refuses an API-key or service caller (no user key) without any database read', async () => {
    const { service, tx } = makeService({
      user: { id: 'legacy-id', keycloakId: 'kc-sub' },
      memberships: { [`${WS}:kc-sub`]: owner },
    });
    await expect(service.assertWorkspaceOwner(tx, WS, null)).rejects.toThrow(
      new ForbiddenException(REFUSED_MESSAGE),
    );
    expect(tx.user.findFirst).not.toHaveBeenCalled();
    expect(tx.membership.findUnique).not.toHaveBeenCalled();
  });

  it('answers 503 (not 403) on a database failure, one log line, no detail in the answer', async () => {
    const dbError = new Error('connection refused: postgresql://ops:REMOVED@db-internal:5432');
    const { service, tx } = makeService({ dbError });
    const lines: string[] = [];
    const spy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation((m: unknown) => void lines.push(String(m)));
    const err = await service
      .assertWorkspaceOwner(tx, WS, 'kc-sub')
      .then(() => null)
      .catch((e: unknown) => e);
    spy.mockRestore();
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).getStatus()).toBe(503);
    expect(err).not.toBeInstanceOf(ForbiddenException);
    expect((err as Error).message).not.toContain('db-internal');
    expect((err as Error).message).not.toContain('shh');
    expect(lines).toEqual([`adopt: database unavailable (Error) workspace=${WS}`]);
  });

  it('answers 503 when only the membership lookup errors (the user row read fine)', async () => {
    const dbError = new Error('relation "membership" does not exist');
    const { service, tx } = makeService({
      user: { id: 'legacy-id', keycloakId: 'kc-sub' },
      memberships: { [`${WS}:kc-sub`]: owner },
    });
    (tx.membership.findUnique as jest.Mock).mockRejectedValue(dbError);
    await expect(service.assertWorkspaceOwner(tx, WS, 'kc-sub')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(tx.user.findFirst).toHaveBeenCalled();
  });

  it('a real refusal stays 403 (never 503)', async () => {
    const { service, tx } = makeService({
      user: { id: 'legacy-id', keycloakId: 'kc-sub' },
      memberships: { [`${WS}:kc-sub`]: admin },
    });
    await expect(service.assertWorkspaceOwner(tx, WS, 'kc-sub')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});
