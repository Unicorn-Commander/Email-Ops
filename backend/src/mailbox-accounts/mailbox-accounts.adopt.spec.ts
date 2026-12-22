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
    revokeJmapDelegation: jest.Mock;
    jmapPrincipal: jest.Mock;
    ensureAccount: jest.Mock;
  };
  let tx: any;
  let prisma: any;
  let held: Record<string, any> | null;
  let txOpen: boolean;
  let engineCallsInTx: string[];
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
    txOpen = false;
    engineCallsInTx = [];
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
        if (txOpen) engineCallsInTx.push('setPassword');
        setPasswordArgs.push(pw);
        return { provisioned: true, reason: null };
      }),
      grantJmapDelegation: jest.fn(async () => {
        calls.push('grant');
        if (txOpen) engineCallsInTx.push('grant');
        return { provisioned: true, reason: null };
      }),
      revokeJmapDelegation: jest.fn(async () => {
        calls.push('revoke');
        if (txOpen) engineCallsInTx.push('revoke');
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
      withWorkspace: jest.fn(async (_w: string, _u: string | null, fn: any) => {
        txOpen = true;
        try {
          return await fn(tx);
        } finally {
          txOpen = false;
        }
      }),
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
      'rowCreate:REGISTERED:active=false',
      'setPassword',
      'grant',
      'rowUpdate:PROVISIONED:none',
    ]);
    // The row is created with its hold reason BEFORE the rotation; the
    // password and the grant are never set inside a database transaction.
    expect(tx.mailboxAccount.create.mock.calls[0][0].data.adoptHoldReason).toBe('rotating');
    expect(engineCallsInTx).toEqual([]);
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
      // A refused owner check leaves exactly one audit row.
      expect(audits).toEqual([
        `PROVISION_FAILED|${uid}|${WS}|adopt-engine-account refused reason=not_owner address=${ADDR}`,
      ]);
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
      held = {
        id: 'same-ws-row',
        workspaceId: WS,
        provisionState: 'PROVISIONED',
        active: true,
        adoptHoldReason: null,
      };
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

  describe('each step failing on its own (the password is never lost silently)', () => {
    const run = (over: Record<string, unknown> = {}) =>
      build()
        .adoptEngineAccount(WS, OWNER_UID, input(over))
        .catch((e) => e);
    const upd = (isProv: boolean) => (a: any) => {
      const d = a.data;
      if (isProv && d.provisionState === 'PROVISIONED') throw new Error('conn reset');
      Object.assign(rows[0], d);
      calls.push(`rowUpdate:${d.provisionState ?? '-'}:${d.adoptHoldReason ?? 'none'}`);
      return rows[0];
    };

    it('the row create fails BEFORE the rotation: 503, nothing changed (true), no password set', async () => {
      tx.mailboxAccount.create.mockRejectedValue(new Error('disk full'));
      const err: any = await run();
      expect(err.getStatus()).toBe(503);
      expect(err.message).toContain('Nothing was changed');
      expect(engine.setPassword).not.toHaveBeenCalled();
      expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
      expect(audits[1]).toContain('refused reason=database_unavailable');
    });

    it('a unique-index loss (P2002) at the create: neutral 409, no password set', async () => {
      const { Prisma } = jest.requireActual('@prisma/client');
      tx.mailboxAccount.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
      );
      const err: any = await run();
      expect(err).toBeInstanceOf(ConflictException);
      expect(engine.setPassword).not.toHaveBeenCalled();
    });

    it.each([
      [
        'answers no',
        () => engine.setPassword.mockResolvedValue({ provisioned: false, reason: 'x' }),
      ],
      ['times out (throws)', () => engine.setPassword.mockRejectedValue(new Error('timeout'))],
    ])(
      'the rotation %s: 503 with its own code, the row stays held, no grant',
      async (_n, setup) => {
        setup();
        const err: any = await run();
        expect(err.getStatus()).toBe(503);
        expect(err.getResponse()).toMatchObject({
          code: 'adopt_rotation_unconfirmed',
          state: 'REGISTERED',
        });
        expect(err.getResponse().message).toContain('may or may not still work');
        expect(err.getResponse().message).toContain('Repeat the same request from this workspace');
        expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
        expect(rows[0]).toMatchObject({
          provisionState: 'REGISTERED',
          active: false,
          adoptHoldReason: 'rotate_unconfirmed',
        });
        expect(audits[1]).toContain('refused reason=rotate_failed');
      },
    );

    it.each([
      [
        'answers no',
        () => engine.grantJmapDelegation.mockResolvedValue({ provisioned: false, reason: 'x' }),
      ],
      [
        'times out (throws)',
        () => engine.grantJmapDelegation.mockRejectedValue(new Error('timeout')),
      ],
    ])(
      'the grant %s: rotated_then_failed (502), the row stays REGISTERED and held',
      async (_n, setup) => {
        setup();
        const err: any = await run();
        expect(err).toBeInstanceOf(BadGatewayException);
        expect(err.getResponse()).toMatchObject({
          code: 'adopt_rotated_then_failed',
          state: 'REGISTERED',
          reason: 'delegation_grant_failed',
        });
        const text = err.getResponse().message;
        expect(text).toContain('password WAS changed');
        expect(text).toContain('no person has seen');
        expect(text).toContain('Repeat the same request from this workspace');
        expect(text).not.toContain('Nothing was changed');
        expect(rows[0]).toMatchObject({
          provisionState: 'REGISTERED',
          active: false,
          adoptHoldReason: 'delegation_grant_failed',
        });
        expect(calls).not.toContain('rowUpdate:PROVISIONED:none');
        expect(audits[1]).toContain(
          'refused reason=rotated_then_failed detail=delegation_grant_failed',
        );
      },
    );

    it('no suite principal: held without an engine grant call', async () => {
      engine.jmapPrincipal.mockReturnValue(null);
      const err: any = await run();
      expect(err).toBeInstanceOf(BadGatewayException);
      expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
      expect(rows[0]).toMatchObject({ active: false, adoptHoldReason: 'no_suite_principal' });
    });

    it('the PROVISIONED update fails: rotated_then_failed, the grant is taken back', async () => {
      tx.mailboxAccount.update.mockImplementation(upd(true));
      const err: any = await run();
      expect(err).toBeInstanceOf(BadGatewayException);
      expect(err.getResponse()).toMatchObject({
        code: 'adopt_rotated_then_failed',
        reason: 'provision_update_failed',
      });
      expect(engine.revokeJmapDelegation).toHaveBeenCalledTimes(1);
      expect(engine.revokeJmapDelegation).toHaveBeenCalledWith(ADDR, PRINCIPAL);
      expect(calls.indexOf('revoke')).toBeGreaterThan(calls.indexOf('grant'));
      expect(rows[0]).toMatchObject({ provisionState: 'REGISTERED', active: false });
      expect(audits[1]).toContain('rotated_then_failed detail=provision_update_failed');
    });

    it('the grant could not be taken back: the committed row says the grant exists', async () => {
      tx.mailboxAccount.update.mockImplementation(upd(true));
      engine.revokeJmapDelegation.mockResolvedValue({ provisioned: false, reason: 'x' });
      const err: any = await run();
      expect(err.getStatus()).toBe(502);
      expect(rows[0].adoptHoldReason).toBe('delegation_granted');
    });

    it('toViewOne throws, then the repeat from this workspace succeeds (resume)', async () => {
      const svc = build();
      jest.spyOn(svc as any, 'toViewOne').mockRejectedValueOnce(new Error('view broke'));
      const first: any = await svc.adoptEngineAccount(WS, OWNER_UID, input()).catch((e) => e);
      expect(first).toBeInstanceOf(BadGatewayException);
      expect(first.getResponse().reason).toBe('provision_update_failed');
      expect(engine.setPassword).toHaveBeenCalledTimes(1);

      // The first run left the committed row; the repeat finds it and resumes.
      // (the fake tx does not roll back; a real one leaves exactly this row)
      Object.assign(rows[0], {
        provisionState: 'REGISTERED',
        active: false,
        adoptHoldReason: 'provision_update_failed',
      });
      held = { ...rows[0], workspaceId: WS };
      tx.mailboxAccount.create.mockClear();
      engine.verifyLogin.mockClear();
      const view = await svc.adoptEngineAccount(
        WS,
        OWNER_UID,
        input({ credential: 'ignored-now' }),
      );
      expect(view.provision_state).toBe('PROVISIONED');
      expect(tx.mailboxAccount.create).not.toHaveBeenCalled();
      expect(engine.verifyLogin).not.toHaveBeenCalled();
      expect(engine.setPassword).toHaveBeenCalledTimes(2);
      expect(rows[0]).toMatchObject({ provisionState: 'PROVISIONED', active: true });
      expect(rows).toHaveLength(1);
    });

    it("another workspace's half-finished row is never resumed: neutral 409, no engine call", async () => {
      held = {
        id: 'r',
        workspaceId: 'other-ws',
        provisionState: 'REGISTERED',
        active: false,
        adoptHoldReason: 'rotating',
      };
      const err: any = await run();
      expect(err).toBeInstanceOf(ConflictException);
      expect(engine.verifyLogin).not.toHaveBeenCalled();
      expect(engine.setPassword).not.toHaveBeenCalled();
    });

    it.each([
      [
        'PROVISIONED and active',
        { provisionState: 'PROVISIONED', active: true, adoptHoldReason: null },
      ],
      [
        'REGISTERED with no hold reason',
        { provisionState: 'REGISTERED', active: false, adoptHoldReason: null },
      ],
      [
        'REGISTERED but active',
        { provisionState: 'REGISTERED', active: true, adoptHoldReason: 'rotating' },
      ],
      [
        'an unknown hold reason',
        { provisionState: 'REGISTERED', active: false, adoptHoldReason: 'other' },
      ],
    ])("this workspace's own row that is %s is not resumable: 409", async (_n, st) => {
      held = { id: 'r', workspaceId: WS, ...st };
      const err: any = await run();
      expect(err).toBeInstanceOf(ConflictException);
      expect(engine.setPassword).not.toHaveBeenCalled();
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
