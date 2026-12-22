import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { encrypt } from '../connected-accounts/crypto';
import { ConnectedAccountsEnginePort } from '../connected-accounts/connected-accounts.port';
import { AuthService } from '../auth/auth.service';
import { KeycloakBrokerService } from '../auth/keycloak-broker.service';
import { PrismaService } from '../prisma/prisma.service';
import { EngineMailProvider } from '../mail-provider/engine-mail-provider';
import { InboundWatcherService } from './inbound-watcher.service';

/**
 * EO-REFRESH-RECONNECT-1 (unit, no DB): an external mailbox whose owner's
 * sign-in token is gone. The first sweep stamps the needs-reconnect state
 * ONCE and logs ONE line (mailbox id + reason code); the next sweep skips the
 * mailbox entirely (no re-poll of the dead token, no re-stamp, no re-log).
 *
 * F2: a stamp is not forever. A mailbox is polled again once its stamp is
 * older than NEEDS_RECONNECT_RECHECK_MS (60 minutes): a repeat verdict moves
 * the stamp forward and logs nothing; a good poll clears both columns and
 * re-enters the ordinary pool.
 *
 * F6: a fault on OUR side (Keycloak rejects the client) stamps NOTHING and
 * raises one rate-limited alarm line per process, never per mailbox.
 *
 * The mailboxAccount.findMany double emulates the sweep's own where clause
 * (active, and needsReconnectAt null OR older than the recheck window), so
 * "the next sweep skips it" is tested against the real query shape, not a
 * stub.
 */
