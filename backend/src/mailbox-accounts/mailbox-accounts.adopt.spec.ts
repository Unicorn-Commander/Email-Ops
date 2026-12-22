import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { MembershipStatus, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MailEngineAdminPort } from '../mail-engine-admin/mail-engine-admin.port';
import { DeviceConfigService } from './device-config.service';
import { MailboxAccountsService } from './mailbox-accounts.service';

/**
 * EO-ADOPT-ENGINE-ACCOUNT-1 (L3): the adopt flow, hermetic (fake tx, fake
 * engine, no database, no network). Pins the order of calls, what each failing
 * step leaves behind, the neutral refusals and that the credential and our
 * own password never reach a log line, an audit row or an answer.
 */
describe('MailboxAccountsService.adoptEngineAccount (L3)', () => {
  const WS = '0190a000-7e57-7000-8000-00000000d301';
  const ADDR = 'dana@example.com';
  const CRED = 'S3cret-One-Time-Credential-XyZ';
  const PRINCIPAL = 'hq@example.com';
  const OWNER_UID = 'kc-owner';

  let calls: string[];
  let audits: string[];
  let logs: string[];
  let rows: Array<Record<string, any>>;
  let setPasswordArgs: string[];
  let engine: {
    isConfigured: jest.Mock;
    verifyLogin: jest.Mock;
    setPassword: jest.Mock;
    grantJmapDelegation: jest.Mock;
    jmapPrincipal: jest.Mock;
    ensureAccount: jest.Mock;
  };
  let tx: any;
  let prisma: any;
  let held: { id: string } | null;
  let ownerRole: WorkspaceRole | null;
  let dbFailOn: string | null;

  const flag = process.env.ADOPT_ENGINE_ACCOUNT_ENABLED;

  function build() {
    return new MailboxAccountsService(
      prisma as PrismaService,
      engine as unknown as MailEngineAdminPort,
      {} as DeviceConfigService,
    );
  }

  const input = (over: Record<string, unknown> = {}) => ({
    emailAddress: ADDR,
    credential: CRED,
    inboundCursor: '2026-12-20T10:00:00.000Z',
    ...over,
  });

  beforeEach(() => {
    process.env.ADOPT_ENGINE_ACCOUNT_ENABLED = 'true';
    calls = [];
    audits = [];
    logs = [];
    rows = [];
    setPasswordArgs = [];
    held = null;
    ownerRole = WorkspaceRole.OWNER;
    dbFailOn = null;
    for (const lvl of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, lvl).mockImplementation((...a: unknown[]) => {
        logs.push(a.map((x) => String(x)).join(' '));
      });
    }
    engine = {
      isConfigured: jest.fn(() => true),
      verifyLogin: jest.fn(async () => {
        calls.push('verifyLogin');
        return 'valid';
      }),
      setPassword: jest.fn(async (_a: string, pw: string) => {
        calls.push('setPassword');
        setPasswordArgs.push(pw);
        return { provisioned: true, reason: null };
      }),
      grantJmapDelegation: jest.fn(async () => {
        calls.push('grant');
        return { provisioned: true, reason: null };
      }),
      jmapPrincipal: jest.fn(() => PRINCIPAL),
      ensureAccount: jest.fn(),
    };
    const failIf = (name: string) => {
      if (dbFailOn === name) throw new Error(`db down: ${name} postgresql://u:REMOVED@db/x`);
    };
    tx = {
      $executeRawUnsafe: jest.fn(async () => {
        calls.push('lockTimeout');
      }),
      $executeRaw: jest.fn(async () => {
        calls.push('lock');
      }),
      user: {
        findFirst: jest.fn(async () => {
          failIf('user');
          return { id: 'local-owner', keycloakId: OWNER_UID };
        }),
      },
      membership: {
        findUnique: jest.fn(async () => {
          failIf('membership');
          return ownerRole ? { role: ownerRole, status: MembershipStatus.ACTIVE } : null;
        }),
      },
      provisioningPolicy: { findUnique: jest.fn(async () => null) },
      mailDomain: {
        findFirst: jest.fn(async () => ({ id: 'dom1' })),
      },
      agentMailbox: { count: jest.fn(async () => 0) },
      mailboxAccount: {
        count: jest.fn(async () => rows.length),
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => {
          calls.push(`rowCreate:${data.provisionState}:active=${data.active}`);
          const row = { id: 'mb1', createdAt: new Date(), updatedAt: new Date(), ...data };
          rows.push(row);
          return row;
        }),
        update: jest.fn(async ({ data }: any) => {
          calls.push(`rowUpdate:${data.provisionState ?? '-'}:${data.adoptHoldReason ?? 'none'}`);
          Object.assign(rows[0], data);
          return rows[0];
        }),
      },
      agentActionEvent: {
        create: jest.fn(async ({ data }: any) => {
          failIf('audit');
          audits.push(`${data.kind}|${data.actorUcUid}|${data.workspaceId}|${data.detail}`);
        }),
      },
    };
    prisma = {
      withWorkspace: jest.fn(async (_w: string, _u: string | null, fn: any) => fn(tx)),
      systemClient: {
        mailboxAccount: {
          findFirst: jest.fn(async () => {
            calls.push('heldCheck');
            return held;
          }),
        },
      },
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (flag === undefined) delete process.env.ADOPT_ENGINE_ACCOUNT_ENABLED;
    else process.env.ADOPT_ENGINE_ACCOUNT_ENABLED = flag;
  });

  const everything = (answer: unknown) =>
    JSON.stringify([logs, audits, answer, tx.mailboxAccount.create.mock.calls]);

  it('happy path: the engine and the row are touched in exactly the designed order', async () => {
    const view = await build().adoptEngineAccount(WS, OWNER_UID, input());
    expect(calls).toEqual([
      'lockTimeout',
      'lock',
      'heldCheck',
      'verifyLogin',
      'setPassword',
      'rowCreate:REGISTERED:active=false',
      'grant',
      'rowUpdate:PROVISIONED:none',
    ]);
    expect(engine.verifyLogin).toHaveBeenCalledWith(ADDR, CRED);
    expect(engine.grantJmapDelegation).toHaveBeenCalledWith(ADDR, PRINCIPAL);
    expect(engine.ensureAccount).not.toHaveBeenCalled();
    expect(view.provision_state).toBe('PROVISIONED');
    expect(rows[0]).toMatchObject({
      emailAddress: ADDR,
      inboundCursor: '2026-12-20T10:00:00.000Z',
      active: true,
      workspaceId: WS,
    });
    // One audit row per phase, each with actor, workspace and address.
    expect(audits).toEqual([
      `PROVISION_REQUESTED|${OWNER_UID}|${WS}|adopt-engine-account started address=${ADDR}`,
      `PROVISION_APPLIED|${OWNER_UID}|${WS}|adopt-engine-account done address=${ADDR}`,
    ]);
    // Our own fresh password is not the credential and is nowhere recorded.
    expect(setPasswordArgs[0]).not.toBe(CRED);
    expect(setPasswordArgs[0].length).toBeGreaterThanOrEqual(32);
    expect(everything(view)).not.toContain(CRED);
    expect(everything(view)).not.toContain(setPasswordArgs[0]);
  });

  it('switch off: 404 before any work (no database, no engine call)', async () => {
    process.env.ADOPT_ENGINE_ACCOUNT_ENABLED = 'false';
    await expect(build().adoptEngineAccount(WS, OWNER_UID, input())).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(prisma.withWorkspace).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(engine.isConfigured).not.toHaveBeenCalled();
  });

  describe('refused callers of the owner check: 403, no engine call, no row', () => {
    it.each([
      ['an ADMIN', WorkspaceRole.ADMIN, OWNER_UID],
      ['a MEMBER', WorkspaceRole.MEMBER, OWNER_UID],
      ['no membership', null, OWNER_UID],
      ['a service caller without a user key', WorkspaceRole.OWNER, null],
    ])('%s', async (_n, role, uid) => {
      ownerRole = role as WorkspaceRole | null;
      await expect(build().adoptEngineAccount(WS, uid, input())).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(calls).toEqual([]);
      expect(engine.verifyLogin).not.toHaveBeenCalled();
      expect(tx.mailboxAccount.create).not.toHaveBeenCalled();
    });

    it('a suspended owner', async () => {
      tx.membership.findUnique.mockResolvedValue({
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.SUSPENDED,
      });
      await expect(build().adoptEngineAccount(WS, OWNER_UID, input())).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(calls).toEqual([]);
    });
  });

  describe('a database failure is a 503 and one log line, never a 403', () => {
    it.each(['user', 'membership'])('owner check fails on %s', async (which) => {
      dbFailOn = which;
      const err: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.getStatus()).toBe(503);
      const mine = logs.filter((l) => l.includes('adopt:'));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toBe(`adopt: database unavailable (Error) workspace=${WS}`);
      expect(everything(err.getResponse())).not.toContain('postgresql://');
      expect(calls).toEqual([]);
    });

    it('the owner transaction itself cannot open', async () => {
      prisma.withWorkspace.mockRejectedValueOnce(new TypeError('connect ECONNREFUSED'));
      const err: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(err.getStatus()).toBe(503);
      expect(logs.filter((l) => l.includes('adopt:'))).toEqual([
        `adopt: database unavailable (TypeError) workspace=${WS}`,
      ]);
    });

    it('the started-audit write fails: 503, the engine is never called', async () => {
      dbFailOn = 'audit';
      const err: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(err.getStatus()).toBe(503);
      expect(engine.verifyLogin).not.toHaveBeenCalled();
    });
  });

  it('wrong credential: 403 with the neutral text, nothing written, no password changed', async () => {
    engine.verifyLogin.mockResolvedValue('invalid');
    const err: any = await build()
      .adoptEngineAccount(WS, OWNER_UID, input())
      .catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.message).toBe('That credential was not accepted for this address.');
    expect(engine.setPassword).not.toHaveBeenCalled();
    expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
    expect(tx.mailboxAccount.create).not.toHaveBeenCalled();
    expect(audits).toEqual([
      expect.stringContaining('adopt-engine-account started'),
      expect.stringContaining('adopt-engine-account refused reason=bad_credential'),
    ]);
    expect(everything(err.getResponse())).not.toContain(CRED);
  });

  it('the engine cannot answer the proof: 503, nothing written, no password changed', async () => {
    engine.verifyLogin.mockResolvedValue('unavailable');
    const err: any = await build()
      .adoptEngineAccount(WS, OWNER_UID, input())
      .catch((e) => e);
    expect(err.getStatus()).toBe(503);
    expect(engine.setPassword).not.toHaveBeenCalled();
    expect(tx.mailboxAccount.create).not.toHaveBeenCalled();
  });

  it('engine not configured: 503 before anything', async () => {
    engine.isConfigured.mockReturnValue(false);
    await expect(build().adoptEngineAccount(WS, OWNER_UID, input())).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(engine.verifyLogin).not.toHaveBeenCalled();
  });

  describe('an address this install already holds: one neutral 409, before any proof', () => {
    it('held by another workspace (active or not: the lookup is not filtered by either)', async () => {
      held = { id: 'other-ws-row' };
      const err: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toBe('That address cannot be adopted here.');
      const where = prisma.systemClient.mailboxAccount.findFirst.mock.calls[0][0].where;
      expect(where).toEqual({ emailAddress: { equals: ADDR, mode: 'insensitive' } });
      expect(engine.verifyLogin).not.toHaveBeenCalled();
      expect(engine.setPassword).not.toHaveBeenCalled();
    });

    it('held by this very workspace answers the same text', async () => {
      held = { id: 'same-ws-row' };
      const a: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(a.getResponse()).toEqual(
        new ConflictException('That address cannot be adopted here.').getResponse(),
      );
    });

    it('a unique-index loss at the row write maps to the same neutral 409', async () => {
      const { Prisma } = jest.requireActual('@prisma/client');
      tx.mailboxAccount.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
      );
      const err: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toBe('That address cannot be adopted here.');
    });
  });

  it('a domain not bound and verified for this workspace is refused before the proof', async () => {
    tx.mailDomain.findFirst.mockResolvedValue(null);
    await expect(build().adoptEngineAccount(WS, OWNER_UID, input())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(engine.verifyLogin).not.toHaveBeenCalled();
  });

  describe('each step failing on its own', () => {
    it('rotation fails: nothing written, 503, the grant never runs', async () => {
      engine.setPassword.mockResolvedValue({ provisioned: false, reason: 'HTTP 500' });
      const err: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(err.getStatus()).toBe(503);
      expect(tx.mailboxAccount.create).not.toHaveBeenCalled();
      expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
      expect(audits[1]).toContain('refused reason=rotate_failed');
    });

    it('the row write fails after rotation: the transaction rolls back (503), no grant', async () => {
      tx.mailboxAccount.create.mockRejectedValue(new Error('disk full'));
      const err: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(err.getStatus()).toBe(503);
      expect(engine.setPassword).toHaveBeenCalledTimes(1);
      expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
    });

    it('the grant fails: row stays REGISTERED, inactive, with a reason; 502 tells the owner what to do', async () => {
      engine.grantJmapDelegation.mockResolvedValue({ provisioned: false, reason: 'HTTP 500' });
      const err: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadGatewayException);
      expect(err.getResponse()).toMatchObject({
        state: 'REGISTERED',
        reason: 'delegation_grant_failed',
      });
      expect(err.getResponse().message).toContain('delete this mailbox');
      expect(rows[0]).toMatchObject({
        provisionState: 'REGISTERED',
        active: false,
        adoptHoldReason: 'delegation_grant_failed',
      });
      expect(calls).not.toContain('rowUpdate:PROVISIONED:none');
      expect(audits[1]).toContain('held reason=delegation_grant_failed');
    });

    it('no suite principal: held without an engine grant call', async () => {
      engine.jmapPrincipal.mockReturnValue(null);
      const err: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadGatewayException);
      expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
      expect(rows[0]).toMatchObject({ active: false, adoptHoldReason: 'no_suite_principal' });
    });

    it('the PROVISIONED flip fails: rolled back, 503', async () => {
      tx.mailboxAccount.update.mockRejectedValue(new Error('conn reset'));
      const err: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(err).toBeInstanceOf(HttpException);
      expect(err.getStatus()).toBe(503);
    });
  });

  it('a lock wait that times out is a 503, nothing else happens', async () => {
    tx.$executeRaw.mockRejectedValue(new Error('canceling statement due to lock timeout'));
    const err: any = await build()
      .adoptEngineAccount(WS, OWNER_UID, input())
      .catch((e) => e);
    expect(err.getStatus()).toBe(503);
    expect(engine.verifyLogin).not.toHaveBeenCalled();
  });

  it('with no cursor given the row carries none (the target baselines)', async () => {
    await build().adoptEngineAccount(WS, OWNER_UID, input({ inboundCursor: undefined }));
    expect(rows[0].inboundCursor).toBeNull();
  });

  it('the credential is in no captured log line, audit row or answer on any path', async () => {
    const answers: unknown[] = [];
    answers.push(await build().adoptEngineAccount(WS, OWNER_UID, input()));
    for (const setup of [
      () => engine.verifyLogin.mockResolvedValueOnce('invalid'),
      () => engine.verifyLogin.mockResolvedValueOnce('unavailable'),
      () => engine.setPassword.mockResolvedValueOnce({ provisioned: false, reason: 'x' }),
      () => engine.grantJmapDelegation.mockResolvedValueOnce({ provisioned: false, reason: 'x' }),
      () => {
        held = { id: 'x' };
      },
    ]) {
      held = null;
      rows.length = 0;
      setup();
      const e: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((x) => x);
      answers.push(e.getResponse?.() ?? String(e));
      answers.push(e.message);
    }
    const blob = JSON.stringify([logs, audits, answers, tx.mailboxAccount.create.mock.calls]);
    expect(blob).not.toContain(CRED);
    for (const pw of setPasswordArgs) expect(blob).not.toContain(pw);
  });
});
