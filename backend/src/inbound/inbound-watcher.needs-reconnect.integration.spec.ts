import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { AuthService } from '../auth/auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { InboundWatcherService } from './inbound-watcher.service';

/**
 * EO-REFRESH-RECONNECT-1 (G5) on real Postgres: the needs-reconnect stamp
 * lives on mailbox_accounts and every per-row write goes through
 * withWorkspace, so this spec drops to the NOBYPASSRLS runtime role
 * (email_ops_app) inside each transaction, exactly as the sweep and the
 * sign-in clear do in production. A missing grant or policy would make the
 * stamp a silent no-op (count 0, no warn line) or a 42501; a cross-workspace
 * clear would leak a row. The sequence pins:
 *   1. the first sweep stamps each dead mailbox ONCE (fenced, one warn line);
 *   2. the next sweep skips the stamped mailboxes (no re-poll, no re-stamp);
 *   3. a stamp 61 minutes old is polled again and the verdict moves it forward;
 *   4. a good poll clears BOTH columns and the mailbox re-enters the pool;
 *   5. a sign-in (storeKcRefreshToken) clears that owner's stamps in TWO
 *      workspaces and leaves another owner's stamp alone.
 *
 * runSweep enumerates EVERY active mailbox in the shared verify DB (other
 * integration specs run in parallel against the same database), so the sweep
 * is fenced to this spec's rows while it runs (the way the neighbour specs
 * drive only their own mailbox): the provider stub answers ONLY for this
 * spec's mailboxes (handles() gates on their ids), the sovereign stub is
 * dormant (null) for everything else, and the parked-draft half
 * (retryPendingDrafts) is gated to the fixtures, so a parallel spec's AGENT
 * mailbox with due pending drafts is never leased or drafted by it. The
 * sweep still exercises its real skip/recheck WHERE clause for the fixtures.
 */