describe('InboundWatcherService needs-reconnect (EO-REFRESH-RECONNECT-1)', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    process.env.INBOUND_WATCHER_ENABLED = 'true';
    process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = 'true';
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    delete process.env.INBOUND_WATCHER_ENABLED;
    delete process.env.INBOUND_WATCHER_EXTERNAL_ENABLED;
  });

  function mailboxRow() {
    return {
      id: 'mb-ext',
      workspaceId: 'ws1',
      emailAddress: 'owner@example.com',
      provider: 'gmail',
      ownerKind: 'HUMAN',
      active: true,
      inboundCursor: null,
      needsReconnectAt: null,
      needsReconnectReason: null,
      updatedAt: new Date(),
    };
  }

  /**
   * In-memory mailbox store whose findMany honours the sweep's where clause
   * (active, and the F2 OR: needsReconnectAt null OR older than the recheck
   * window). The conditional stamp/advance/clear writes (updateMany fenced on
   * the stamp we read) apply to the same rows, so a repeat verdict is a real
   * fenced write, not a stub.
   */
  function make(opts: { providerPoll: () => Promise<unknown>; rows?: Record<string, unknown>[] }) {
    const rows: any[] = opts.rows ? [...opts.rows] : [mailboxRow()];
    const updateMany = jest.fn(async ({ where, data }: any) => {
      let count = 0;
      for (const r of rows) {
        if (where.id && r.id !== where.id) continue;
        if (where.needsReconnectAt !== undefined) {
          if (where.needsReconnectAt === null && r.needsReconnectAt != null) continue;
          if (
            where.needsReconnectAt instanceof Date &&
            r.needsReconnectAt !== where.needsReconnectAt
          ) {
            continue;
          }
          if (where.needsReconnectAt?.not === null && r.needsReconnectAt == null) continue;
        }
        for (const [f, v] of Object.entries(data)) r[f] = v;
        count += 1;
      }
      return { count };
    });
    const findMany = jest.fn(async ({ where }: any) =>
      rows
        .filter((r) => r.active === where.active)
        .filter((r) => (where.provider ? r.provider === where.provider : true))
        .filter((r) => {
          if (!Array.isArray(where.OR)) return true;
          return where.OR.some((cond: any) => {
            if (cond.needsReconnectAt === null) return r.needsReconnectAt == null;
            if (cond.needsReconnectAt?.lt) {
              return (
                r.needsReconnectAt != null &&
                r.needsReconnectAt.getTime() < cond.needsReconnectAt.lt.getTime()
              );
            }
            return true;
          });
        })
        .map((r) => ({ ...r })),
    );
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      systemClient: {
        mailboxAccount: { findMany },
        mailRule: { findMany: jest.fn().mockResolvedValue([]) },
      },
      withWorkspace: jest.fn((_ws: string, _uc: string, cb: any) =>
        cb({ mailboxAccount: { updateMany, update } }),
      ),
    };
    const providerPoll = jest.fn(opts.providerPoll);
    const mailProvider = {
      handles: jest.fn((mb: any) => mb?.provider === 'gmail' || mb?.provider === 'microsoft'),
      pollInbound: providerPoll,
    };
    const svc = new InboundWatcherService(
      prisma as any,
      { pollInbound: jest.fn().mockResolvedValue(null) } as any,
      mailProvider as any,
      { classifyInbound: jest.fn() } as any,
      { applyInbound: jest.fn() } as any,
      { draftReplyOutcome: jest.fn() } as any,
    );
    return { svc, rows, updateMany, update, providerPoll, findMany };
  }

  const stampLines = () =>
    warn.mock.calls.map((c) => String(c[0])).filter((line) => line.includes('needs reconnect'));

  it('first sweep stamps the state once and logs exactly one line (mailbox id + reason, no email, no token)', async () => {
    const { svc, rows, updateMany } = make({
      providerPoll: async () => ({ needsReconnect: true, reason: 'not_linked' }),
    });

    expect(await svc.runSweep()).toBe(0);

    // The conditional stamp: only while needsReconnectAt is still null.
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'mb-ext', needsReconnectAt: null },
      data: { needsReconnectAt: expect.any(Date), needsReconnectReason: 'not_linked' },
    });
    // The row is stamped (the state the next sweep's query filters on).
    expect(rows[0].needsReconnectAt).toBeInstanceOf(Date);
    expect(rows[0].needsReconnectReason).toBe('not_linked');

    // Exactly ONE warn line: the mailbox id and the reason code, and nothing
    // that could carry an email address or a token.
    expect(stampLines()).toEqual([
      expect.stringContaining('inbound mailbox mb-ext needs reconnect: not_linked'),
    ]);
    expect(stampLines()[0]).not.toContain('owner@example.com');
  });

  it('the next sweep skips the stamped mailbox: no re-poll, no re-stamp, no re-log', async () => {
    const { svc, updateMany, providerPoll, findMany } = make({
      providerPoll: async () => ({ needsReconnect: true, reason: 'not_linked' }),
    });

    expect(await svc.runSweep()).toBe(0);
    // The sweep query itself excludes the stamped mailbox now (F2 OR shape:
    // null, or a stamp older than the recheck window).
    expect(findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ needsReconnectAt: null }, { needsReconnectAt: { lt: expect.any(Date) } }],
        }),
      }),
    );

    expect(await svc.runSweep()).toBe(0);
    expect(providerPoll).toHaveBeenCalledTimes(1); // polled once, then skipped
    expect(updateMany).toHaveBeenCalledTimes(1); // stamped once, never again
    expect(stampLines()).toHaveLength(1);
  });

  it('a stamp younger than the 60-minute recheck window is still skipped (F2)', async () => {
    const young = make({
      providerPoll: async () => {
        throw new Error('a 5-minute-old stamp must not be polled yet');
      },
      rows: [mailboxRow()],
    });
    // 5 minutes old: inside the recheck window.
    young.rows[0].needsReconnectAt = new Date(Date.now() - 5 * 60_000);
    young.rows[0].needsReconnectReason = 'not_linked';

    expect(await young.svc.runSweep()).toBe(0);
    expect(young.providerPoll).not.toHaveBeenCalled();
    expect(young.updateMany).not.toHaveBeenCalled();
    expect(stampLines()).toHaveLength(0);
  });

  it('a stamp older than 60 minutes is polled again; a repeat verdict moves it forward and logs nothing (F2)', async () => {
    const stale = new Date(Date.now() - 61 * 60_000);
    const { svc, rows, updateMany } = make({
      providerPoll: async () => ({ needsReconnect: true, reason: 'not_linked' }),
      rows: [mailboxRow()],
    });
    rows[0].needsReconnectAt = stale;
    rows[0].needsReconnectReason = 'not_linked';

    expect(await svc.runSweep()).toBe(0);

    // The repeat verdict advances the stamp, fenced on the stamp we read
    // (a sign-in clear or a concurrent re-stamp wins the race).
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'mb-ext', needsReconnectAt: stale },
      data: { needsReconnectAt: expect.any(Date), needsReconnectReason: 'not_linked' },
    });
    expect(rows[0].needsReconnectAt).not.toBe(stale);
    expect(rows[0].needsReconnectAt.getTime()).toBeGreaterThan(stale.getTime());
    // No second log line.
    expect(stampLines()).toHaveLength(0);
  });

  it('a stamp older than 60 minutes with a GOOD poll clears both columns and processes the mail (F2)', async () => {
    const stale = new Date(Date.now() - 61 * 60_000);
    const { svc, rows, updateMany, update } = make({
      providerPoll: async () => ({ cursor: 'c2', newMessages: [] }),
      rows: [mailboxRow()],
    });
    rows[0].needsReconnectAt = stale;
    rows[0].needsReconnectReason = 'grant_denied';

    expect(await svc.runSweep()).toBe(0);

    // The stale state is cleared, fenced on the stamp we read.
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'mb-ext', needsReconnectAt: stale },
      data: { needsReconnectAt: null, needsReconnectReason: null },
    });
    expect(rows[0].needsReconnectAt).toBeNull();
    expect(rows[0].needsReconnectReason).toBeNull();
    // The mailbox re-enters the ordinary pool: the cursor advanced with the
    // poll's result.
    expect(update).toHaveBeenCalledWith({
      where: { id: 'mb-ext' },
      data: { inboundCursor: 'c2' },
    });
    // A clear is not a stamp: no needs-reconnect line at all.
    expect(stampLines()).toHaveLength(0);
  });

  it('the sovereign-only sweep shape also excludes stamped mailboxes', async () => {
    delete process.env.INBOUND_WATCHER_EXTERNAL_ENABLED;
    const { svc, findMany } = make({ providerPoll: async () => null });
    await svc.runSweep();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          active: true,
          provider: 'stalwart',
          OR: [{ needsReconnectAt: null }, { needsReconnectAt: { lt: expect.any(Date) } }],
        }),
      }),
    );
  });
});

