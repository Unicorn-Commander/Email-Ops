import { AuthService } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { attachMembershipSql } from '../../test/fake-membership-sql';

const EMAIL = 'admin@selfhost.example.test';
const PASSWORD = 'correct horse battery staple';

function makePrisma(memberships: any[] = []) {
  let user: any = null;
  const prisma = attachMembershipSql(
    {
      user: {
        findUnique: jest.fn(async () => user),
        create: jest.fn(async ({ data }: any) => {
          user = {
            id: 'local-admin-id',
            email: data.email,
            username: data.username,
            firstName: data.firstName,
            lastName: data.lastName,
            keycloakId: data.keycloakId,
            passwordHash: data.passwordHash,
            isActive: data.isActive,
          };
          return user;
        }),
        update: jest.fn(async ({ data }: any) => {
          user = { ...user, ...data };
          return user;
        }),
      },
      workspace: {
        upsert: jest.fn(async ({ create }: any) => create),
      },
      membership: {
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      // The OWNER row is created by one raw statement under the admin's
      // User-row lock (round 2: it reads every key the admin is known by).
    },
    () => ({ membership: memberships, user: user ? [user] : [] }),
  ) as unknown as PrismaService;
  return { prisma, user: () => user, memberships };
}

describe('AuthService local bootstrap admin', () => {
  const previous = {
    email: process.env.BOOTSTRAP_ADMIN_EMAIL,
    password: process.env.BOOTSTRAP_ADMIN_PASSWORD,
    workspace: process.env.DEFAULT_WORKSPACE_ID,
  };

  beforeEach(() => {
    process.env.BOOTSTRAP_ADMIN_EMAIL = EMAIL;
    process.env.BOOTSTRAP_ADMIN_PASSWORD = PASSWORD;
    process.env.DEFAULT_WORKSPACE_ID = '0190a000-7e57-7000-8000-00000000e001';
  });

  afterEach(() => {
    if (previous.email === undefined) delete process.env.BOOTSTRAP_ADMIN_EMAIL;
    else process.env.BOOTSTRAP_ADMIN_EMAIL = previous.email;
    if (previous.password === undefined) delete process.env.BOOTSTRAP_ADMIN_PASSWORD;
    else process.env.BOOTSTRAP_ADMIN_PASSWORD = previous.password;
    if (previous.workspace === undefined) delete process.env.DEFAULT_WORKSPACE_ID;
    else process.env.DEFAULT_WORKSPACE_ID = previous.workspace;
  });

  it('creates an OWNER membership and issues the existing local JWT shape', async () => {
    const { prisma, memberships } = makePrisma();
    const jwt = { sign: jest.fn().mockReturnValue('local-session') } as any;
    const service = new AuthService(jwt, prisma);

    const result = await service.localLogin(EMAIL, PASSWORD);

    expect(result.access_token).toBe('local-session');
    expect((prisma as any).workspace.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: '0190a000-7e57-7000-8000-00000000e001' } }),
    );
    expect(memberships).toEqual([
      expect.objectContaining({
        userKey: 'local-admin-id',
        workspaceId: '0190a000-7e57-7000-8000-00000000e001',
        role: 'OWNER',
        status: 'ACTIVE',
        isDefault: true,
      }),
    ]);
    expect(jwt.sign).toHaveBeenCalledWith(
      expect.objectContaining({ sub: 'local-admin-id', email: EMAIL, role: 'MEMBER' }),
    );
  });

  // EOREM-2: the bootstrap sign-in creates the row only when there is none and
  // never writes a status over an existing one (the old upsert set ACTIVE on
  // every boot and every local sign-in, which reinstated a removed admin).
  it('never lifts a REVOKED or SUSPENDED membership of the bootstrap admin', async () => {
    const WS = '0190a000-7e57-7000-8000-00000000e001';
    for (const status of ['REVOKED', 'SUSPENDED']) {
      // The row is there already, under the admin's key: the create writes nothing.
      const existing = { userKey: 'local-admin-id', workspaceId: WS, role: 'OWNER', status };
      const seeded = makePrisma([existing]);
      await new AuthService({ sign: jest.fn() } as any, seeded.prisma).localLogin(EMAIL, PASSWORD);
      expect(seeded.memberships).toEqual([existing]);
      expect(existing.status).toBe(status);
    }
    // Round 2: REVOKED under the admin's OTHER key (removed as the local
    // account, linked to Keycloak since) refuses the create at boot as well.
    const other = { userKey: 'local-admin-id', workspaceId: WS, role: 'OWNER', status: 'REVOKED' };
    const linked = makePrisma([other]);
    const boot = new AuthService({ sign: jest.fn() } as any, linked.prisma);
    await boot.localLogin(EMAIL, PASSWORD);
    linked.user().keycloakId = 'keycloak-sub';
    await boot.ensureBootstrapAdmin();
    expect(linked.memberships).toEqual([other]);

    const { prisma } = makePrisma();
    const jwt = { sign: jest.fn().mockReturnValue('local-session') } as any;
    await new AuthService(jwt, prisma).localLogin(EMAIL, PASSWORD);
    const calls = (prisma as any).membership.updateMany.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const [args] of calls) {
      // OWNER is re-asserted only on a row that is ACTIVE right now.
      expect(args.where).toEqual({
        userKey: 'local-admin-id',
        workspaceId: '0190a000-7e57-7000-8000-00000000e001',
        status: 'ACTIVE',
      });
      expect(args.data).toEqual({ role: 'OWNER', isDefault: true });
      expect(args.data).not.toHaveProperty('status');
    }
  });

  it('rejects a wrong password without issuing a token', async () => {
    const { prisma } = makePrisma();
    const jwt = { sign: jest.fn() } as any;
    const service = new AuthService(jwt, prisma);

    await expect(service.localLogin(EMAIL, 'wrong password')).rejects.toThrow(
      'Invalid local admin credentials',
    );
    expect(jwt.sign).not.toHaveBeenCalled();
  });

  it('does not reactivate a disabled admin or rewrite its hash on a wrong password', async () => {
    const { prisma, user } = makePrisma();
    const jwt = { sign: jest.fn().mockReturnValue('local-session') } as any;
    const service = new AuthService(jwt, prisma);

    await service.localLogin(EMAIL, PASSWORD);
    const originalHash = user()!.passwordHash;
    user()!.isActive = false;
    (prisma as any).user.update.mockClear();

    await expect(service.localLogin(EMAIL, 'wrong password')).rejects.toThrow(
      'Invalid local admin credentials',
    );

    expect(user()!.isActive).toBe(false);
    expect(user()!.passwordHash).toBe(originalHash);
    expect((prisma as any).user.update).not.toHaveBeenCalled();
  });

  it('refuses a local password for a Keycloak-linked row without changing it', async () => {
    const { prisma, user } = makePrisma();
    const jwt = { sign: jest.fn().mockReturnValue('local-session') } as any;
    const service = new AuthService(jwt, prisma);

    await service.localLogin(EMAIL, PASSWORD);
    user()!.keycloakId = 'keycloak-sub';
    user()!.isActive = false;
    const originalHash = user()!.passwordHash;
    (prisma as any).user.update.mockClear();
    const warning = jest.spyOn((service as any).logger, 'warn').mockImplementation();

    await expect(service.localLogin(EMAIL, PASSWORD)).rejects.toThrow(
      'Invalid local admin credentials',
    );

    expect(user()!.isActive).toBe(false);
    expect(user()!.passwordHash).toBe(originalHash);
    expect((prisma as any).user.update).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0][0]).not.toContain(EMAIL);
    warning.mockRestore();
  });

  it('runs the same rejected local-login outcome for an email mismatch', async () => {
    const { prisma } = makePrisma();
    const jwt = { sign: jest.fn() } as any;
    const service = new AuthService(jwt, prisma);

    await expect(service.localLogin('different@selfhost.example.test', PASSWORD)).rejects.toThrow(
      'Invalid local admin credentials',
    );

    expect((prisma as any).user.findUnique).not.toHaveBeenCalled();
    expect(jwt.sign).not.toHaveBeenCalled();
  });

  it('does not expose the stored password hash in the session projection', async () => {
    const { prisma } = makePrisma();
    const jwt = { sign: jest.fn().mockReturnValue('local-session') } as any;
    const service = new AuthService(jwt, prisma);

    const result = await service.localLogin(EMAIL, PASSWORD);

    expect(result.user).not.toHaveProperty('passwordHash');
  });
});
