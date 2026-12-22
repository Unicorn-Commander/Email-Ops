import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { CleanupActionKind, CleanupBatchState, User } from '@prisma/client';
import { KeycloakBrokerService } from '../auth/keycloak-broker.service';
import { MembershipService } from '../common/workspace/membership.service';
import { PrismaService } from '../prisma/prisma.service';
import { ConnectedAccountsEnginePort } from './connected-accounts.port';
import { ConnectedAccountsService } from './connected-accounts.service';

describe('ConnectedAccountsService', () => {
  const user = {
    id: 'u1',
    email: 'user@example.test',
    username: 'user',
    keycloakId: 'kc-sub-user',
    kcRefreshTokenEnc: 'enc',
    __entitlements: ['email-ops'],
  } as unknown as User;

  const broker = {
    getProviderAccessToken: jest.fn().mockResolvedValue('broker-token'),
    getProviderAccessTokenOutcome: jest
      .fn()
      .mockResolvedValue({ status: 'token', token: 'broker-token' }),
    unlinkBrokerIdentity: jest.fn(),
  } as unknown as KeycloakBrokerService;

  const membership = {
    resolveAndAuthorize: jest.fn().mockResolvedValue('ws-1'),
    listActiveMemberships: jest.fn().mockResolvedValue([]),
  } as unknown as MembershipService;

  const tx = {
    cleanupBatch: {
      create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'batch-1', ...data })),
      update: jest.fn().mockImplementation(async ({ data }) => ({ id: 'batch-1', ...data })),
      // Conditional claims (EO-TWICE-F2/F3) succeed by default; the race specs
      // below override this with a stateful check-and-set.
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    agentInboxItem: {
      create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'item-1', ...data })),
      update: jest.fn().mockResolvedValue({ id: 'item-1' }),
    },
    user: {
      findFirst: jest.fn().mockResolvedValue(user),
    },
    workspace: {
      findUnique: jest.fn().mockResolvedValue({ agentsPaused: false }),
    },
    agent: {
      findFirst: jest.fn().mockResolvedValue({ paused: false }),
    },
    mailboxAccount: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockImplementation(async ({ where, data }) => ({ id: where.id, ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    agentActionEvent: {
      create: jest.fn().mockResolvedValue({ id: 'event-1' }),
    },
  } as any;

  const prisma = {
    user: {
      update: jest.fn().mockResolvedValue({ id: 'u1' }),
    },
    systemClient: {
      mailboxAccount: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    },
    withWorkspace: jest.fn(async (_ws: string, _uc: string | null, fn: any) => fn(tx)),
    cleanupBatch: {
      findFirst: jest.fn(async () => {
        throw new Error('cleanupBatch.findFirst must be called through withWorkspace');
      }),
      findMany: jest.fn(async () => {
        throw new Error('cleanupBatch.findMany must be called through withWorkspace');
      }),
    },
  } as unknown as PrismaService;

  const engine = {
    isConfigured: jest.fn().mockReturnValue(true),
    getInboxStats: jest.fn(),
    analyzeInbox: jest.fn(),
    listMessages: jest.fn(),
    getMessage: jest.fn(),
    batchTrash: jest.fn(),
    batchDelete: jest.fn(),
    batchArchive: jest.fn(),
    archiveCreate: jest.fn(),
    archiveVerify: jest.fn(),
    archiveRestore: jest.fn(),
    backupCreate: jest.fn(),
    backupVerify: jest.fn(),
    unsubscribeSenders: jest.fn(),
  } as unknown as ConnectedAccountsEnginePort;

  const archiveStorage = {
    bucket: 'archives',
    presignGet: jest.fn().mockResolvedValue('https://garage.example/archive.zip'),
    deleteObject: jest.fn(),
  } as any;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  function service() {
    return new ConnectedAccountsService(broker, membership, engine, prisma, archiveStorage);
  }

  it('lists linked providers without leaking credentials', async () => {
    const res = await service().listConnectedAccounts(user);
    expect(res.accounts).toEqual([
      { provider: 'gmail', linked: true, needsReconnect: false },
      { provider: 'microsoft', linked: true, needsReconnect: false },
    ]);
  });

  // EO-REFRESH-RECONNECT-2 (send-back P1-1, P3-3): needsReconnect on the
  // account list is a closed repair word, not a boolean. Owner match is
  // exactly clearNeedsReconnectForUser (only rows whose ownerKey is one of
  // the caller's own two keys, active rows of the SAME provider, stamped),
  // counted ONLY in workspaces where the caller has an ACTIVE membership.
  // One closed word per provider is all that leaves the server.
  describe('EO-REFRESH-RECONNECT-2: needsReconnect word on the account list', () => {
    type Row = {
      id: string;
      workspaceId: string;
      provider: string;
      ownerKey: string | null;
      active: boolean;
      needsReconnectAt: Date | null;
      needsReconnectReason: string | null;
    };
    const stamped = new Date('2026-12-20T10:00:00.000Z');
    let rows: Row[];

    function ownRow(
      id: string,
      provider: string,
      reason: string | null,
      extra?: Partial<Row>,
    ): Row {
      return {
        id,
        workspaceId: 'ws-1',
        provider,
        ownerKey: 'kc-sub-user',
        active: true,
        needsReconnectAt: stamped,
        needsReconnectReason: reason,
        ...extra,
      };
    }

    // A stamped mailbox is a mailbox whose broker session the sweep found gone,
    // so the word tests run with the broker answering not-linked (the honest
    // state); the link-live tests below keep the file default 'token'.
    beforeEach(() => {
      rows = [];
      (membership.listActiveMemberships as jest.Mock).mockResolvedValue([
        { workspaceId: 'ws-1' },
        { workspaceId: 'ws-9' },
      ]);
      (prisma.systemClient.mailboxAccount.findMany as jest.Mock).mockImplementation(
        async ({ where }) =>
          rows.filter(
            (row) =>
              row.provider === where.provider &&
              row.active === true &&
              row.needsReconnectAt != null &&
              (where.ownerKey?.in ?? []).includes(row.ownerKey) &&
              (where.workspaceId?.in ?? []).includes(row.workspaceId),
          ),
      );
      // EO-REFRESH-RECONNECT-3: the clear is fenced on the EXACT stamp value
      // the read returned (like the inbound watcher's clearNeedsReconnect),
      // so the fake only clears a row whose current stamp still equals it.
      (tx.mailboxAccount.updateMany as jest.Mock).mockImplementation(
        async ({ where, data }: any) => {
          const row = rows.find(
            (item) =>
              item.id === where.id &&
              (where.needsReconnectAt instanceof Date
                ? item.needsReconnectAt?.getTime() === where.needsReconnectAt.getTime()
                : where.needsReconnectAt?.not === null
                  ? item.needsReconnectAt != null
                  : true),
          );
          if (!row) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      );
    });

    // The file-level beforeEach only clears call lists; implementations set
    // here would outlive this block, so restore the defaults on the way out.
    afterEach(() => {
      (prisma.systemClient.mailboxAccount.findMany as jest.Mock).mockReset().mockResolvedValue([]);
      (membership.listActiveMemberships as jest.Mock).mockReset().mockResolvedValue([]);
      (tx.mailboxAccount.updateMany as jest.Mock).mockReset().mockResolvedValue({ count: 0 });
      (broker.getProviderAccessTokenOutcome as jest.Mock)
        .mockReset()
        .mockResolvedValue({ status: 'token', token: 'broker-token' });
    });

    function answerWheres() {
      return (prisma.systemClient.mailboxAccount.findMany as jest.Mock).mock.calls.map(
        (call) => call[0],
      );
    }

    async function listWithDeadLink() {
      (broker.getProviderAccessTokenOutcome as jest.Mock).mockResolvedValue({
        status: 'not-linked',
      });
      return service().listConnectedAccounts(user);
    }

    it('answers the provider of the caller OWN stamped active mailbox only', async () => {
      rows.push(ownRow('mb-own-gmail', 'gmail', 'no_session'));
      const res = await listWithDeadLink();
      expect(res.accounts).toEqual([
        { provider: 'gmail', linked: false, needsReconnect: 'sign_in' },
        { provider: 'microsoft', linked: false, needsReconnect: false },
      ]);
      // Owner match uses the caller's own two keys only (Keycloak sub + local
      // id) and the caller's ACTIVE membership workspaces only (P3-3).
      for (const arg of answerWheres()) {
        expect(arg.where.ownerKey.in.sort()).toEqual(['kc-sub-user', 'u1']);
        expect(arg.where.workspaceId.in.sort()).toEqual(['ws-1', 'ws-9']);
        expect(arg.where.active).toBe(true);
        expect(arg.where.needsReconnectAt).toEqual({ not: null });
      }
    });

    it('maps each stamped reason to its closed word', async () => {
      const cases: Array<[string | null, string]> = [
        ['no_session', 'sign_in'],
        ['grant_denied', 'sign_in'],
        ['not_linked', 'relink'],
        ['no_owner', 'sign_in'],
        ['no_user', 'sign_in'],
        [null, 'sign_in'],
        ['a-reason-tomorrow', 'sign_in'],
      ];
      for (const [reason, word] of cases) {
        rows = [ownRow('mb-word', 'gmail', reason)];
        const res = await listWithDeadLink();
        expect(res.accounts[0]?.needsReconnect).toBe(word);
      }
    });

    // EO-REFRESH-RECONNECT-3: a mixed set answers the broader repair (linking
    // needs a stored sign-in), so sign_in wins whenever ANY row is not a
    // plain not_linked, in either order; relink needs EVERY row not_linked.
    it('answers sign_in for mixed reasons whichever order the rows come in', async () => {
      for (const order of [
        ['no_session', 'not_linked'],
        ['not_linked', 'no_session'],
      ]) {
        rows = order.map((reason, i) => ownRow(`mb-mixed-${i}`, 'gmail', reason));
        const res = await listWithDeadLink();
        expect(res.accounts[0]?.needsReconnect).toBe('sign_in');
      }
      rows = [
        ownRow('mb-unknown', 'gmail', 'not_linked'),
        ownRow('mb-x', 'gmail', 'a-reason-tomorrow'),
      ];
      const res = await listWithDeadLink();
      expect(res.accounts[0]?.needsReconnect).toBe('sign_in');
    });

    it('answers relink only when EVERY own stamped mailbox lost the provider link', async () => {
      rows.push(
        ownRow('mb-unlinked-1', 'gmail', 'not_linked'),
        ownRow('mb-unlinked-2', 'gmail', 'not_linked'),
      );
      const res = await listWithDeadLink();
      expect(res.accounts[0]?.needsReconnect).toBe('relink');
    });

    it('matches a mailbox keyed by the caller local user id too', async () => {
      rows.push(
        ownRow('mb-own-ms', 'microsoft', 'grant_denied', { workspaceId: 'ws-9', ownerKey: 'u1' }),
      );
      const res = await listWithDeadLink();
      expect(res.accounts).toEqual([
        { provider: 'gmail', linked: false, needsReconnect: false },
        { provider: 'microsoft', linked: false, needsReconnect: 'sign_in' },
      ]);
    });

    it('is false for another person in the same workspace stamped mailbox', async () => {
      rows.push(
        ownRow('mb-other', 'gmail', 'no_session', { ownerKey: 'kc-coworker' }),
        ownRow('mb-other-unlinked', 'gmail', 'not_linked', { ownerKey: 'kc-coworker' }),
      );
      const res = await listWithDeadLink();
      expect(res.accounts[0]?.needsReconnect).toBe(false);
    });

    it('is false for an INACTIVE stamped mailbox of the caller', async () => {
      rows.push(ownRow('mb-inactive', 'gmail', 'not_linked', { active: false }));
      const res = await listWithDeadLink();
      expect(res.accounts[0]?.needsReconnect).toBe(false);
    });

    it('counts only workspaces where the caller is an ACTIVE member (P3-3)', async () => {
      // ws-5 is NOT in the caller's ACTIVE membership list (revoked, suspended
      // or never joined): the stamped mailbox there never counts.
      rows.push(ownRow('mb-left-ws', 'gmail', 'not_linked', { workspaceId: 'ws-5' }));
      const res = await listWithDeadLink();
      expect(res.accounts[0]?.needsReconnect).toBe(false);
      (membership.listActiveMemberships as jest.Mock).mockResolvedValue([]);
      const none = await listWithDeadLink();
      expect(none.accounts[0]?.needsReconnect).toBe(false);
    });

    it('clears the own stamp at once when the connect finished (link live) and stays healthy', async () => {
      // The connect round-trip is over: the broker answers this provider with
      // a live token again. The caller's own stamped rows of THIS provider are
      // cleared here (not after the recheck window) and the row answers false.
      rows.push(ownRow('mb-own-gmail', 'gmail', 'not_linked'));
      const res = await service().listConnectedAccounts(user);
      expect(res.accounts).toEqual([
        { provider: 'gmail', linked: true, needsReconnect: false },
        { provider: 'microsoft', linked: true, needsReconnect: false },
      ]);
      const own = rows.find((row) => row.id === 'mb-own-gmail')!;
      expect(own.needsReconnectAt).toBeNull();
      expect(own.needsReconnectReason).toBeNull();
      // EO-REFRESH-RECONNECT-3: the clear carries the EXACT stamp value the
      // read returned, not merely needsReconnectAt: { not: null }.
      expect(
        (tx.mailboxAccount.updateMany as jest.Mock).mock.calls[0]![0].where.needsReconnectAt,
      ).toEqual(stamped);
    });

    it('leaves a row stamped again between read and write stamped (exact-stamp fence)', async () => {
      const restamped = new Date('2026-12-21T11:00:00.000Z');
      const base = (
        prisma.systemClient.mailboxAccount.findMany as jest.Mock
      ).getMockImplementation()!;
      (prisma.systemClient.mailboxAccount.findMany as jest.Mock).mockImplementation(
        async (args: any) => {
          // Copies, like a Prisma select: what the service holds is the
          // value READ, not a live view of the row.
          const answer = ((await base(args)) as Row[]).map((row) => ({ ...row }));
          // The sweep stamps the row again right after this read: the clear
          // fenced on the value READ must not wipe the newer mark.
          for (const row of answer) {
            rows.find((item) => item.id === row.id)!.needsReconnectAt = restamped;
          }
          return answer;
        },
      );
      rows.push(ownRow('mb-restamp', 'gmail', 'no_session'));
      const res = await service().listConnectedAccounts(user);
      expect(res.accounts[0]?.needsReconnect).toBe(false);
      const row = rows.find((item) => item.id === 'mb-restamp')!;
      expect(row.needsReconnectAt).toEqual(restamped);
      expect(row.needsReconnectReason).toBe('no_session');
    });

    it('never clears a stamped row in a workspace where the caller is not ACTIVE (link live)', async () => {
      // ws-5 is not in the caller's ACTIVE memberships: the live link clears
      // only rows inside the caller's ACTIVE workspaces; this row stays.
      rows.push(ownRow('mb-left-ws-live', 'gmail', 'no_session', { workspaceId: 'ws-5' }));
      const res = await service().listConnectedAccounts(user);
      expect(res.accounts[0]?.needsReconnect).toBe(false);
      expect(rows.find((row) => row.id === 'mb-left-ws-live')!.needsReconnectAt).toEqual(stamped);
      expect(tx.mailboxAccount.updateMany as jest.Mock).not.toHaveBeenCalled();
    });

    it('answers needsReconnect:null when the update fails and the list still answers', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      rows.push(ownRow('mb-own-gmail', 'gmail', 'no_session'));
      (tx.mailboxAccount.updateMany as jest.Mock).mockRejectedValue(
        new Error('db down at secret-host.example.com'),
      );
      const res = await service().listConnectedAccounts(user);
      expect(res.accounts).toEqual([
        { provider: 'gmail', linked: true, needsReconnect: null },
        { provider: 'microsoft', linked: true, needsReconnect: false },
      ]);
      expect(rows.find((row) => row.id === 'mb-own-gmail')!.needsReconnectAt).toEqual(stamped);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain('needs-reconnect read');
      expect(String(warn.mock.calls[0]![0])).not.toContain('secret-host');
      warn.mockRestore();
    });

    it('reads the ACTIVE memberships once per list read, not once per provider', async () => {
      await service().listConnectedAccounts(user);
      expect(membership.listActiveMemberships).toHaveBeenCalledTimes(1);
    });

    it('answers needsReconnect:null for every provider when the membership read fails, list still comes', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      (membership.listActiveMemberships as jest.Mock).mockRejectedValue(
        new Error('db down at secret-host.example.com'),
      );
      const res = await service().listConnectedAccounts(user);
      expect(res.accounts).toEqual([
        { provider: 'gmail', linked: true, needsReconnect: null },
        { provider: 'microsoft', linked: true, needsReconnect: null },
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      for (const [line] of warn.mock.calls) {
        expect(String(line)).toContain('needs-reconnect membership read');
        expect(String(line)).not.toContain('@');
        expect(String(line)).not.toContain('secret-host');
        expect(String(line)).not.toContain('db down');
      }
      warn.mockRestore();
    });

    it('leaves another person stamped row untouched when clearing at link completion', async () => {
      rows.push(
        ownRow('mb-own-gmail', 'gmail', 'no_session'),
        ownRow('mb-coworker-gmail', 'gmail', 'no_session', { ownerKey: 'kc-coworker' }),
      );
      const res = await service().listConnectedAccounts(user);
      expect(res.accounts[0]?.needsReconnect).toBe(false);
      expect(rows.find((row) => row.id === 'mb-own-gmail')!.needsReconnectAt).toBeNull();
      // The coworker keeps its stamp: only the caller's own rows are cleared.
      expect(rows.find((row) => row.id === 'mb-coworker-gmail')!.needsReconnectAt).toEqual(stamped);
      const clearedIds = (tx.mailboxAccount.updateMany as jest.Mock).mock.calls.map(
        (call) => call[0].where.id,
      );
      expect(clearedIds).toEqual(['mb-own-gmail']);
    });

    it('answers needsReconnect:null when the read fails and the list still answers', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      (prisma.systemClient.mailboxAccount.findMany as jest.Mock).mockRejectedValue(
        new Error('db down at secret-host.example.com'),
      );
      const res = await service().listConnectedAccounts(user);
      expect(res.accounts).toEqual([
        { provider: 'gmail', linked: true, needsReconnect: null },
        { provider: 'microsoft', linked: true, needsReconnect: null },
      ]);
      // One line per provider, never the address, host or raw error text.
      expect(warn).toHaveBeenCalledTimes(2);
      for (const [line] of warn.mock.calls) {
        expect(String(line)).toContain('needs-reconnect read');
        expect(String(line)).not.toContain('@');
        expect(String(line)).not.toContain('secret-host');
        expect(String(line)).not.toContain('db down');
      }
      warn.mockRestore();
    });
  });

  // EO-ERRMASK-FIX-1c: a Keycloak/broker OUTAGE used to read as "not linked"
  // (safeBrokerToken swallowed every throw into null). The linked:false answer
  // is reserved for the real negative; an outage is a retryable 503.
  it('answers 503 when the broker is unavailable, not linked:false (EO-ERRMASK-FIX-1c)', async () => {
    (broker.getProviderAccessTokenOutcome as jest.Mock).mockResolvedValueOnce({
      status: 'unavailable',
    });
    await expect(service().listConnectedAccounts(user)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('reports linked:false only for a genuine not-linked verdict (EO-ERRMASK-FIX-1c)', async () => {
    (broker.getProviderAccessTokenOutcome as jest.Mock).mockResolvedValue({
      status: 'not-linked',
    });
    const res = await service().listConnectedAccounts(user);
    expect(res.accounts).toEqual([
      { provider: 'gmail', linked: false, needsReconnect: false },
      { provider: 'microsoft', linked: false, needsReconnect: false },
    ]);
    (broker.getProviderAccessTokenOutcome as jest.Mock).mockResolvedValue({
      status: 'token',
      token: 'broker-token',
    });
  });

  it('plans cleanup without mutating provider state', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        {
          id: 'm-1',
          sender: 'Promo <promo@example.com>',
          subject: 'Offer',
          size_bytes: 100,
          labels: ['CATEGORY_PROMOTIONS'],
          is_starred: false,
        },
        {
          id: 'm-2',
          sender: 'Gov <person@agency.gov>',
          subject: 'Notice',
          size_bytes: 200,
          labels: [],
          is_starred: false,
        },
      ],
      next_token: null,
    });

    const plan = await service().planCleanup(user, 'gmail', { query: 'category:promotions' });
    expect(plan.counts.reviewed).toBe(2);
    expect(plan.counts.safe).toBe(1);
    expect(plan.counts.protected).toBe(1);
    expect(plan.protected[0]?.reason).toContain('protected suffix');
    expect(plan.freesBytes).toBe(100);
    expect(engine.batchTrash).not.toHaveBeenCalled();
    expect(engine.batchDelete).not.toHaveBeenCalled();
  });

  it('trashes only the server-approved safe selection', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
        { id: 'm-2', sender: 'Gov <person@agency.gov>', size_bytes: 200, is_starred: false },
      ],
      next_token: null,
    });
    (engine.batchTrash as jest.Mock).mockResolvedValue({ count: 1 });

    const plan = await service().planCleanup(user, 'gmail', { query: 'category:promotions' });
    const result = await service().executeCleanup(user, 'gmail', plan, 'trash', { confirm: true });

    expect(engine.batchTrash).toHaveBeenCalledWith('gmail', { token: 'broker-token' }, ['m-1']);
    expect(result.status).toBe('completed');
  });

  it('REST executeCleanup STAGES by default (no confirm) instead of mutating the mailbox', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
      ],
      next_token: null,
    });

    const plan = await service().planCleanup(user, 'gmail', { query: 'category:promotions' });
    const result = await service().executeCleanup(user, 'gmail', plan, 'trash');

    expect(result.status).toBe('pending');
    expect(result.staged).toBe(true);
    expect(tx.agentInboxItem.create).toHaveBeenCalled();
    expect(engine.batchTrash).not.toHaveBeenCalled();
    expect(engine.batchDelete).not.toHaveBeenCalled();
  });

  it('refuses the paused cleanup agent before provider credentials are read', async () => {
    (tx.agent.findFirst as jest.Mock).mockResolvedValueOnce({ paused: true });

    await expect(
      service().stageCleanupRequest(user, 'gmail', 'trash', CleanupActionKind.TRASH, {
        query: 'category:promotions',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(broker.getProviderAccessToken).not.toHaveBeenCalled();
    expect(tx.agentInboxItem.create).not.toHaveBeenCalled();
  });

  it('records FAILED (not a silent COMPLETED) when the engine rejects the trash', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        {
          id: 'm-1',
          sender: 'Promo <promo@shop.com>',
          size_bytes: 100,
          labels: ['CATEGORY_PROMOTIONS'],
          is_starred: false,
        },
      ],
      next_token: null,
    });
    // The engine rejected the call (auth expired / rate-limited / transport) — the
    // client maps a non-2xx to null. That must NOT collapse to "completed, 0 trashed".
    (engine.batchTrash as jest.Mock).mockResolvedValue(null);

    const plan = await service().planCleanup(user, 'gmail', { query: 'category:promotions' });
    await expect(
      service().executeCleanup(user, 'gmail', plan, 'trash', { confirm: true }),
    ).rejects.toBeInstanceOf(BadGatewayException);
    expect(engine.batchTrash).toHaveBeenCalled();
    // No COMPLETED batch row is written for a cleanup that never happened.
    expect(tx.cleanupBatch.create).not.toHaveBeenCalled();
  });

  it('SAFETY: personal mail is never "safe", and an empty selection trashes nothing', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        {
          id: 'm-1',
          sender: 'Promo <promo@shop.com>',
          size_bytes: 100,
          labels: ['CATEGORY_PROMOTIONS'],
          is_starred: false,
        },
        {
          id: 'm-2',
          sender: 'Friend <friend@example.com>',
          size_bytes: 200,
          labels: [],
          is_starred: false,
        },
      ],
      next_token: null,
    });
    (engine.batchTrash as jest.Mock).mockResolvedValue({ count: 0 });

    // Category-scoped plan (no free-text query): only the promotions row is "safe";
    // the personal message is reviewed but NEVER swept into safe-to-delete.
    const plan = await service().planCleanup(user, 'gmail', { categories: ['promotional'] });
    expect(plan.counts.reviewed).toBe(2);
    expect(plan.safe.map((r) => r.id)).toEqual(['m-1']);

    // An empty explicit selection must be a no-op — never fall back to "everything".
    await service().executeCleanup(user, 'gmail', { ...plan, safe: [] } as never, 'trash', {
      confirm: true,
    });
    expect(engine.batchTrash).toHaveBeenCalledWith('gmail', { token: 'broker-token' }, []);
  });

  it('hides archive verification details from the caller', async () => {
    const sentinel = 'archive-secret.example.com';
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [{ id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100 }],
      next_token: null,
    });
    (engine.archiveCreate as jest.Mock).mockResolvedValue({
      bucket: 'archives',
      key: 'workspaces/ws-1/archives/gmail/batch.eml.zip',
      total_messages: 1,
      bytes: 100,
      sha256: 'sha',
      created_at: '2026-06-05T00:00:00.000Z',
    });
    (engine.archiveVerify as jest.Mock).mockResolvedValue({ success: false, message: sentinel });
    const plan = await service().planCleanup(user, 'gmail', { query: 'category:promotions' });
    const error = await service()
      .executeCleanup(user, 'gmail', plan, 'delete', { confirm: true })
      .then(
        () => null,
        (failure: unknown) => failure,
      );
    expect(error).toBeInstanceOf(ForbiddenException);
    const message = (error as ForbiddenException).message;
    expect(message).toMatch(/^Archive verification failed\. \(ref [a-f0-9]{12}\)$/);
    expect(message).not.toContain(sentinel);
    const ref = message.match(/ref ([a-f0-9]{12})/)?.[1];
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`(ref ${ref})`));
    expect(warn.mock.calls.find(([line]) => String(line).includes(`(ref ${ref})`))?.[0]).toContain(
      sentinel,
    );
    expect(tx.cleanupBatch.create).not.toHaveBeenCalled();
    expect(engine.batchTrash).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('Gmail clean_delete archives first, then moves messages to Trash', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
      ],
      next_token: null,
    });
    (engine.archiveCreate as jest.Mock).mockResolvedValue({
      bucket: 'archives',
      key: 'workspaces/ws-1/archives/gmail/batch.eml.zip',
      format: 'eml_zip',
      total_messages: 1,
      bytes: 1234,
      sha256: 'sha',
      created_at: '2026-06-05T00:00:00.000Z',
    });
    (engine.archiveVerify as jest.Mock).mockResolvedValue({
      success: true,
      total_messages: 1,
      bytes: 1234,
      sha256: 'sha',
      message: 'ok',
    });
    (engine.batchTrash as jest.Mock).mockResolvedValue({ count: 1 });

    const plan = await service().planCleanup(user, 'gmail', { query: 'category:promotions' });
    const result = await service().executeCleanup(user, 'gmail', plan, 'delete', { confirm: true });
    expect(engine.archiveCreate).toHaveBeenCalled();
    expect(engine.archiveVerify).toHaveBeenCalledWith(
      'archives',
      'workspaces/ws-1/archives/gmail/batch.eml.zip',
    );
    expect(engine.batchTrash).toHaveBeenCalledWith('gmail', { token: 'broker-token' }, ['m-1']);
    expect(engine.batchDelete).not.toHaveBeenCalled();
    expect(result.action).toBe('trash');
    expect(result.backup_ref?.verified).toBe(true);
  });

  it('Microsoft clean_delete remains permanent and requires ARCHIVE confirmation', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
      ],
      next_token: null,
    });
    const plan = await service().planCleanup(user, 'microsoft', { query: 'category:promotions' });
    await expect(
      service().executeCleanup(user, 'microsoft', plan, 'delete', { confirm: true }),
    ).rejects.toThrow(/ARCHIVE/);
    expect(engine.batchDelete).not.toHaveBeenCalled();
  });

  it('does not delete Microsoft mail when MIME archive creation rejects a redirect', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
      ],
      next_token: null,
    });
    (engine.archiveCreate as jest.Mock).mockRejectedValue(
      new Error('Graph redirect refused (status 302)'),
    );

    const plan = await service().planCleanup(user, 'microsoft', { query: 'category:promotions' });
    await expect(
      service().executeCleanup(user, 'microsoft', plan, 'delete', {
        confirm: true,
        confirmToken: 'ARCHIVE',
      }),
    ).rejects.toThrow('Graph redirect refused');
    expect(engine.archiveVerify).not.toHaveBeenCalled();
    expect(engine.batchDelete).not.toHaveBeenCalled();
  });

  it('records a fixed reason when approved cleanup fails', async () => {
    const sentinel = 'engine-secret.example.com';
    (tx.cleanupBatch.findFirst as jest.Mock).mockResolvedValue({
      id: 'batch-1',
      provider: 'gmail',
      mode: 'trash',
      action: CleanupActionKind.TRASH,
      state: CleanupBatchState.PENDING,
      plan: {
        provider: 'gmail',
        criteria: { query: 'from:promo@example.com' },
        counts: { reviewed: 1, safe: 1, protected: 0 },
        freesBytes: 100,
        protected: [],
        safe: [{ id: 'm-1', sender: 'promo@example.com', size_bytes: 100 }],
        backup_query: 'from:promo@example.com',
      },
      agentInboxItemId: 'item-1',
    });
    (engine.batchTrash as jest.Mock).mockRejectedValue(new Error(sentinel));

    const result = await service().approveCleanupBatch('ws-1', user, 'batch-1');
    expect(result?.status).toBe('failed');
    expect(result?.reason).toBe('cleanup_failed');
    expect(JSON.stringify(result)).not.toContain(sentinel);
    expect(tx.cleanupBatch.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          state: CleanupBatchState.FAILED,
          result: expect.objectContaining({ reason: 'cleanup_failed' }),
        }),
      }),
    );
  });

  it('approval execution archives Gmail messages before moving them to Trash', async () => {
    (tx.cleanupBatch.findFirst as jest.Mock).mockResolvedValue({
      id: 'batch-1',
      provider: 'gmail',
      mode: 'delete',
      action: CleanupActionKind.TRASH,
      plan: {
        provider: 'gmail',
        criteria: { query: 'category:promotions' },
        counts: { reviewed: 1, safe: 1, protected: 0 },
        freesBytes: 100,
        protected: [],
        safe: [{ id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100 }],
        backup_query: 'category:promotions',
      },
      state: CleanupBatchState.PENDING,
      agentInboxItemId: 'item-1',
      archiveRetained: false,
    });
    (engine.archiveCreate as jest.Mock).mockResolvedValue({
      bucket: 'archives',
      key: 'workspaces/ws-1/archives/gmail/batch.eml.zip',
      format: 'eml_zip',
      total_messages: 1,
      bytes: 1234,
      sha256: 'sha',
      created_at: '2026-06-05T00:00:00.000Z',
    });
    (engine.archiveVerify as jest.Mock).mockResolvedValue({ success: true });
    (engine.batchTrash as jest.Mock).mockResolvedValue({ count: 1 });

    const result = await service().approveCleanupBatch('ws-1', user, 'batch-1');

    expect((engine.archiveCreate as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (engine.batchTrash as jest.Mock).mock.invocationCallOrder[0],
    );
    expect(engine.batchTrash).toHaveBeenCalledWith('gmail', { token: 'broker-token' }, ['m-1']);
    expect(engine.batchDelete).not.toHaveBeenCalled();
    expect(result?.action).toBe('trash');
    expect(result?.status).toBe('completed');
  });

  it('reports partial engine counts correctly (completed vs failed)', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
        { id: 'm-2', sender: 'Promo <promo2@example.com>', size_bytes: 100, is_starred: false },
      ],
      next_token: null,
    });
    // Engine only completed 1 of 2 requested
    (engine.batchTrash as jest.Mock).mockResolvedValue({ count: 1 });

    const plan = await service().planCleanup(user, 'gmail', { query: 'category:promotions' });
    const result = await service().executeCleanup(user, 'gmail', plan, 'trash', { confirm: true });

    expect(result.result.completed).toBe(1);
    expect(result.result.failed).toBe(1);
    expect(result.result.total_attempted).toBe(2);
  });

  it('does not purge when archive verification fails', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
      ],
      next_token: null,
    });
    (engine.archiveCreate as jest.Mock).mockResolvedValue({
      bucket: 'archives',
      key: 'bad.zip',
      format: 'eml_zip',
      total_messages: 1,
      bytes: 1234,
      sha256: 'sha',
      created_at: '2026-06-05T00:00:00.000Z',
    });
    (engine.archiveVerify as jest.Mock).mockResolvedValue({ success: false, message: 'bad sha' });

    const plan = await service().planCleanup(user, 'gmail', { query: 'category:promotions' });
    await expect(
      service().executeCleanup(user, 'gmail', plan, 'delete', {
        confirm: true,
        confirmToken: 'ARCHIVE',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(engine.batchDelete).not.toHaveBeenCalled();
  });

  it('stages agent destructive calls into the approval queue instead of executing them', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
      ],
      next_token: null,
    });

    const staged = await service().stageCleanupRequest(
      user,
      'gmail',
      'trash',
      CleanupActionKind.TRASH,
      {
        query: 'category:promotions',
      },
    );
    expect(staged.status).toBe('pending');
    expect(tx.agentInboxItem.create).toHaveBeenCalled();
    expect(engine.batchTrash).not.toHaveBeenCalled();
  });

  it('undo restores from a live archive and flips state to UNDONE', async () => {
    (tx.cleanupBatch.findFirst as jest.Mock).mockResolvedValue({
      id: 'batch-1',
      provider: 'gmail',
      mode: 'delete',
      action: CleanupActionKind.DELETE,
      plan: { safe: [] },
      result: { completed: 1 },
      backupRef: 'archive.zip',
      backupVerified: true,
      archiveBucket: 'archives',
      archiveKey: 'archive.zip',
      archiveExpiresAt: new Date(Date.now() + 3600_000),
      archiveRetained: false,
      restoredAt: null,
      state: CleanupBatchState.COMPLETED,
    });
    (engine.archiveRestore as jest.Mock).mockResolvedValue({ restored: 1, failed: [] });

    const res = await service().undoBatch(user, 'gmail', 'batch-1');
    expect(engine.archiveRestore).toHaveBeenCalledWith(
      'gmail',
      { token: 'broker-token' },
      'archives',
      'archive.zip',
    );
    expect(tx.cleanupBatch.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'batch-1' },
        data: expect.objectContaining({ state: CleanupBatchState.UNDONE }),
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe('undone');
    expect(prisma.withWorkspace).toHaveBeenCalledWith('ws-1', 'kc-sub-user', expect.any(Function));
    expect(prisma.cleanupBatch.findFirst).not.toHaveBeenCalled();
  });

  it('undo does NOT flip to UNDONE when the restore fails — the archive stays live for retry', async () => {
    (tx.cleanupBatch.findFirst as jest.Mock).mockResolvedValue({
      id: 'batch-1',
      provider: 'gmail',
      mode: 'delete',
      action: CleanupActionKind.DELETE,
      plan: { safe: [] },
      result: { completed: 1 },
      backupRef: 'archive.zip',
      backupVerified: true,
      archiveBucket: 'archives',
      archiveKey: 'archive.zip',
      archiveExpiresAt: new Date(Date.now() + 3600_000),
      archiveRetained: false,
      restoredAt: null,
      state: CleanupBatchState.COMPLETED,
    });
    // Engine reachable, but nothing re-imported (every id failed). Marking UNDONE here
    // would set restoredAt and retire the still-live archive, stranding the mail.
    (engine.archiveRestore as jest.Mock).mockResolvedValue({
      restored: 0,
      failed: [{ id: 'm-1', error: 'import rejected' }],
    });

    const res = await service().undoBatch(user, 'gmail', 'batch-1');
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    // The batch is NOT written to UNDONE, so archiveLive() stays true and a retry works.
    expect(tx.cleanupBatch.update).not.toHaveBeenCalled();
  });

  // ── EO-TWICE-F2 / EO-TWICE-F3: claim before the external side effect ─────
  // The engine is mocked; the DB layer is a simulated withWorkspace over one
  // in-memory batch row whose updateMany is an atomic check-and-set (the same
  // semantics as a conditional UPDATE under READ COMMITTED).

  function statefulBatch(batchRow: Record<string, unknown>) {
    (tx.cleanupBatch.findFirst as jest.Mock).mockImplementation(async () => ({ ...batchRow }));
    (tx.cleanupBatch.updateMany as jest.Mock).mockImplementation(async ({ where, data }) => {
      const matches =
        batchRow.id === where.id &&
        (where.state === undefined || batchRow.state === where.state) &&
        (batchRow.approvedByUcUid ?? null) === (where.approvedByUcUid ?? null) &&
        (batchRow.restoredAt ?? null) === (where.restoredAt ?? null);
      if (!matches) return { count: 0 };
      Object.assign(batchRow, data);
      return { count: 1 };
    });
  }

  it('EO-TWICE-F2: two concurrent approves of one cleanup batch run the engine once', async () => {
    const batchRow: Record<string, unknown> = {
      id: 'batch-1',
      workspaceId: 'ws-1',
      provider: 'gmail',
      mode: 'trash',
      action: CleanupActionKind.TRASH,
      state: CleanupBatchState.PENDING,
      approvedByUcUid: null,
      plan: {
        provider: 'gmail',
        criteria: { query: 'from:promo@example.com' },
        counts: { reviewed: 1, safe: 1, protected: 0 },
        freesBytes: 100,
        protected: [],
        safe: [{ id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100 }],
        backup_query: 'from:promo@example.com',
      },
      result: null,
      backupRef: null,
      backupVerified: false,
      agentInboxItemId: 'item-1',
    };
    statefulBatch(batchRow);
    (engine.batchTrash as jest.Mock).mockResolvedValue({ count: 1 });

    const results = await Promise.all([
      service().approveCleanupBatch('ws-1', user, 'batch-1'),
      service().approveCleanupBatch('ws-1', user, 'batch-1'),
    ]);

    // Exactly one approve claimed the PENDING batch and reached the engine;
    // the loser returns the batch's current state, never a second execution.
    expect(engine.batchTrash).toHaveBeenCalledTimes(1);
    expect(batchRow.approvedByUcUid).toBe('kc-sub-user');
    expect(results.every((r) => r !== null)).toBe(true);
    expect(results.filter((r) => r?.status === 'completed')).toHaveLength(1);
  });

  function undoableBatch(): Record<string, unknown> {
    return {
      id: 'batch-1',
      workspaceId: 'ws-1',
      provider: 'gmail',
      mode: 'delete',
      action: CleanupActionKind.DELETE,
      plan: { safe: [] },
      result: { completed: 1 },
      backupRef: 'archive.zip',
      backupVerified: true,
      archiveBucket: 'archives',
      archiveKey: 'archive.zip',
      archiveExpiresAt: new Date(Date.now() + 3600_000),
      archiveRetained: false,
      restoredAt: null,
      state: CleanupBatchState.COMPLETED,
    };
  }

  it('EO-TWICE-F3: two concurrent undos restore the archive exactly once', async () => {
    const batchRow = undoableBatch();
    statefulBatch(batchRow);
    let releaseRestore!: () => void;
    let enteredRestore!: () => void;
    const parked = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enteredRestore = resolve;
    });
    // The park self-releases after 300 ms so a code path that starts TWO
    // restores (the bug) fails on a clean assertion, not on a hung test.
    const timedPark = Promise.race([parked, new Promise((resolve) => setTimeout(resolve, 300))]);
    (engine.archiveRestore as jest.Mock).mockImplementation(async () => {
      enteredRestore();
      await timedPark;
      return { restored: 1, failed: [] };
    });

    const calls = [
      service().undoBatch(user, 'gmail', 'batch-1'),
      service().undoBatch(user, 'gmail', 'batch-1'),
    ];
    await entered; // the winner is inside the external restore
    const loser = await Promise.race(calls);
    // The loser never touches the provider: the same honest "not undoable
    // right now" answer a second undo gets today.
    expect(loser.status).toBe('rejected');
    expect(engine.archiveRestore).toHaveBeenCalledTimes(1);
    releaseRestore();
    await Promise.all(calls);
    expect(engine.archiveRestore).toHaveBeenCalledTimes(1);
  }, 15000);

  it('EO-TWICE-F3: a failed restore releases the claim so a retry can restore', async () => {
    const batchRow = undoableBatch();
    statefulBatch(batchRow);
    (engine.archiveRestore as jest.Mock).mockRejectedValueOnce(new Error('Fictional restore boom'));

    await expect(service().undoBatch(user, 'gmail', 'batch-1')).rejects.toThrow(
      'Fictional restore boom',
    );
    // The claim (restoredAt null -> now) was taken before the call and released
    // after the failure, so the archive is live for a retry.
    expect(tx.cleanupBatch.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ restoredAt: null }) }),
    );
    expect(tx.cleanupBatch.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ restoredAt: null }) }),
    );
    expect(batchRow.restoredAt).toBeNull();

    (engine.archiveRestore as jest.Mock).mockResolvedValueOnce({ restored: 1, failed: [] });
    const retry = await service().undoBatch(user, 'gmail', 'batch-1');
    expect(retry.ok).toBe(true);
    expect(retry.status).toBe('undone');
    expect(engine.archiveRestore).toHaveBeenCalledTimes(2);
  });

  it('organize performs real non-destructive archive; honours explicit messageIds', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
        { id: 'm-2', sender: 'Promo <promo2@example.com>', size_bytes: 100, is_starred: false },
      ],
      next_token: null,
    });
    (engine.batchArchive as jest.Mock).mockResolvedValue({ count: 1 });

    const organized = await service().organize(user, 'gmail', {
      query: 'category:promotions',
      messageIds: ['m-1'],
    });
    expect(organized.ok).toBe(true);
    expect(organized.status).toBe('completed');
    expect(engine.batchArchive).toHaveBeenCalledWith(
      'gmail',
      { token: 'broker-token' },
      ['m-1'],
      null,
    );

    // the original bug: these must never trash and never fake a completed batch
    expect(engine.batchTrash).not.toHaveBeenCalled();
    expect(engine.batchDelete).not.toHaveBeenCalled();
    expect(tx.cleanupBatch.create).toHaveBeenCalled();
  });

  it('REST unsubscribe STAGES for approval and never fires the engine itself', async () => {
    // Unsubscribing is irreversible and outward-facing: one-click POSTs to a
    // third party, and mailto SENDS MAIL FROM THE USER'S OWN ACCOUNT. The REST
    // path must take the same human-approval gate as every other destructive
    // verb — it must NOT execute on the caller's behalf.
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
      ],
      next_token: null,
    });

    const unsub = await service().unsubscribe(user, 'gmail', [
      'promo@example.com',
      'news@example.com',
    ]);

    expect(unsub.status).toBe('pending');
    expect(unsub.staged).toBe(true);
    expect(engine.unsubscribeSenders).not.toHaveBeenCalled();
    expect(tx.agentInboxItem.create).toHaveBeenCalled();
    expect(engine.batchTrash).not.toHaveBeenCalled();
    expect(engine.batchDelete).not.toHaveBeenCalled();
  });

  it('stages unsubscribe via stageCleanupRequest without calling the engine yet', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
      ],
      next_token: null,
    });

    const staged = await service().stageCleanupRequest(
      user,
      'gmail',
      'unsubscribe',
      CleanupActionKind.UNSUBSCRIBE,
      { senderGroup: ['promo@example.com'] },
    );
    expect(staged.status).toBe('pending');
    expect(staged.staged).toBe(true);
    expect(engine.unsubscribeSenders).not.toHaveBeenCalled();
    expect(tx.agentInboxItem.create).toHaveBeenCalled();
  });

  describe('EO-COST-2d: the unsubscribe senderGroup cap at the service level', () => {
    it('refuses a senderGroup over 50', async () => {
      const senders = Array.from({ length: 51 }, (_, i) => `sender${i}@example.com`);
      await expect(service().unsubscribe(user, 'gmail', senders)).rejects.toThrow(
        'senderGroup must include at most 50 senders.',
      );
      expect(engine.unsubscribeSenders).not.toHaveBeenCalled();
    });

    it('accepts a senderGroup at exactly 50', async () => {
      (engine.listMessages as jest.Mock).mockResolvedValue({
        messages: [
          { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
        ],
        next_token: null,
      });
      const senders = Array.from({ length: 50 }, (_, i) => `sender${i}@example.com`);
      const unsub = await service().unsubscribe(user, 'gmail', senders);
      expect(unsub.status).toBe('pending');
      expect(unsub.staged).toBe(true);
    });
  });

  it('stages delete and organize for approval without executing provider writes', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-1', sender: 'Promo <promo@example.com>', size_bytes: 100, is_starred: false },
      ],
      next_token: null,
    });

    const del = await service().stageCleanupRequest(
      user,
      'gmail',
      'delete',
      CleanupActionKind.DELETE,
      {
        query: '',
      },
    );
    expect(del.status).toBe('pending');
    const org = await service().stageCleanupRequest(
      user,
      'gmail',
      'archive',
      CleanupActionKind.ORGANIZE,
      {
        query: '',
      },
    );
    expect(org.status).toBe('pending');
    expect(tx.agentInboxItem.create).toHaveBeenCalled();
    expect(engine.batchTrash).not.toHaveBeenCalled();
    expect(engine.batchDelete).not.toHaveBeenCalled();
  });

  it('SAFETY: a queried row that does not visibly match the query is NOT safe', async () => {
    // The live Microsoft bug: an unhonoured filter returned the unfiltered
    // mailbox and "hasQuery" blanket-marked 496 rows — the user's own mail
    // included — as safe. Rows must now VISIBLY match the query.
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        {
          id: 'm-1',
          sender: 'Shop <deals@shop.com>',
          subject: 'Sale',
          snippet: 'buy',
          size_bytes: 100,
          labels: [],
          is_starred: false,
        },
        {
          id: 'm-2',
          sender: 'Wife <jordan@example.com>',
          subject: 'dinner',
          snippet: 'tonight?',
          size_bytes: 200,
          labels: [],
          is_starred: false,
        },
      ],
      next_token: null,
    });

    const fromPlan = await service().planCleanup(user, 'gmail', { query: 'from:deals@shop.com' });
    expect(fromPlan.counts.reviewed).toBe(2);
    expect(fromPlan.safe.map((r) => r.id)).toEqual(['m-1']);

    const textPlan = await service().planCleanup(user, 'gmail', { query: 'gmktec' });
    // Neither row mentions the free text anywhere visible → nothing is safe.
    expect(textPlan.counts.reviewed).toBe(2);
    expect(textPlan.safe).toEqual([]);
  });

  it('free-text queries match against sender, subject and snippet (case-insensitive)', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        {
          id: 'm-1',
          sender: 'Shop <deals@shop.com>',
          subject: 'GMKtec mini PC deal',
          snippet: 'sale',
          size_bytes: 100,
          labels: [],
          is_starred: false,
        },
        {
          id: 'm-2',
          sender: 'Shop <deals@shop.com>',
          subject: 'Other',
          snippet: 'your gmktec order shipped',
          size_bytes: 200,
          labels: [],
          is_starred: false,
        },
        {
          id: 'm-3',
          sender: 'Wife <jordan@example.com>',
          subject: 'dinner',
          snippet: 'tonight?',
          size_bytes: 300,
          labels: [],
          is_starred: false,
        },
      ],
      next_token: null,
    });

    const plan = await service().planCleanup(user, 'gmail', { query: 'gmktec' });
    expect(plan.safe.map((r) => r.id)).toEqual(['m-1', 'm-2']);
  });

  it('throws ServiceUnavailable when the FIRST listing page fails — never reviewed:0 "success"', async () => {
    // The engine client maps a non-2xx (e.g. the Graph 400 a from:/category:
    // query used to hit) to null. That must abort the plan loudly, not surface
    // as a "successful" plan that reviewed nothing.
    (engine.listMessages as jest.Mock).mockResolvedValue(null);

    await expect(
      service().planCleanup(user, 'gmail', { query: 'from:deals@shop.com' }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    // The read-only lanes keep their degrade-clean contract.
    (engine.analyzeInbox as jest.Mock).mockResolvedValue(null);
    const analysis = await service().analyzeInbox(user, 'gmail');
    expect(analysis.available).toBe(false);
    (engine.getInboxStats as jest.Mock).mockResolvedValue(null);
    const stats = await service().getInboxStats(user, 'gmail');
    expect(stats.available).toBe(false);
  });

  it('freesBytes sums the real sizes of the safe rows', async () => {
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        {
          id: 'm-1',
          sender: 'Shop <deals@shop.com>',
          subject: 'Sale',
          size_bytes: 1111,
          labels: [],
          is_starred: false,
        },
        {
          id: 'm-2',
          sender: 'Shop <deals@shop.com>',
          subject: 'Sale 2',
          size_bytes: 2222,
          labels: [],
          is_starred: false,
        },
        {
          id: 'm-3',
          sender: 'Wife <jordan@example.com>',
          subject: 'dinner',
          size_bytes: 9999,
          labels: [],
          is_starred: false,
        },
      ],
      next_token: null,
    });

    const plan = await service().planCleanup(user, 'gmail', { query: 'from:deals@shop.com' });
    expect(plan.safe.map((r) => r.id)).toEqual(['m-1', 'm-2']);
    expect(plan.freesBytes).toBe(3333); // real sizes, not the fake 0 Microsoft used to report
  });

  it('classifies Microsoft-shaped rows (empty labels, importance-starred, real sizes)', async () => {
    // Microsoft rows carry labels: [] (Outlook categories, not Gmail labels),
    // is_starred from importance, and size_bytes from PidTagMessageSize. They
    // must classify without enrichment round-trips, matching rows ARE safe, and
    // starred (high-importance) mail stays protected.
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        {
          id: 'm-1',
          sender: 'GMKtec <sales@gmktec.com>',
          subject: 'Order',
          snippet: 'thanks',
          size_bytes: 4096,
          labels: [],
          is_starred: false,
        },
        {
          id: 'm-2',
          sender: 'GMKtec <sales@gmktec.com>',
          subject: 'Warranty',
          snippet: 'info',
          size_bytes: 2048,
          labels: [],
          is_starred: true,
        },
      ],
      next_token: null,
    });

    const plan = await service().planCleanup(user, 'microsoft', { query: 'from:sales@gmktec.com' });
    expect(engine.getMessage).not.toHaveBeenCalled(); // rows were complete
    expect(plan.counts.reviewed).toBe(2);
    expect(plan.safe.map((r) => r.id)).toEqual(['m-1']);
    expect(plan.protected[0]).toMatchObject({ id: 'm-2', reason: 'starred' });
    expect(plan.freesBytes).toBe(4096);
  });

  it('enriches rows whose size_bytes is NULL (Microsoft $search) and sums real sizes', async () => {
    // Graph drops the size expand under $search, so the engine honestly reports
    // size_bytes: null (Python None → JSON null). The live bug: needsEnrichment
    // checked `=== undefined`, null slipped through un-enriched, and the plan
    // showed size 0 / freesBytes 0. null must fire enrichment exactly like
    // undefined; a row with a concrete size must NOT be re-fetched.
    (engine.listMessages as jest.Mock).mockResolvedValue({
      messages: [
        {
          id: 'm-1',
          sender: 'GMKtec <service@gmktec.com>',
          subject: 'GMKtec order',
          snippet: 'thanks',
          size_bytes: null,
          labels: [],
          is_starred: false,
        },
        {
          id: 'm-2',
          sender: 'GMKtec <service@gmktec.com>',
          subject: 'GMKtec invoice',
          snippet: 'attached',
          size_bytes: 2048,
          labels: [],
          is_starred: false,
        },
      ],
      next_token: null,
    });
    // get_message's standalone expand works, so the per-message fetch returns the real size.
    (engine.getMessage as jest.Mock).mockResolvedValue({
      id: 'm-1',
      sender: 'GMKtec <service@gmktec.com>',
      subject: 'GMKtec order',
      snippet: 'thanks',
      size_bytes: 86984,
      labels: [],
      is_starred: false,
    });

    const plan = await service().planCleanup(user, 'microsoft', { query: 'gmktec' });

    // Only the size-unknown row was enriched; the concrete-size row was not re-fetched.
    expect(engine.getMessage).toHaveBeenCalledTimes(1);
    expect(engine.getMessage).toHaveBeenCalledWith(
      'microsoft',
      { access_token: 'broker-token' },
      'm-1',
      'metadata',
    );
    expect(plan.safe.map((r) => r.id)).toEqual(['m-1', 'm-2']);
    expect(plan.freesBytes).toBe(86984 + 2048); // real sizes, never null-coerced 0
  });

  describe('disconnectProvider', () => {
    const caller = {
      ...user,
      kcRefreshTokenEnc: 'REMOVED-refresh-token',
    } as typeof user;
    const otherUser = {
      ...user,
      id: 'u2',
      keycloakId: 'kc-other',
      kcRefreshTokenEnc: 'other-user-secret-token',
    } as typeof user;
    const rows = [
      {
        id: 'mine',
        workspaceId: 'ws-1',
        provider: 'gmail',
        ownerKind: 'HUMAN',
        ownerKey: 'kc-sub-user',
        active: true,
        isDefault: true,
      },
      {
        id: 'hosted',
        workspaceId: 'ws-1',
        provider: 'stalwart',
        ownerKind: 'SHARED',
        ownerKey: null,
        active: true,
        isDefault: false,
      },
      {
        id: 'other-user',
        workspaceId: 'ws-1',
        provider: 'gmail',
        ownerKind: 'HUMAN',
        ownerKey: 'kc-other',
        active: true,
        isDefault: false,
      },
      {
        id: 'mine-ms',
        workspaceId: 'ws-1',
        provider: 'microsoft',
        ownerKind: 'HUMAN',
        ownerKey: 'kc-sub-user',
        active: true,
        isDefault: false,
      },
      {
        id: 'mine-ws2',
        workspaceId: 'ws-2',
        provider: 'gmail',
        ownerKind: 'HUMAN',
        ownerKey: 'u1',
        active: true,
        isDefault: false,
      },
    ];

    function matches(row: (typeof rows)[number], where: any): boolean {
      if (where.workspaceId && row.workspaceId !== where.workspaceId) return false;
      if (where.provider && row.provider !== where.provider) return false;
      if (where.ownerKind && row.ownerKind !== where.ownerKind) return false;
      if (where.ownerKey?.in && !where.ownerKey.in.includes(row.ownerKey)) return false;
      if (where.active === true && row.active !== true) return false;
      if (where.id?.notIn?.includes(row.id)) return false;
      return true;
    }

    beforeEach(() => {
      (broker.unlinkBrokerIdentity as jest.Mock).mockResolvedValue({
        ok: true,
        alreadyAbsent: false,
        remainingAliases: ['microsoft'],
      });
      (membership.listActiveMemberships as jest.Mock).mockResolvedValue([
        { workspaceId: 'ws-1' },
        { workspaceId: 'ws-2' },
      ]);
      (tx.mailboxAccount.findMany as jest.Mock).mockImplementation(async ({ where }) =>
        rows.filter((row) => matches(row, where)),
      );
      (tx.mailboxAccount.findFirst as jest.Mock).mockImplementation(
        async ({ where }) => rows.find((row) => matches(row, where)) ?? null,
      );
    });

    it('unlinks only this user and provider, and deactivates without deleting', async () => {
      const logs = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      const result = await service().disconnectProvider(caller, 'gmail');

      expect(broker.unlinkBrokerIdentity).toHaveBeenCalledTimes(1);
      expect(broker.unlinkBrokerIdentity).toHaveBeenCalledWith(caller, 'google');
      expect(broker.unlinkBrokerIdentity).not.toHaveBeenCalledWith(otherUser, expect.anything());
      expect(broker.unlinkBrokerIdentity).not.toHaveBeenCalledWith(caller, 'microsoft');

      const wheres = (tx.mailboxAccount.findMany as jest.Mock).mock.calls.map(
        (call) => call[0].where,
      );
      expect(wheres.map((where) => where.provider)).toEqual(['gmail', 'gmail']);
      for (const where of wheres) {
        expect(where.ownerKey.in).toEqual(expect.arrayContaining(['kc-sub-user', 'u1']));
        expect(where.ownerKey.in).not.toContain('kc-other');
        expect(where.ownerKind).toBe('HUMAN');
      }

      const updates = (tx.mailboxAccount.update as jest.Mock).mock.calls.map((call) => call[0]);
      expect(updates).toEqual(
        expect.arrayContaining([
          { where: { id: 'hosted' }, data: { isDefault: true } },
          {
            where: { id: 'mine' },
            data: { active: false, isDefault: false, inboundCursor: null },
          },
          { where: { id: 'mine-ws2' }, data: { active: false, inboundCursor: null } },
        ]),
      );
      expect(updates.some((call) => call.where.id === 'other-user')).toBe(false);
      expect(updates.some((call) => call.where.id === 'mine-ms')).toBe(false);
      expect(tx.mailboxAccount.delete).not.toHaveBeenCalled();
      expect(tx.mailboxAccount.deleteMany).not.toHaveBeenCalled();
      expect(rows.find((row) => row.id === 'other-user')?.active).toBe(true);
      expect(rows.find((row) => row.id === 'mine-ms')?.active).toBe(true);
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(result).toEqual({
        provider: 'gmail',
        status: 'disconnected',
        broker: 'unlinked',
        mailboxes_deactivated: 2,
        refresh_token_cleared: false,
      });
      const leaked = JSON.stringify({
        result,
        logs: [...logs.mock.calls, ...warn.mock.calls],
      });
      expect(leaked).not.toContain('REMOVED-refresh-token');
      expect(leaked).not.toContain('other-user-secret-token');
      logs.mockRestore();
      warn.mockRestore();
    });

    it('clears the stored refresh token only when no other provider link remains', async () => {
      (broker.unlinkBrokerIdentity as jest.Mock).mockResolvedValue({
        ok: true,
        alreadyAbsent: false,
        remainingAliases: [],
      });

      const result = await service().disconnectProvider(caller, 'gmail');

      expect(result.refresh_token_cleared).toBe(true);
      expect(prisma.user.update).toHaveBeenCalledTimes(1);
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'u1' },
        data: { kcRefreshTokenEnc: null, kcRefreshUpdatedAt: expect.any(Date) },
      });
      expect(JSON.stringify((prisma.user.update as jest.Mock).mock.calls)).not.toContain(
        'REMOVED-refresh-token',
      );
    });

    it('changes nothing when the broker is down', async () => {
      (broker.unlinkBrokerIdentity as jest.Mock).mockResolvedValue({
        ok: false,
        reason: 'broker_down',
      });

      await expect(service().disconnectProvider(caller, 'gmail')).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'broker_unavailable' }),
      });
      await expect(service().disconnectProvider(caller, 'gmail')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(prisma.withWorkspace).not.toHaveBeenCalled();
      expect(tx.mailboxAccount.update).not.toHaveBeenCalled();
      expect(tx.mailboxAccount.delete).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('does not clear the token when the mailbox update fails after unlink', async () => {
      (tx.mailboxAccount.findMany as jest.Mock).mockRejectedValue(new Error('db down'));

      await expect(service().disconnectProvider(caller, 'microsoft')).rejects.toBeInstanceOf(
        BadGatewayException,
      );
      expect(broker.unlinkBrokerIdentity).toHaveBeenCalledWith(caller, 'microsoft');
      expect(broker.unlinkBrokerIdentity).not.toHaveBeenCalledWith(caller, 'google');
      expect(prisma.user.update).not.toHaveBeenCalled();
    });
  });
});