/**
 * EO-REFRESH-RECONNECT-1 (F6): a fault on OUR side — Keycloak rejects the
 * client (401 invalid_client: a changed client secret, a wrong realm, ...) —
 * must NOT stamp any mailbox (the owner's session is fine; the owner cannot
 * fix a broken client by signing in). It raises ONE alarm line per process,
 * rate-limited to one per hour, carrying the HTTP status and the OAuth error
 * code and nothing that could carry an address, token, or body.
 */
describe('InboundWatcherService needs-reconnect alarm (F6)', () => {
  const KEY = Buffer.alloc(32, 23).toString('base64');
  const prev: Record<string, string | undefined> = {};
  const ENV = [
    'CONNECTED_ACCOUNT_ENC_KEY',
    'KEYCLOAK_URL',
    'KEYCLOAK_REALM',
    'KEYCLOAK_CLIENT_ID',
    'KEYCLOAK_CLIENT_SECRET',
    'KEYCLOAK_TIMEOUT_MS',
    'INBOUND_WATCHER_ENABLED',
    'INBOUND_WATCHER_EXTERNAL_ENABLED',
  ];

  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    for (const key of ENV) prev[key] = process.env[key];
    process.env.CONNECTED_ACCOUNT_ENC_KEY = KEY;
    process.env.KEYCLOAK_URL = 'https://auth.example.test';
    process.env.KEYCLOAK_REALM = 'uchub';
    process.env.KEYCLOAK_CLIENT_ID = 'email-ops';
    process.env.KEYCLOAK_CLIENT_SECRET = 'client-secret';
    process.env.KEYCLOAK_TIMEOUT_MS = '1000';
    process.env.INBOUND_WATCHER_ENABLED = 'true';
    process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = 'true';
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    global.fetch = jest.fn();
  });

  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
    for (const key of ENV) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  });

  const config = {
    get: (key: string, fallback?: string) => {
      const value = process.env[key];
      return value === undefined ? fallback : value;
    },
  } as unknown as ConfigService;

  it('a sweep over 3 mailboxes with invalid_client stamps none and logs the alarm once', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: 'invalid_client' }),
    } as any);

    const rows = ['mb-a', 'mb-b', 'mb-c'].map((id, i) => ({
      id,
      workspaceId: 'ws1',
      emailAddress: `owner${i}@example.com`,
      provider: 'gmail',
      ownerKind: 'HUMAN',
      ownerKey: `kc-${i}`,
      active: true,
      inboundCursor: null,
      needsReconnectAt: null,
      needsReconnectReason: null,
      updatedAt: new Date(),
    }));
    const updateMany = jest.fn(async () => ({ count: 0 }));
    const update = jest.fn().mockResolvedValue({});
    const findMany = jest.fn(async () => rows.map((r) => ({ ...r })));
    const prisma = {
      systemClient: {
        mailboxAccount: { findMany },
        mailRule: { findMany: jest.fn().mockResolvedValue([]) },
      },
      withWorkspace: jest.fn((_ws: string, _uc: string, cb: any) =>
        cb({ mailboxAccount: { updateMany, update } }),
      ),
    };
    // The real chain: watcher -> EngineMailProvider -> KeycloakBrokerService.
    const userPrisma = {
      user: {
        findFirst: jest.fn(async ({ where }: any) => {
          // The provider resolves by keycloakId OR id.
          const ucUid: string = where.OR[0].keycloakId;
          const i = Number(ucUid.split('-')[1]);
          return {
            id: `u-${i}`,
            keycloakId: `kc-${i}`,
            kcRefreshTokenEnc: encrypt({ refresh_token: `rt-${i}` }),
          };
        }),
      },
    } as unknown as PrismaService;
    const authService = {
      storeKcRefreshToken: jest.fn().mockResolvedValue(undefined),
    } as unknown as AuthService;
    const broker = new KeycloakBrokerService(config, authService);
    const engine = {
      isConfigured: jest.fn().mockReturnValue(true),
      pollInbound: jest.fn().mockResolvedValue(null),
    } as unknown as ConnectedAccountsEnginePort;
    const provider = new EngineMailProvider(engine, broker, userPrisma);
    const svc = new InboundWatcherService(
      prisma as any,
      { pollInbound: jest.fn().mockResolvedValue(null) } as any,
      provider as any,
      { classifyInbound: jest.fn() } as any,
      { applyInbound: jest.fn() } as any,
      { draftReplyOutcome: jest.fn() } as any,
    );

    expect(await svc.runSweep()).toBe(0);

    // All three refreshes went out (one per mailbox)...
    expect(global.fetch).toHaveBeenCalledTimes(3);
    // ...but a fault on OUR side stamps NOTHING: the owner's session is fine
    // and no mailbox may be parked behind a broken client.
    expect(updateMany).not.toHaveBeenCalled();
    expect(rows.every((r) => r.needsReconnectAt === null && r.needsReconnectReason === null)).toBe(
      true,
    );
    expect(
      warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('needs reconnect')),
    ).toHaveLength(0);
    // The engine is never reached: no token was resolved.
    expect(engine.pollInbound).not.toHaveBeenCalled();
    // ONE alarm line per process, never per mailbox: status + OAuth code, and
    // nothing that could carry an address, token, or body.
    const alarms = error.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('keycloak client rejected'));
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toContain('401');
    expect(alarms[0]).toContain('invalid_client');
    expect(alarms[0]).not.toContain('owner0@example.com');
    expect(alarms[0]).not.toContain('rt-0');
  });

  it('a second rejection within the hour is suppressed (rate-limited per process)', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: 'invalid_client' }),
    } as any);
    const userPrisma = {
      user: {
        findFirst: jest.fn(async () => ({
          id: 'u-0',
          keycloakId: 'kc-0',
          kcRefreshTokenEnc: encrypt({ refresh_token: 'rt-0' }),
        })),
      },
    } as unknown as PrismaService;
    const authService = {
      storeKcRefreshToken: jest.fn().mockResolvedValue(undefined),
    } as unknown as AuthService;
    const broker = new KeycloakBrokerService(config, authService);
    const engine = {
      isConfigured: jest.fn().mockReturnValue(true),
      pollInbound: jest.fn().mockResolvedValue(null),
    } as unknown as ConnectedAccountsEnginePort;
    const provider = new EngineMailProvider(engine, broker, userPrisma);
    const mb = { id: 'mb-a', ownerKey: 'kc-0', provider: 'gmail' } as any;

    // Two polls against the same process-local broker, both throwing the
    // retryable 503 (the watcher would catch it): the alarm fires once.
    await expect(provider.pollInbound(mb, null)).rejects.toThrow(ServiceUnavailableException);
    await expect(provider.pollInbound(mb, null)).rejects.toThrow(ServiceUnavailableException);

    const alarms = error.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('keycloak client rejected'));
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toContain('invalid_client');
  });

  it('a 5xx keeps its warn and never uses the alarm slot (G3)', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 502,
      text: async () => 'upstream bad gateway',
    } as any);
    const userPrisma = {
      user: {
        findFirst: jest.fn(async () => ({
          id: 'u-0',
          keycloakId: 'kc-0',
          kcRefreshTokenEnc: encrypt({ refresh_token: 'rt-0' }),
        })),
      },
    } as unknown as PrismaService;
    const authService = {
      storeKcRefreshToken: jest.fn().mockResolvedValue(undefined),
    } as unknown as AuthService;
    const broker = new KeycloakBrokerService(config, authService);
    const engine = {
      isConfigured: jest.fn().mockReturnValue(true),
      pollInbound: jest.fn().mockResolvedValue(null),
    } as unknown as ConnectedAccountsEnginePort;
    const provider = new EngineMailProvider(engine, broker, userPrisma);
    const mb = { id: 'mb-a', ownerKey: 'kc-0', provider: 'gmail' } as any;

    // A 5xx is a retryable outage: the retryable 503 is thrown, the warn is
    // logged, and the alarm slot stays free (G3: a short outage must not
    // hide a real rejection for an hour).
    await expect(provider.pollInbound(mb, null)).rejects.toThrow(ServiceUnavailableException);
    const alarms = error.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('keycloak client rejected'));
    expect(alarms).toHaveLength(0);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Keycloak refresh token exchange failed with HTTP 502'),
      ]),
    );
  });

  it('a network error then an invalid_client in the same hour gives exactly one error line (G3)', async () => {
    (global.fetch as jest.Mock)
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ error: 'invalid_client' }),
      } as any);
    const userPrisma = {
      user: {
        findFirst: jest.fn(async () => ({
          id: 'u-0',
          keycloakId: 'kc-0',
          kcRefreshTokenEnc: encrypt({ refresh_token: 'rt-0' }),
        })),
      },
    } as unknown as PrismaService;
    const authService = {
      storeKcRefreshToken: jest.fn().mockResolvedValue(undefined),
    } as unknown as AuthService;
    const broker = new KeycloakBrokerService(config, authService);
    const engine = {
      isConfigured: jest.fn().mockReturnValue(true),
      pollInbound: jest.fn().mockResolvedValue(null),
    } as unknown as ConnectedAccountsEnginePort;
    const provider = new EngineMailProvider(engine, broker, userPrisma);
    const mb = { id: 'mb-a', ownerKey: 'kc-0', provider: 'gmail' } as any;

    await expect(provider.pollInbound(mb, null)).rejects.toThrow(ServiceUnavailableException);
    await expect(provider.pollInbound(mb, null)).rejects.toThrow(ServiceUnavailableException);

    // Exactly ONE error line, and it is the invalid_client rejection: the
    // network error kept its warn and never touched the alarm slot.
    const alarms = error.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('keycloak client rejected'));
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toContain('invalid_client');
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(
      expect.arrayContaining([expect.stringContaining('Keycloak refresh token exchange failed')]),
    );
  });
});

