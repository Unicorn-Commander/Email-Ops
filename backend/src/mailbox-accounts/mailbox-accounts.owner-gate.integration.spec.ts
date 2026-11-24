import { ForbiddenException } from '@nestjs/common';
import { User } from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { ProvisioningPolicyService } from '../provisioning/provisioning-policy.service';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { MailboxAccountsController } from './mailbox-accounts.controller';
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
      __workspaceClaim: WS,
    }) as WithWorkspaceClaim as User;
  const rowOf = (address: string) =>
    admin.systemClient.mailboxAccount.findFirst({
      where: { workspaceId: WS, emailAddress: address },
    });

  async function cleanup() {
    const c = admin.systemClient;
    await c.agentActionEvent.deleteMany({ where: { workspaceId: WS } });
    await c.mailboxAccount.deleteMany({ where: { workspaceId: WS } });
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
    await c.membership.createMany({
      data: [
        m(OWNER, 'OWNER'),
        m(ADMIN, 'ADMIN'),
        m(MANAGER, 'MANAGER'),
        m(MEMBER, 'MEMBER'),
        m(BOB, 'MEMBER'),
      ],
    });

    service = new MailboxAccountsService(app, {} as never, {} as never);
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

    it.each([
      ['MANAGER', MANAGER],
      ['MEMBER', MEMBER],
    ])(
      '%s cannot flip a coworker HUMAN mailbox to SHARED: 403, row unchanged',
      async (role, uid) => {
        await expect(patch(uid, role, { owner_kind: 'SHARED' })).rejects.toBeInstanceOf(
          ForbiddenException,
        );
        expect(await rowOf(BOB_ADDR)).toMatchObject({ ownerKind: 'HUMAN', ownerKey: BOB });
      },
    );

    it('the service refuses it too (approval replay / other callers)', async () => {
      await expect(
        service.updateMailbox(WS, MANAGER, bobId, { ownerKind: 'AGENT' as never }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(await rowOf(BOB_ADDR)).toMatchObject({ ownerKind: 'HUMAN', ownerKey: BOB });
    });

    it('an admin may change the kind', async () => {
      await patch(ADMIN, 'ADMIN', { owner_kind: 'SHARED' });
      expect(await rowOf(BOB_ADDR)).toMatchObject({ ownerKind: 'SHARED' });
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
});
