import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { User, WorkspaceRole } from '@prisma/client';
import { EmailOpsTools } from '../mcp/mcp.tools';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { ProvisioningPolicyService } from '../provisioning/provisioning-policy.service';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { MailboxAccountsController } from './mailbox-accounts.controller';
import { ProvisioningRequestsService } from '../provisioning/provisioning-requests.service';
import { MailboxAccountsService } from './mailbox-accounts.service';

/**
 * EO-CONN-2: the sibling owner paths. PATCH owner_kind is an ownership change
 * (2a); POST /mailboxes owner_key must be the caller or an active member (2b);
 * connect hygiene (2c, 2d). Real Postgres as the NOBYPASSRLS role email_ops_app,
 * real ProvisioningPolicyService with the default policy.
 */
describe('EO-CONN-2 owner paths (integration, email_ops_app)', () => {
  const WS = '0190a000-7e57-7000-8000-00000000c0b2';
  const OWNER = 'conn2-owner-uid';
  const ADMIN = 'conn2-admin-uid';
  const MANAGER = 'conn2-manager-uid';
  const MEMBER = 'conn2-member-uid';
  const BOB = 'conn2-bob-uid';
  const BOB_ADDR = 'bob@example.com';
  const PW = 'conn2-app-pw';

  let admin: PrismaService;
  let app: PrismaService;
  let service: MailboxAccountsService;
  let controller: MailboxAccountsController;
  let linked: Record<string, string | null>;

  const user = (uid: string): User =>
    ({
      id: `local-${uid}`,
      keycloakId: uid,
      __ucUid: uid,
      __entitlements: ['email-ops:mailbox'],
      __workspaceClaim: WS,
    }) as WithWorkspaceClaim as User;
  const rowOf = (address: string) =>
    admin.systemClient.mailboxAccount.findFirst({
      where: { workspaceId: WS, emailAddress: address },
    });

  async function cleanup() {
    const c = admin.systemClient;
    await c.agentActionEvent.deleteMany({ where: { workspaceId: WS } });
    await c.mailboxProvisioningRequest.deleteMany({ where: { workspaceId: WS } });
    await c.mailboxAccount.deleteMany({ where: { workspaceId: WS } });
    await c.agent.deleteMany({ where: { workspaceId: WS } });
    await c.mailDomain.deleteMany({ where: { workspaceId: WS } });
    await c.membership.deleteMany({ where: { workspaceId: WS } });
    await c.workspace.deleteMany({ where: { id: WS } });
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    admin = new PrismaService();
    await admin.$connect();
    await admin.$executeRawUnsafe(`ALTER ROLE email_ops_app LOGIN NOBYPASSRLS PASSWORD '${PW}'`);
    const appUrl = new URL(TEST_DATABASE_URL);
    appUrl.username = 'email_ops_app';
    appUrl.password = PW;
    process.env.DATABASE_URL = appUrl.toString();
    app = new PrismaService();
    await app.$connect();
    const who = await app.$queryRaw<{ rolbypassrls: boolean; rolsuper: boolean }[]>`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
    expect(who).toEqual([{ rolsuper: false, rolbypassrls: false }]);

    await cleanup();
    const c = admin.systemClient;
    await c.workspace.create({ data: { id: WS, slug: 'ws-it-conn2', displayName: 'conn2' } });
    const m = (
      userKey: string,
      role: 'OWNER' | 'ADMIN' | 'MANAGER' | 'MEMBER',
      status = 'ACTIVE',
    ) => ({
      userKey,
      workspaceId: WS,
      role,
      status: status as 'ACTIVE',
      mailboxScope: 'ALL' as const,
    });
    await c.agent.create({
      data: { workspaceId: WS, key: 'support-agent', displayName: 'Support' },
    });
    await c.mailDomain.create({ data: { workspaceId: WS, domain: 'example.com', verified: true } });
    await c.membership.createMany({
      data: [
        m(OWNER, 'OWNER'),
        m(ADMIN, 'ADMIN'),
        m(MANAGER, 'MANAGER'),
        m(MEMBER, 'MEMBER'),
        m(BOB, 'MEMBER'),
      ],
    });

    service = new MailboxAccountsService(app, { isConfigured: () => false } as never, {} as never);
    const mailProvider = {
      resolveOwnAddress: async (_p: string, uid: string) => linked[uid] ?? null,
    } as unknown as MailProviderPort;
    controller = new MailboxAccountsController(
      service,
      new ProvisioningPolicyService(app),
      mailProvider,
      {} as never,
      {} as never,
      {} as never,
    );
  });

  afterAll(async () => {
    if (admin) await cleanup();
    await app?.$disconnect();
    await admin?.$disconnect();
  });

  beforeEach(async () => {
    linked = {};
    const c = admin.systemClient;
    await c.agentActionEvent.deleteMany({ where: { workspaceId: WS } });
    await c.mailboxAccount.deleteMany({ where: { workspaceId: WS } });
    await c.mailboxAccount.create({
      data: {
        workspaceId: WS,
        emailAddress: BOB_ADDR,
        provider: 'gmail',
        kind: 'human',
        ownerKind: 'HUMAN',
        ownerKey: BOB,
      },
    });
  });

  describe('2a: PATCH owner_kind is an ownership change', () => {
    const patch = (uid: string, role: string, body: Record<string, unknown>) =>
      controller.update(WS, user(uid), role as never, bobId, body as never);
    let bobId: string;
    beforeEach(async () => {
      bobId = (await rowOf(BOB_ADDR))!.id;
    });

    // EO-VIS-1 (#171): a non-admin cannot see a coworker's HUMAN mailbox at all,
    // so the PATCH is a 404 before any ownership rule runs.
    it.each([
      ['MANAGER', MANAGER],
      ['MEMBER', MEMBER],
    ])(
      '%s cannot flip a coworker HUMAN mailbox to SHARED: 404, row unchanged',
      async (role, uid) => {
        await expect(patch(uid, role, { owner_kind: 'SHARED' })).rejects.toBeInstanceOf(
          NotFoundException,
        );
        expect(await rowOf(BOB_ADDR)).toMatchObject({ ownerKind: 'HUMAN', ownerKey: BOB });
      },
    );

    // EO-CONN-2a on a mailbox the caller DOES use: a kind change is still an
    // ownership change and needs an admin.
    it.each([
      ['MANAGER', MANAGER],
      ['MEMBER', MEMBER],
    ])(
      '%s cannot flip their OWN HUMAN mailbox to SHARED: 403, row unchanged',
      async (role, uid) => {
        await admin.systemClient.mailboxAccount.update({
          where: { id: bobId },
          data: { ownerKey: uid },
        });
        await expect(patch(uid, role, { owner_kind: 'SHARED' })).rejects.toBeInstanceOf(
          ForbiddenException,
        );
        expect(await rowOf(BOB_ADDR)).toMatchObject({ ownerKind: 'HUMAN', ownerKey: uid });
      },
    );

    it('the service refuses it too (approval replay / other callers)', async () => {
      // Not visible to a non-admin: no write.
      await expect(
        service.updateMailbox(WS, MANAGER, bobId, { ownerKind: 'AGENT' as never }),
      ).resolves.toBeNull();
      expect(await rowOf(BOB_ADDR)).toMatchObject({ ownerKind: 'HUMAN', ownerKey: BOB });
      // Visible (own mailbox): the EO-CONN-2a service gate refuses.
      await admin.systemClient.mailboxAccount.update({
        where: { id: bobId },
        data: { ownerKey: MANAGER },
      });
      await expect(
        service.updateMailbox(WS, MANAGER, bobId, { ownerKind: 'AGENT' as never }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(await rowOf(BOB_ADDR)).toMatchObject({ ownerKind: 'HUMAN', ownerKey: MANAGER });
    });

    it('the service fails closed when the actor has no membership row', async () => {
      await expect(
        service.updateMailbox(WS, 'conn2-no-membership-uid', bobId, {
          ownerKind: 'SHARED' as never,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(await rowOf(BOB_ADDR)).toMatchObject({ ownerKind: 'HUMAN', ownerKey: BOB });
    });

    it('an admin may change the kind of a mailbox they use', async () => {
      await admin.systemClient.mailboxAccount.update({
        where: { id: bobId },
        data: { ownerKey: ADMIN },
      });
      await patch(ADMIN, 'ADMIN', { owner_kind: 'SHARED' });
      expect(await rowOf(BOB_ADDR)).toMatchObject({ ownerKind: 'SHARED' });
    });

    // EO171-R4-2 (#171): on a coworker's HUMAN mailbox the admin only manages
    // (active, owner_key); a kind flip would open the mail, so it is a 403.
    it("an admin may not change the kind of a coworker's HUMAN mailbox: 403", async () => {
      await expect(patch(ADMIN, 'ADMIN', { owner_kind: 'SHARED' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(await rowOf(BOB_ADDR)).toMatchObject({ ownerKind: 'HUMAN', ownerKey: BOB });
    });

    it("the owner's own allowed edits still work (display name, same kind)", async () => {
      await admin.systemClient.mailboxAccount.update({
        where: { id: bobId },
        data: { ownerKey: MANAGER },
      });
      const out = await patch(MANAGER, 'MANAGER', { display_name: 'Mine', owner_kind: 'HUMAN' });
      expect(out).toMatchObject({ display_name: 'Mine' });
    });
  });

  describe('2b: create owner_key + address case', () => {
    const post = (uid: string, role: WorkspaceRole, body: Record<string, unknown>) =>
      controller.create(WS, user(uid), role, body as never);
    const mcpCreate = (uid: string, role: WorkspaceRole, args: Record<string, unknown>) => {
      const tools = new EmailOpsTools(
        { resolveWithRole: async () => ({ workspaceId: WS, role }) } as never,
        {} as never,
        {} as never,
        {} as never,
        new ProvisioningPolicyService(app),
        service,
        {} as never,
        {} as never,
        { isConfigured: () => false } as never,
        {} as never,
      );
      return tools.provisionMailbox(user(uid), args as never);
    };
    const doors = [
      ['REST', post],
      ['MCP', mcpCreate],
    ] as const;

    describe.each(doors)('%s', (_door, create) => {
      it("a manager cannot name a coworker's owner_key: 403, nothing created", async () => {
        await expect(
          create(MANAGER, WorkspaceRole.MANAGER, {
            email_address: 'carol@example.com',
            owner_kind: 'HUMAN',
            owner_key: MEMBER,
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(await rowOf('carol@example.com')).toBeNull();
      });

      it('an admin cannot name a non-member or an inactive member: 400', async () => {
        await admin.systemClient.membership.update({
          where: { userKey_workspaceId: { userKey: MEMBER, workspaceId: WS } },
          data: { status: 'SUSPENDED' as never },
        });
        try {
          for (const key of ['conn2-stranger-uid', MEMBER]) {
            await expect(
              create(ADMIN, WorkspaceRole.ADMIN, {
                email_address: 'dave@example.com',
                owner_kind: 'HUMAN',
                owner_key: key,
              }),
            ).rejects.toBeInstanceOf(BadRequestException);
          }
        } finally {
          await admin.systemClient.membership.update({
            where: { userKey_workspaceId: { userKey: MEMBER, workspaceId: WS } },
            data: { status: 'ACTIVE' },
          });
        }
        expect(await rowOf('dave@example.com')).toBeNull();
      });

      it('an admin may name an active member; a manager may own their own', async () => {
        await create(ADMIN, WorkspaceRole.ADMIN, {
          email_address: 'erin@example.com',
          owner_kind: 'HUMAN',
          owner_key: BOB,
        });
        expect(await rowOf('erin@example.com')).toMatchObject({ ownerKey: BOB });
        await create(MANAGER, WorkspaceRole.MANAGER, {
          email_address: 'mgr@example.com',
          owner_kind: 'HUMAN',
          owner_key: MANAGER,
        });
        expect(await rowOf('mgr@example.com')).toMatchObject({ ownerKey: MANAGER });
      });

      it('a stored mixed-case twin blocks the create in both directions: 409, no row', async () => {
        const c = admin.systemClient.mailboxAccount;
        // Main stored addresses as typed: seed rows the way main would have.
        await c.create({
          data: {
            workspaceId: WS,
            emailAddress: 'Carol@Example.com',
            provider: 'gmail',
            kind: 'human',
            ownerKind: 'HUMAN',
            ownerKey: BOB,
          },
        });
        await expect(
          create(MANAGER, WorkspaceRole.MANAGER, {
            email_address: 'carol@example.com',
            owner_kind: 'HUMAN',
            owner_key: MANAGER,
          }),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(
          await c.count({ where: { workspaceId: WS, emailAddress: 'carol@example.com' } }),
        ).toBe(0);
        // The reverse: a lower-case row already there, a mixed-case create.
        await expect(
          create(MANAGER, WorkspaceRole.MANAGER, {
            email_address: 'BOB@example.com',
            owner_kind: 'HUMAN',
            owner_key: MANAGER,
          }),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(await c.count({ where: { workspaceId: WS } })).toBe(2);
      });

      it.each([
        ['ADMIN', ADMIN, WorkspaceRole.ADMIN],
        ['OWNER', OWNER, WorkspaceRole.OWNER],
      ])('%s may create an AGENT mailbox owned by an existing agent key', async (_r, uid, role) => {
        await create(uid, role, {
          email_address: `agent-${uid}@example.com`,
          owner_kind: 'AGENT',
          owner_key: 'support-agent',
        });
        expect(await rowOf(`agent-${uid}@example.com`)).toMatchObject({
          ownerKind: 'AGENT',
          ownerKey: 'support-agent',
        });
      });

      it('an AGENT owner_key must be an existing agent (400); a manager may not name one (403)', async () => {
        await expect(
          create(ADMIN, WorkspaceRole.ADMIN, {
            email_address: 'ghost@example.com',
            owner_kind: 'AGENT',
            owner_key: 'no-such-agent',
          }),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(
          create(MANAGER, WorkspaceRole.MANAGER, {
            email_address: 'ghost@example.com',
            owner_kind: 'AGENT',
            owner_key: 'support-agent',
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(await rowOf('ghost@example.com')).toBeNull();
      });

      it.each([
        ['email_address', 'nul@example.com\u0000'],
        ['owner_key', 'x\u0000y'],
      ])('a control character in %s is a 400 before any write', async (field, value) => {
        const body: Record<string, unknown> = {
          email_address: 'ctl@example.com',
          owner_kind: 'HUMAN',
          owner_key: BOB,
          [field]: value,
        };
        await expect(create(ADMIN, WorkspaceRole.ADMIN, body)).rejects.toBeInstanceOf(
          BadRequestException,
        );
        expect(await admin.systemClient.mailboxAccount.count({ where: { workspaceId: WS } })).toBe(
          1,
        );
      });

      it('the address is trimmed + lower-cased, so Bob@ beside bob@ is a 409', async () => {
        await expect(
          create(ADMIN, WorkspaceRole.ADMIN, { email_address: 'Bob@Example.com' }),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(await admin.systemClient.mailboxAccount.count({ where: { workspaceId: WS } })).toBe(
          1,
        );
        await create(ADMIN, WorkspaceRole.ADMIN, { email_address: 'Desk@Example.com' });
        expect(await rowOf('desk@example.com')).not.toBeNull();
      });
    });
  });

  describe('2c: control character in the connect hint', () => {
    const connect = (body: { provider: 'gmail'; email_address?: string }) =>
      controller.connect(WS, user(MEMBER), body as never);
    const refusals = () =>
      admin.systemClient.agentActionEvent.findMany({
        where: { workspaceId: WS, detail: { startsWith: 'connect_refused:' } },
      });

    it.each(['\u0000', '\u0007', '\n'])(
      'hint with control char %j is a 400, not a 500',
      async (ch) => {
        linked[MEMBER] = 'member@example.com';
        await expect(
          connect({ provider: 'gmail', email_address: `${BOB_ADDR}${ch}` }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(await rowOf(BOB_ADDR)).toMatchObject({ ownerKey: BOB });
      },
    );

    it('a control character in display_name is a 400', async () => {
      linked[MEMBER] = 'member@example.com';
      await expect(
        controller.connect(WS, user(MEMBER), {
          provider: 'gmail',
          display_name: 'A\u0000B',
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(await rowOf('member@example.com')).toBeNull();
    });

    it('a lone surrogate in the hint is a 400 with no audit write', async () => {
      linked[MEMBER] = 'member@example.com';
      await expect(
        connect({ provider: 'gmail', email_address: 'a\ud800@example.com' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(await refusals()).toHaveLength(0);
    });

    it('a clean refused claim still lands its audit row', async () => {
      linked[MEMBER] = 'member@example.com';
      await expect(connect({ provider: 'gmail', email_address: BOB_ADDR })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(await refusals()).toHaveLength(1);
    });
  });

  describe('2d: the loser of a concurrent first connect', () => {
    const connectLosing = async (winnerKey: string) => {
      linked[MEMBER] = 'member@example.com';
      const real = app.withWorkspace.bind(app);
      const spy = jest.spyOn(app, 'withWorkspace').mockImplementationOnce(((
        ws: string,
        uid: string | null,
        fn: (tx: never) => unknown,
      ) =>
        real(ws, uid, (tx: any) =>
          fn(
            new Proxy(tx, {
              get: (t, k) =>
                k === 'mailboxAccount'
                  ? new Proxy(t.mailboxAccount, {
                      get: (m, n) =>
                        n === 'create'
                          ? async (args: unknown) => {
                              // The winner commits between our read and our create.
                              await admin.systemClient.mailboxAccount.create({
                                data: {
                                  workspaceId: WS,
                                  emailAddress: 'member@example.com',
                                  provider: 'gmail',
                                  kind: 'gmail',
                                  ownerKind: 'HUMAN',
                                  ownerKey: winnerKey,
                                },
                              });
                              return m.create(args);
                            }
                          : m[n],
                    })
                  : t[k],
            }) as never,
          ),
        )) as never);
      try {
        return await controller.connect(WS, user(MEMBER), { provider: 'gmail' } as never).then(
          () => null,
          (e: unknown) => e,
        );
      } finally {
        spy.mockRestore();
      }
    };

    it('gets a 409 (P2002 mapped), audited, and the winner row is untouched', async () => {
      expect(await connectLosing(BOB)).toBeInstanceOf(ConflictException);
      expect(await rowOf('member@example.com')).toMatchObject({ ownerKey: BOB });
      expect(
        await admin.systemClient.agentActionEvent.count({
          where: { workspaceId: WS, detail: { startsWith: 'connect_refused:' } },
        }),
      ).toBe(1);
    });

    it('a same-user double submit says "already connected" and audits a same-owner race', async () => {
      const err = await connectLosing(MEMBER);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as Error).message).toMatch(/already connected/);
      const rows = await admin.systemClient.agentActionEvent.findMany({
        where: { workspaceId: WS, detail: { startsWith: 'connect_refused:' } },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].detail).toContain('same_owner_race');
    });
  });

  describe('2b: approval replay re-checks the owner', () => {
    it('a member suspended between filing and approval fails the request, creates nothing', async () => {
      const policy = new ProvisioningPolicyService(app);
      const requests = new ProvisioningRequestsService(app, policy, service, {} as never);
      const req = await policy.fileRequest(WS, MEMBER, {
        kind: 'HUMAN_MAILBOX',
        action: 'create',
        payload: {
          emailAddress: 'late@example.com',
          ownerKind: 'HUMAN',
          ownerKey: MEMBER,
        },
        summary: 'Create human mailbox late@example.com',
      } as never);
      const set = (status: string) =>
        admin.systemClient.membership.update({
          where: { userKey_workspaceId: { userKey: MEMBER, workspaceId: WS } },
          data: { status: status as never },
        });
      await set('SUSPENDED');
      try {
        await requests.approve(WS, ADMIN, WorkspaceRole.ADMIN, (req as { id: string }).id);
      } finally {
        await set('ACTIVE');
      }
      expect(
        await admin.systemClient.mailboxProvisioningRequest.findUnique({
          where: { id: (req as { id: string }).id },
        }),
      ).toMatchObject({ state: 'FAILED', failureReason: expect.stringContaining('active member') });
      expect(await rowOf('late@example.com')).toBeNull();
    });
  });
});