/**
 * EO-REFRESH-RECONNECT-1 (G1): a stored sign-in token that CANNOT be
 * decrypted (a missing, changed or wrong key, damaged text) is a fault on OUR
 * side. The sweep must stamp NOTHING for it (the owner's session may be fine;
 * signing in again cannot fix our key), keep the retryable warn + retry, and
 * raise at most ONE "stored sign-in token unreadable" alarm line per process
 * per hour with no id, no token and no crypto error text.
 */
describe('InboundWatcherService needs-reconnect unreadable token (G1)', () => {
  const KEY = Buffer.alloc(32, 23).toString('base64');
  const FOREIGN_KEY = Buffer.alloc(32, 77).toString('base64');
  const DAMAGED_TEXT = Buffer.from(
    'this is definitely not a valid aes-gcm ciphertext blob',
    'utf8',
  ).toString('base64');
  const prev: Record<string, string | undefined> = {};
  const ENV = [
    'CONNECTED_ACCOUNT_ENC_KEY',
    'KEYCLOAK_URL',
    'KEYCLOAK_REALM',
    'KEYCLOAK_CLIENT_ID',
    'KEYCLOAK_CLIENT_SECRET',
    'KEYCLOAK_TIMEOUT_MS',
    'INBOUND_WATCHER_ENABLED',
    'INBOUND_WATCHER_EXTERNAL_ENABLED',
  ];

  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    for (const key of ENV) prev[key] = process.env[key];
    process.env.CONNECTED_ACCOUNT_ENC_KEY = KEY;
    process.env.KEYCLOAK_URL = 'https://auth.example.test';
    process.env.KEYCLOAK_REALM = 'uchub';
    process.env.KEYCLOAK_CLIENT_ID = 'email-ops';
    process.env.KEYCLOAK_CLIENT_SECRET = 'client-secret';
    process.env.KEYCLOAK_TIMEOUT_MS = '1000';
    process.env.INBOUND_WATCHER_ENABLED = 'true';
    process.env.INBOUND_WATCHER_EXTERNAL_ENABLED = 'true';
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    global.fetch = jest.fn();
  });

  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
    for (const key of ENV) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  });

  const config = {
    get: (key: string, fallback?: string) => {
      const value = process.env[key];
      return value === undefined ? fallback : value;
    },
  } as unknown as ConfigService;

  function runUnreadableSweep(kcRefreshTokenEnc: string) {
    const rows = ['mb-a', 'mb-b', 'mb-c'].map((id, i) => ({
      id,
      workspaceId: 'ws1',
      emailAddress: `owner${i}@example.com`,
      provider: 'gmail',
      ownerKind: 'HUMAN',
      ownerKey: `kc-${i}`,
      active: true,
      inboundCursor: null,
      needsReconnectAt: null,
      needsReconnectReason: null,
      updatedAt: new Date(),
    }));
    const updateMany = jest.fn(async () => ({ count: 0 }));
    const update = jest.fn().mockResolvedValue({});
    const findMany = jest.fn(async () => rows.map((r) => ({ ...r })));
    const prisma = {
      systemClient: {
        mailboxAccount: { findMany },
        mailRule: { findMany: jest.fn().mockResolvedValue([]) },
      },
      withWorkspace: jest.fn((_ws: string, _uc: string, cb: any) =>
        cb({ mailboxAccount: { updateMany, update } }),
      ),
    };
    const userPrisma = {
      user: {
        findFirst: jest.fn(async ({ where }: any) => {
          const ucUid: string = where.OR[0].keycloakId;
          const i = Number(ucUid.split('-')[1]);
          return {
            id: `u-${i}`,
            keycloakId: `kc-${i}`,
            kcRefreshTokenEnc,
          };
        }),
      },
    } as unknown as PrismaService;
    const authService = {
      storeKcRefreshToken: jest.fn().mockResolvedValue(undefined),
    } as unknown as AuthService;
    const broker = new KeycloakBrokerService(config, authService);
    const engine = {
      isConfigured: jest.fn().mockReturnValue(true),
      pollInbound: jest.fn().mockResolvedValue(null),
    } as unknown as ConnectedAccountsEnginePort;
    const provider = new EngineMailProvider(engine, broker, userPrisma);
    const svc = new InboundWatcherService(
      prisma as any,
      { pollInbound: jest.fn().mockResolvedValue(null) } as any,
      provider as any,
      { classifyInbound: jest.fn() } as any,
      { applyInbound: jest.fn() } as any,
      { draftReplyOutcome: jest.fn() } as any,
    );

    return { svc, rows, updateMany, engine };
  }

  function expectZeroStampsAndOneAlarm(fixtures: {
    rows: { needsReconnectAt: unknown; needsReconnectReason: unknown }[];
    updateMany: jest.Mock;
    engine: { pollInbound: jest.Mock };
  }) {
    // A fault on OUR side stamps NOTHING on any of the three mailboxes...
    expect(fixtures.updateMany).not.toHaveBeenCalled();
    expect(
      fixtures.rows.every((r) => r.needsReconnectAt === null && r.needsReconnectReason === null),
    ).toBe(true);
    expect(
      warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('needs reconnect')),
    ).toHaveLength(0);
    // ...the engine is never reached...
    expect(fixtures.engine.pollInbound).not.toHaveBeenCalled();
    // ...and exactly ONE alarm line: fixed words, no id, no token, no
    // crypto error text.
    const alarms = error.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('stored sign-in token unreadable'));
    expect(alarms).toEqual(['stored sign-in token unreadable']);
  }

  it('a sweep over 3 mailboxes whose token was encrypted under a wrong key stamps none and alarms once', async () => {
    // The token was encrypted under a key the process does not have.
    process.env.CONNECTED_ACCOUNT_ENC_KEY = FOREIGN_KEY;
    const token = encrypt({ refresh_token: 'rt-0' });
    process.env.CONNECTED_ACCOUNT_ENC_KEY = KEY;

    const fixtures = runUnreadableSweep(token);
    expect(await fixtures.svc.runSweep()).toBe(0);
    expect(global.fetch).not.toHaveBeenCalled(); // the decrypt fails before Keycloak
    expectZeroStampsAndOneAlarm(fixtures);
  });

  it('a sweep over 3 mailboxes with damaged ciphertext stamps none and alarms once', async () => {
    const fixtures = runUnreadableSweep(DAMAGED_TEXT);
    expect(await fixtures.svc.runSweep()).toBe(0);
    expect(global.fetch).not.toHaveBeenCalled(); // the decrypt fails before Keycloak
    expectZeroStampsAndOneAlarm(fixtures);
  });
});