describe('inbound sweep needs-reconnect stamps (integration)', () => {
  const wsA = randomUUID();
  const wsB = randomUUID();
  const kcOwnerA = `kc-${randomUUID().slice(0, 8)}`;
  const kcOwnerB = `kc-${randomUUID().slice(0, 8)}`;
  const ENC_KEY = Buffer.alloc(32, 42).toString('base64');
  const prev: Record<string, string | undefined> = {};
  const ENV = [
    'DATABASE_URL',
    'INBOUND_WATCHER_EXTERNAL_ENABLED',
    'CONNECTED_ACCOUNT_ENC_KEY',
  ];

  let admin: PrismaService;
  let runtime: PrismaService;
  let svc: InboundWatcherService;
  let pollInbound: jest.Mock;
  let pollBehavior: (mailboxId: string) => unknown;
  let warn: jest.SpyInstance;
  let userA: { id: string; keycloakId: string };
  let mbA1: string; // owner A, workspace A
  let mbB1: string; // owner A, workspace B
  let mbA2: string; // owner B, workspace A

  /** withWorkspace, but every transaction drops to the runtime role first. */
  class RuntimeRolePrisma extends PrismaService {
    override withWorkspace<T>(
      workspaceId: string,
      ucUid: string | null | undefined,
      fn: Parameters<PrismaService['withWorkspace']>[2],
      options?: Parameters<PrismaService['withWorkspace']>[3],
    ): Promise<T> {
      return super.withWorkspace(
        workspaceId,
        ucUid,
        async (tx) => {
          await tx.$executeRaw`SET LOCAL ROLE email_ops_app`;
          return (fn as (t: typeof tx) => Promise<T>)(tx);
        },
        options,
      );
    }
  }

  function stampsFor(ids: string[]) {
    return admin.mailboxAccount.findMany({
      where: { id: { in: ids } },
      select: { id: true, needsReconnectAt: true, needsReconnectReason: true },
    });
  }

  beforeAll(async () => {
    for (const key of ENV) prev[key] = process.env[key];
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = 'true';
    process.env.CONNECTED_ACCOUNT_ENC_KEY = ENC_KEY;
    admin = new PrismaService();
    runtime = new RuntimeRolePrisma();
    await admin.$connect();
    await runtime.$connect();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    for (const id of [wsA, wsB]) {
      await admin.workspace.create({
        data: { id, slug: `nbrr-${id.slice(0, 8)}`, displayName: 'Needs reconnect' },
      });
    }
    const mkUser = (email: string, username: string, keycloakId: string) =>
      admin.user.create({ data: { email, username, keycloakId } });
    userA = await mkUser(`nbrr-a-${randomUUID().slice(0, 8)}@example.com`, `nbrr-a-${randomUUID().slice(0, 8)}`, kcOwnerA);
    await mkUser(`nbrr-b-${randomUUID().slice(0, 8)}@example.com`, `nbrr-b-${randomUUID().slice(0, 8)}`, kcOwnerB);

    const mk = (workspaceId: string, ownerKey: string) =>
      admin.mailboxAccount.create({
        data: {
          workspaceId,
          emailAddress: `nbrr-${randomUUID().slice(0, 8)}@example.com`,
          ownerKind: 'HUMAN',
          ownerKey,
          provider: 'gmail',
          active: true,
        },
      });
    mbA1 = (await mk(wsA, kcOwnerA)).id;
    mbB1 = (await mk(wsB, kcOwnerA)).id;
    mbA2 = (await mk(wsA, kcOwnerB)).id;

    // The provider port answers ONLY for this spec's fixtures (handles()
    // gates on their ids); everything else in the shared DB routes to the
    // sovereign port, which is dormant (null). The parked-draft half of a
    // sweep (retryPendingDrafts) is fenced the same way (H4): a parallel
    // spec's AGENT mailbox may hold due pending drafts in the shared DB, and
    // this sweep must not lease or draft them while it runs. Only this
    // spec's own rows are eligible.
    const fixtures = new Set([mbA1, mbB1, mbA2]);
    pollInbound = jest.fn(async (mb: { id: string }) => pollBehavior(mb.id));
    pollBehavior = () => ({ needsReconnect: true, reason: 'no_session' });
    svc = new InboundWatcherService(
      runtime,
      { pollInbound: jest.fn(async () => null) } as never, // sovereign: dormant
      { handles: (mb: { id: string }) => fixtures.has(mb.id), pollInbound } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const protoRetry = (InboundWatcherService.prototype as unknown as {
      retryPendingDrafts: (mb: { id: string }) => Promise<void>;
    }).retryPendingDrafts;
    (svc as unknown as { retryPendingDrafts: unknown }).retryPendingDrafts = (
      mb: { id: string },
    ): Promise<void> => (fixtures.has(mb.id) ? protoRetry.call(svc, mb) : Promise.resolve());
  });

  afterAll(async () => {
    try {
      await admin.mailboxAccount.deleteMany({ where: { workspaceId: { in: [wsA, wsB] } } });
      await admin.user.deleteMany({
        where: { email: { startsWith: 'nbrr-' } },
      });
      await admin.workspace.deleteMany({ where: { id: { in: [wsA, wsB] } } });
    } finally {
      warn.mockRestore();
      await runtime.$disconnect();
      await admin.$disconnect();
      for (const key of ENV) {
        if (prev[key] === undefined) delete process.env[key];
        else process.env[key] = prev[key];
      }
    }
  });

  it('the fenced writes run as the NOBYPASSRLS runtime role', async () => {
    const who = await runtime.withWorkspace(wsA, 'spec', async (tx) => {
      const [row] = await tx.$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
      return row.role;
    });
    expect(who).toBe('email_ops_app');
  });

  it('the first sweep stamps each dead mailbox once, with one warn line each', async () => {
    expect(await svc.runSweep()).toBe(0);
    expect(pollInbound).toHaveBeenCalledTimes(3);

    const stamps = await stampsFor([mbA1, mbB1, mbA2]);
    for (const row of stamps) {
      expect(row.needsReconnectAt).not.toBeNull();
      expect(row.needsReconnectReason).toBe('no_session');
    }
    // The count-guarded warn fired exactly once per mailbox (the stamp landed
    // under the runtime role), and carries the id + reason code only.
    for (const id of [mbA1, mbB1, mbA2]) {
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(
        expect.arrayContaining([`inbound mailbox ${id} needs reconnect: no_session`]),
      );
    }
    expect(warn.mock.calls.map((c) => String(c[0]))).not.toEqual(
      expect.arrayContaining([expect.stringContaining('@example.com')]),
    );
  });

  it('the next sweep skips the stamped mailboxes: no re-poll, no re-stamp', async () => {
    const before = await stampsFor([mbA1, mbB1, mbA2]);
    const pollCallsBefore = pollInbound.mock.calls.length;
    const warnLinesBefore = warn.mock.calls.length;

    expect(await svc.runSweep()).toBe(0);

    expect(pollInbound.mock.calls.length).toBe(pollCallsBefore);
    const after = await stampsFor([mbA1, mbB1, mbA2]);
    expect(after).toEqual(before);
    expect(warn.mock.calls.length).toBe(warnLinesBefore);
  });

  it('a stamp 61 minutes old is polled again and the verdict moves it forward', async () => {
    const stale = new Date(Date.now() - 61 * 60_000);
    await admin.mailboxAccount.updateMany({
      where: { id: { in: [mbA1, mbB1, mbA2] } },
      data: { needsReconnectAt: stale },
    });
    const pollCallsBefore = pollInbound.mock.calls.length;

    expect(await svc.runSweep()).toBe(0);
    expect(pollInbound.mock.calls.length).toBe(pollCallsBefore + 3);

    const after = await stampsFor([mbA1, mbB1, mbA2]);
    for (const row of after) {
      expect(row.needsReconnectAt!.getTime()).toBeGreaterThan(stale.getTime());
      expect(row.needsReconnectReason).toBe('no_session');
    }
  });

  it('a good poll clears both columns and the mailbox re-enters the pool', async () => {
    const stale = new Date(Date.now() - 61 * 60_000);
    await admin.mailboxAccount.updateMany({
      where: { id: { in: [mbA1, mbB1, mbA2] } },
      data: { needsReconnectAt: stale },
    });
    pollBehavior = () => ({ newMessages: [], cursor: null });

    expect(await svc.runSweep()).toBe(0);

    const after = await stampsFor([mbA1, mbB1, mbA2]);
    for (const row of after) {
      expect(row.needsReconnectAt).toBeNull();
      expect(row.needsReconnectReason).toBeNull();
    }
    // Unstamped again: the very next sweep polls them without the recheck wait.
    const pollCallsBefore = pollInbound.mock.calls.length;
    expect(await svc.runSweep()).toBe(0);
    expect(pollInbound.mock.calls.length).toBe(pollCallsBefore + 3);
  });

  it('a sign-in clears that owner\'s stamps in two workspaces and leaves another owner alone', async () => {
    const stamped = new Date();
    await admin.mailboxAccount.updateMany({
      where: { id: { in: [mbA1, mbB1, mbA2] } },
      data: { needsReconnectAt: stamped, needsReconnectReason: 'no_session' },
    });

    // The sign-in path: storeKcRefreshToken on the real service, fenced
    // through the same runtime prisma (per-row clear under row security).
    const auth = new AuthService(new JwtService({ secret: 'fictional-local-signing-key' }), runtime);
    const ownerA = await admin.user.findUniqueOrThrow({ where: { id: userA.id } });
    await auth.storeKcRefreshToken(ownerA, 'fresh-refresh-token');

    const stored = await admin.user.findUniqueOrThrow({ where: { id: userA.id } });
    expect(stored.kcRefreshTokenEnc).not.toBeNull();

    const after = await stampsFor([mbA1, mbB1, mbA2]);
    for (const row of after) {
      if (row.id === mbA2) {
        // The other owner's stamp is untouched.
        expect(row.needsReconnectAt).not.toBeNull();
        expect(row.needsReconnectReason).toBe('no_session');
      } else {
        // The same owner, in TWO workspaces: both cleared.
        expect(row.needsReconnectAt).toBeNull();
        expect(row.needsReconnectReason).toBeNull();
      }
    }
  });
});
