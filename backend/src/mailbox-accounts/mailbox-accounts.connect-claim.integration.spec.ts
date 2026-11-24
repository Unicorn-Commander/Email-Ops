import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { User } from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { assertMailboxVisible } from '../common/mailbox/mailbox-scope';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { MailboxAccountsController } from './mailbox-accounts.controller';
import { MailboxAccountsService } from './mailbox-accounts.service';

/**
 * EO-CONN-1: POST /mailboxes/connected cannot claim a coworker's address.
 * (a) the address comes from the caller's own linked account, never the client
 * hint; (b) an existing row owned by someone else is never re-owned (409, no
 * write); re-connecting your own row is idempotent; (c) every refusal is audited.
 * Runs against real Postgres as the NOBYPASSRLS runtime role email_ops_app.
 */
describe('POST /mailboxes/connected: address claim (integration, email_ops_app)', () => {
  const WS = '0190a000-7e57-7000-8000-00000000c0a1';
  const ADMIN = 'conn1-admin-uid';
  const MEMBER = 'conn1-member-uid';
  const BOB = 'conn1-bob-uid';
  const BOB_ADDR = 'bob@example.com';
  const SHARED_ADDR = 'shared@example.com';
  const AGENT_ADDR = 'agent@example.com';
  const PW = 'conn1-app-pw';

  let admin: PrismaService; // harness administrator: seed + assertions on raw rows
  let app: PrismaService; // runtime role
  let controller: MailboxAccountsController;
  let linked: Record<string, string | null>; // ucUid -> linked address

  const user = (uid: string): User =>
    ({
      id: `local-${uid}`,
      keycloakId: uid,
      __ucUid: uid,
      __workspaceClaim: WS,
    }) as WithWorkspaceClaim as User;
  const connect = (
    uid: string,
    body: { provider: 'gmail' | 'microsoft'; email_address?: string },
  ) => controller.connect(WS, user(uid), body as never);
  const rowOf = (address: string) =>
    admin.systemClient.mailboxAccount.findFirst({
      where: { workspaceId: WS, emailAddress: address },
    });
  const refusals = () =>
    admin.systemClient.agentActionEvent.findMany({
      where: { workspaceId: WS, detail: { startsWith: 'connect_refused:' } },
    });

  async function cleanup() {
    const c = admin.systemClient;
    await c.agentActionEvent.deleteMany({ where: { workspaceId: WS } });
    await c.mailboxAccount.deleteMany({ where: { workspaceId: WS } });
    await c.membership.deleteMany({ where: { workspaceId: WS } });
    await c.workspace.deleteMany({ where: { id: WS } });
  }

  beforeAll(async () => {
    // Make the runtime role loginable on this scratch DB (CI: role may be nologin).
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
    await c.workspace.create({ data: { id: WS, slug: 'ws-it-conn1', displayName: 'conn1' } });
    await c.membership.createMany({
      data: [
        { userKey: ADMIN, workspaceId: WS, role: 'ADMIN', status: 'ACTIVE', mailboxScope: 'OWNED' },
        {
          userKey: MEMBER,
          workspaceId: WS,
          role: 'MEMBER',
          status: 'ACTIVE',
          mailboxScope: 'OWNED',
        },
        { userKey: BOB, workspaceId: WS, role: 'MEMBER', status: 'ACTIVE', mailboxScope: 'OWNED' },
      ],
    });
    const mk = (
      emailAddress: string,
      ownerKind: 'HUMAN' | 'SHARED' | 'AGENT',
      ownerKey: string | null,
    ) =>
      c.mailboxAccount.create({
        data: {
          workspaceId: WS,
          emailAddress,
          provider: 'gmail',
          kind: 'gmail',
          ownerKind,
          ownerKey,
        },
      });
    await mk(BOB_ADDR, 'HUMAN', BOB);
    await mk(SHARED_ADDR, 'SHARED', null);
    await mk(AGENT_ADDR, 'AGENT', 'agent-key');

    const service = new MailboxAccountsService(app, {} as never, {} as never);
    const mailProvider = {
      resolveOwnAddress: async (_p: string, uid: string) => linked[uid] ?? null,
    } as unknown as MailProviderPort;
    controller = new MailboxAccountsController(
      service,
      {} as never,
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
    linked = { [ADMIN]: 'admin@example.com', [MEMBER]: 'member@example.com', [BOB]: BOB_ADDR };
    await admin.systemClient.agentActionEvent.deleteMany({ where: { workspaceId: WS } });
  });

  async function expectUntouched(address: string, ownerKind: string, ownerKey: string | null) {
    const row = await rowOf(address);
    expect(row).toMatchObject({ ownerKind, ownerKey });
  }

  it.each([
    ['member', MEMBER],
    ['admin', ADMIN],
  ])(
    "%s posting a coworker's address is refused; owner unchanged; inbox stays hidden",
    async (_n, uid) => {
      const before = await rowOf(BOB_ADDR);
      await expect(
        connect(uid, { provider: 'gmail', email_address: BOB_ADDR }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expectUntouched(BOB_ADDR, 'HUMAN', BOB);
      expect((await rowOf(BOB_ADDR))?.updatedAt).toEqual(before?.updatedAt);
      // The read fence still hides the mailbox from the would-be claimant.
      const service = new MailboxAccountsService(app, {} as never, {} as never);
      // OWNED-scope member: 404. Admin (unscoped) still hits the HUMAN-owner fence: 403.
      if (uid === MEMBER) await expect(service.getMailbox(WS, uid, before!.id)).resolves.toBeNull();
      await expect(
        app.withWorkspace(WS, uid, (tx) => assertMailboxVisible(tx, WS, uid, before!)),
      ).rejects.toBeInstanceOf(uid === MEMBER ? NotFoundException : ForbiddenException);
      const events = await refusals();
      expect(events).toHaveLength(1);
      expect(events[0].actorUcUid).toBe(uid);
      expect(events[0].detail).toContain(BOB_ADDR);
    },
  );

  it("a coworker's address is refused case-insensitively too", async () => {
    await expect(
      connect(MEMBER, { provider: 'gmail', email_address: ' BOB@Example.com ' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expectUntouched(BOB_ADDR, 'HUMAN', BOB);
  });

  it('no linked account: refused even with a client address, nothing created, audited', async () => {
    linked[MEMBER] = null;
    await expect(
      connect(MEMBER, { provider: 'gmail', email_address: 'fresh@example.com' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(connect(MEMBER, { provider: 'gmail' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(await rowOf('fresh@example.com')).toBeNull();
    expect(await refusals()).toHaveLength(2);
  });

  it('own linked address -> row created owned by the caller (hint may match, any case)', async () => {
    const row = await connect(MEMBER, { provider: 'gmail', email_address: ' Member@Example.com ' });
    expect(row.email_address).toBe('member@example.com');
    await expectUntouched('member@example.com', 'HUMAN', MEMBER);
    expect(await refusals()).toHaveLength(0);
  });

  it('re-connecting your own row is idempotent (same id, still yours)', async () => {
    const first = await connect(ADMIN, { provider: 'gmail' });
    const second = await connect(ADMIN, { provider: 'gmail' });
    expect(second.id).toBe(first.id);
    expect(
      await admin.systemClient.mailboxAccount.count({
        where: { workspaceId: WS, emailAddress: 'admin@example.com' },
      }),
    ).toBe(1);
    await expectUntouched('admin@example.com', 'HUMAN', ADMIN);
  });

  it.each([
    ['SHARED', SHARED_ADDR, 'SHARED', null],
    ['AGENT', AGENT_ADDR, 'AGENT', 'agent-key'],
    ['another member HUMAN', BOB_ADDR, 'HUMAN', BOB],
  ])(
    'upsert never re-owns a %s row, even for the linked address: 409, no write',
    async (_n, addr, kind, key) => {
      linked[MEMBER] = addr; // the linked address collides with an existing foreign row
      const before = await rowOf(addr);
      await expect(connect(MEMBER, { provider: 'gmail' })).rejects.toBeInstanceOf(
        ConflictException,
      );
      await expectUntouched(addr, kind, key);
      expect((await rowOf(addr))?.updatedAt).toEqual(before?.updatedAt);
      const events = await refusals();
      expect(events).toHaveLength(1);
      expect(events[0].detail).toContain(addr);
      expect(events[0].detail).not.toMatch(/token/i);
    },
  );
});
