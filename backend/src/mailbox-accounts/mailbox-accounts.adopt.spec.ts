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
  let dbNow: number;
  let failProvisioned: boolean;
  let updateManyHook: ((a: any) => void) | null;
  let txOpen: boolean;
  let engineCallsInTx: string[];
  let ownerRole: WorkspaceRole | null;
  let dbFailOn: string | null;
  let beforeRotateHook: (() => void) | null;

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
    dbNow = Date.parse('2026-12-22T12:00:00.000Z');
    failProvisioned = false;
    updateManyHook = null;
    txOpen = false;
    engineCallsInTx = [];
    ownerRole = WorkspaceRole.OWNER;
    dbFailOn = null;
    beforeRotateHook = null;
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
      $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...vals: any[]) => {
        if (/pg_advisory/.test(strings.join('?'))) {
          calls.push('lock');
          return 1;
        }
        // The claim: UPDATE ... SET hold 'rotating', run id, claimed-at = now()
        const [runId, rowId] = vals;
        const row = rows.find((r) => r.id === rowId);
        if (!row || row.provisionState !== 'REGISTERED' || row.active) return 0;
        calls.push('claim');
        Object.assign(row, {
          adoptHoldReason: 'rotating',
          adoptRunId: runId,
          adoptClaimedAt: new Date(dbNow),
        });
        return 1;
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
        count: jest.fn(async ({ where }: any = {}) => {
          if (where?.adoptRunId !== undefined) {
            beforeRotateHook?.();
            return rows.filter(
              (r) =>
                r.id === where.id &&
                r.adoptRunId === where.adoptRunId &&
                r.provisionState === where.provisionState,
            ).length;
          }
          return rows.length;
        }),
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => {
          calls.push(`rowCreate:${data.provisionState}:active=${data.active}`);
          const row = {
            id: 'mb1',
            createdAt: new Date(dbNow),
            updatedAt: new Date(dbNow),
            adoptRunId: null,
            adoptClaimedAt: null,
            adoptRotatedAt: null,
            ...data,
          };
          rows.push(row);
          return row;
        }),
        findUniqueOrThrow: jest.fn(async ({ where }: any) => rows.find((r) => r.id === where.id)),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (data.provisionState === 'PROVISIONED' && failProvisioned)
            throw new Error('conn reset');
          updateManyHook?.({ where, data });
          const row = rows.find(
            (r) =>
              r.id === where.id &&
              r.provisionState === where.provisionState &&
              r.adoptRunId === where.adoptRunId,
          );
          calls.push(`rowUpdate:${data.provisionState ?? '-'}:${data.adoptHoldReason ?? 'none'}`);
          if (!row) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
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
        // A database failure rolls the transaction back (a refusal of ours
        // leaves what earlier, committed transactions wrote).
        const snap = rows.map((r) => ({ ...r }));
        try {
          return await fn(tx);
        } catch (e) {
          if (!(e instanceof HttpException)) {
            for (const r of rows)
              Object.assign(
                r,
                snap.find((x) => x.id === r.id),
              );
          }
          throw e;
        } finally {
          txOpen = false;
        }
      }),
      systemClient: {
        mailboxAccount: {
          findMany: jest.fn(async () => {
            calls.push('heldCheck');
            return rows.filter((r) => r.emailAddress.toLowerCase() === ADDR);
          }),
        },
        $queryRaw: jest.fn(async (_s: unknown, id: string) => {
          const r = rows.find((x) => x.id === id);
          return r
            ? [
                {
                  row_s: (dbNow - new Date(r.createdAt).getTime()) / 1000,
                  claim_s: r.adoptClaimedAt
                    ? (dbNow - new Date(r.adoptClaimedAt).getTime()) / 1000
                    : null,
                },
              ]
            : [];
        }),
      },
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (flag === undefined) delete process.env.ADOPT_ENGINE_ACCOUNT_ENABLED;
    else process.env.ADOPT_ENGINE_ACCOUNT_ENABLED = flag;
  });

  const HOUR = 3_600_000;
  /** A row already on the install (any workspace, any state); the default is a held own row. */
  const seed = (over: Record<string, unknown> = {}) => {
    const row = {
      id: 'mb1',
      workspaceId: WS,
      emailAddress: ADDR,
      provisionState: 'REGISTERED',
      active: false,
      adoptHoldReason: 'delegation_grant_failed',
      adoptRunId: null,
      adoptClaimedAt: null,
      // The fact column: null only when the rotation was never confirmed.
      adoptRotatedAt: null as Date | null,
      isDefault: false,
      createdAt: new Date(dbNow - HOUR),
      updatedAt: new Date(dbNow - HOUR),
      ...over,
    };
    if (
      !('adoptRotatedAt' in over) &&
      !['rotating', 'rotate_unconfirmed'].includes(row.adoptHoldReason as string)
    )
      row.adoptRotatedAt = new Date(dbNow - HOUR);
    rows.push(row);
    return row;
  };

  const everything = (answer: unknown) =>
    JSON.stringify([logs, audits, answer, tx.mailboxAccount.create.mock.calls]);

  // The whole answer of a failed rotation: tests assert the entire sentence,
  // so a broken join of the start-over sentence cannot hide in a part of it.
  const ROTATION_UNCONFIRMED_MESSAGE =
    'The mail engine did not confirm the password change. The old credential may or ' +
    'may not still work. The mailbox is registered but NOT active. ' +
    'To resume, repeat the same request from this workspace with the credential ' +
    'the source showed; if that is no longer accepted, delete this mailbox, release ' +
    'it again on the source, then adopt again with the new one-time credential.';

  it('happy path: the engine and the row are touched in exactly the designed order', async () => {
    const view = await build().adoptEngineAccount(WS, OWNER_UID, input());
    expect(calls).toEqual([
      'lockTimeout',
      'lock',
      'heldCheck',
      'verifyLogin',
      'rowCreate:REGISTERED:active=false',
      'claim',
      'setPassword',
      'rowUpdate:-:rotated',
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
      seed({ workspaceId: 'other-ws' });
      const err: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toBe('That address cannot be adopted here.');
      const where = prisma.systemClient.mailboxAccount.findMany.mock.calls[0][0].where;
      expect(where).toEqual({ emailAddress: { equals: ADDR, mode: 'insensitive' } });
      expect(engine.verifyLogin).not.toHaveBeenCalled();
      expect(engine.setPassword).not.toHaveBeenCalled();
    });

    it('held by this very workspace and active answers the same text', async () => {
      seed({ provisionState: 'PROVISIONED', active: true, adoptHoldReason: null });
      const a: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(a.getResponse()).toEqual(
        new ConflictException('That address cannot be adopted here.').getResponse(),
      );
    });

    it('two rows of the address (own held row and another) are never resumed', async () => {
      seed();
      seed({ id: 'mb2', workspaceId: 'other-ws' });
      const a: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      expect(a.message).toBe('That address cannot be adopted here.');
      expect(engine.setPassword).not.toHaveBeenCalled();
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
        expect(err.getResponse().message).toBe(ROTATION_UNCONFIRMED_MESSAGE);
        expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
        expect(rows[0]).toMatchObject({
          provisionState: 'REGISTERED',
          active: false,
          adoptHoldReason: 'rotate_unconfirmed',
          adoptRunId: null,
          adoptClaimedAt: null,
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
        expect(text).toContain('nobody holds');
        expect(text).toContain('this install included');
        expect(text).toContain('app password');
        expect(text).not.toContain('no person has seen');
        expect(text).not.toContain('Nothing was changed');
        expect(rows[0]).toMatchObject({
          provisionState: 'REGISTERED',
          active: false,
          adoptHoldReason: 'delegation_grant_failed',
          adoptRunId: null,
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
      failProvisioned = true;
      const err: any = await run();
      expect(err).toBeInstanceOf(BadGatewayException);
      expect(err.getResponse()).toMatchObject({
        code: 'adopt_rotated_then_failed',
        reason: 'provision_update_failed',
      });
      expect(engine.revokeJmapDelegation).toHaveBeenCalledTimes(1);
      expect(engine.revokeJmapDelegation).toHaveBeenCalledWith(ADDR, PRINCIPAL);
      expect(calls.indexOf('revoke')).toBeGreaterThan(calls.indexOf('grant'));
      expect(rows[0]).toMatchObject({
        provisionState: 'REGISTERED',
        active: false,
        adoptHoldReason: 'provision_update_failed',
        adoptRunId: null,
      });
      expect(audits[1]).toContain('rotated_then_failed detail=provision_update_failed');
    });

    it('the grant could not be taken back: the committed row says the grant exists', async () => {
      failProvisioned = true;
      engine.revokeJmapDelegation.mockResolvedValue({ provisioned: false, reason: 'x' });
      const err: any = await run();
      expect(err.getStatus()).toBe(502);
      expect(rows[0].adoptHoldReason).toBe('delegation_granted');
    });

    it('toViewOne throws, then the repeat from this workspace succeeds (resume, no proof)', async () => {
      const svc = build();
      jest.spyOn(svc as any, 'toViewOne').mockRejectedValueOnce(new Error('view broke'));
      const first: any = await svc.adoptEngineAccount(WS, OWNER_UID, input()).catch((e) => e);
      expect(first).toBeInstanceOf(BadGatewayException);
      expect(first.getResponse().reason).toBe('provision_update_failed');
      expect(engine.setPassword).toHaveBeenCalledTimes(1);
      expect(rows[0]).toMatchObject({ provisionState: 'REGISTERED', active: false });

      tx.mailboxAccount.create.mockClear();
      engine.verifyLogin.mockClear();
      const view = await svc.adoptEngineAccount(WS, OWNER_UID, input({ credential: 'ignored' }));
      expect(view.provision_state).toBe('PROVISIONED');
      expect(tx.mailboxAccount.create).not.toHaveBeenCalled();
      expect(engine.verifyLogin).not.toHaveBeenCalled();
      expect(engine.setPassword).toHaveBeenCalledTimes(2);
      expect(rows[0]).toMatchObject({
        provisionState: 'PROVISIONED',
        active: true,
        adoptHoldReason: null,
        adoptRunId: null,
      });
      expect(rows).toHaveLength(1);
    });

    it('any active OWNER of the workspace may resume, not only the one who started', async () => {
      seed({ ownerKey: 'kc-first-owner' });
      const view = await build().adoptEngineAccount(WS, 'kc-second-owner', input());
      expect(view.provision_state).toBe('PROVISIONED');
      expect(audits[0]).toContain('kc-second-owner');
    });

    it("another workspace's half-finished row is never resumed: neutral 409, no engine call", async () => {
      seed({ workspaceId: 'other-ws', adoptHoldReason: 'rotating' });
      const err: any = await run();
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toBe('That address cannot be adopted here.');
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
    ])("this workspace's own row that is %s is not resumable: 409", async (_n, st) => {
      seed(st);
      const err: any = await run();
      expect(err).toBeInstanceOf(ConflictException);
      expect(engine.setPassword).not.toHaveBeenCalled();
    });
  });

  describe('the resume rules: a proof only when the rotation is unknown, 24 hours at most', () => {
    const run = (over: Record<string, unknown> = {}) =>
      build()
        .adoptEngineAccount(WS, OWNER_UID, input(over))
        .catch((e) => e);
    const SENTENCE =
      'Delete this mailbox, release it again on the source, then adopt again with the new one-time credential.';
    const KNOWN = [
      'delegation_grant_failed',
      'no_suite_principal',
      'provision_update_failed',
      'delegation_granted',
    ];
    const UNKNOWN = ['rotating', 'rotate_unconfirmed'];

    it.each(KNOWN)(
      '%s at 23 hours resumes without a proof (even a wrong credential)',
      async (code) => {
        seed({ adoptHoldReason: code, createdAt: new Date(dbNow - 23 * HOUR) });
        engine.verifyLogin.mockResolvedValue('invalid');
        const view: any = await run({ credential: 'whatever' });
        expect(view.provision_state).toBe('PROVISIONED');
        expect(engine.verifyLogin).not.toHaveBeenCalled();
        expect(engine.setPassword).toHaveBeenCalledTimes(1);
      },
    );

    it.each([...KNOWN, ...UNKNOWN])(
      '%s at 25 hours is refused with the sentence, no engine call',
      async (code) => {
        seed({ adoptHoldReason: code, createdAt: new Date(dbNow - 25 * HOUR) });
        const err: any = await run();
        expect(err).toBeInstanceOf(ConflictException);
        expect(err.message).toBe(`That address cannot be adopted here.${' '}${SENTENCE}`);
        expect(engine.verifyLogin).not.toHaveBeenCalled();
        expect(engine.setPassword).not.toHaveBeenCalled();
        expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
        expect(engine.revokeJmapDelegation).not.toHaveBeenCalled();
      },
    );

    it("the age of another workspace's expired row is not revealed: neutral text only", async () => {
      seed({ workspaceId: 'other-ws', createdAt: new Date(dbNow - 25 * HOUR) });
      const err: any = await run();
      expect(err.message).toBe('That address cannot be adopted here.');
    });

    it.each(UNKNOWN)(
      '%s at 23 hours needs a fresh proof: a wrong credential is refused, NO engine write',
      async (code) => {
        seed({
          adoptHoldReason: code,
          createdAt: new Date(dbNow - 23 * HOUR),
          adoptClaimedAt: null,
        });
        engine.verifyLogin.mockResolvedValue('invalid');
        const err: any = await run({ credential: 'somebody-changed-it' });
        expect(err).toBeInstanceOf(ForbiddenException);
        expect(err.message).toBe(`That credential was not accepted for this address. ${SENTENCE}`);
        expect(engine.verifyLogin).toHaveBeenCalledWith(ADDR, 'somebody-changed-it');
        expect(engine.setPassword).not.toHaveBeenCalled();
        expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
        expect(engine.revokeJmapDelegation).not.toHaveBeenCalled();
        expect(rows[0].adoptRunId).toBeNull();
      },
    );

    it.each(UNKNOWN)(
      '%s at 23 hours with the right credential resumes and finishes',
      async (code) => {
        seed({ adoptHoldReason: code, createdAt: new Date(dbNow - 23 * HOUR) });
        const view: any = await run();
        expect(view.provision_state).toBe('PROVISIONED');
        expect(calls.filter((c) => c === 'verifyLogin')).toHaveLength(1);
        expect(calls.indexOf('verifyLogin')).toBeLessThan(calls.indexOf('setPassword'));
        expect(engine.setPassword).toHaveBeenCalledTimes(1);
        expect(rows[0]).toMatchObject({ active: true, adoptRunId: null, adoptHoldReason: null });
      },
    );

    it('rotate_unconfirmed with the engine unable to answer the proof: 503, nothing written', async () => {
      seed({ adoptHoldReason: 'rotate_unconfirmed' });
      engine.verifyLogin.mockResolvedValue('unavailable');
      const err: any = await run();
      expect(err.getStatus()).toBe(503);
      expect(engine.setPassword).not.toHaveBeenCalled();
    });

    it('a claim younger than 120 seconds: the owner of the workspace is told to wait', async () => {
      seed({
        adoptHoldReason: 'rotating',
        adoptRunId: 'run-a',
        adoptClaimedAt: new Date(dbNow - 30_000),
      });
      const err: any = await run();
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toBe('This adoption is still running. Try again in two minutes.');
      expect(engine.setPassword).not.toHaveBeenCalled();
      expect(rows[0].adoptRunId).toBe('run-a');
    });

    it("a claim younger than 120 seconds on ANOTHER workspace's row: the neutral text", async () => {
      seed({
        workspaceId: 'other-ws',
        adoptHoldReason: 'rotating',
        adoptRunId: 'run-a',
        adoptClaimedAt: new Date(dbNow - 30_000),
      });
      const err: any = await run();
      expect(err.message).toBe('That address cannot be adopted here.');
    });

    it('a claim older than 120 seconds is taken over (a crashed run), with a fresh proof', async () => {
      seed({
        adoptHoldReason: 'rotating',
        adoptRunId: 'run-dead',
        adoptClaimedAt: new Date(dbNow - 121_000),
      });
      const view: any = await run();
      expect(view.provision_state).toBe('PROVISIONED');
      expect(engine.verifyLogin).toHaveBeenCalledTimes(1);
    });
  });

  describe('one run at a time, and the loser writes nothing', () => {
    it('two resumes at once: one 200, one 409, one setPassword, one grant, no run id left', async () => {
      seed({ adoptHoldReason: 'delegation_grant_failed' });
      // The first run is held inside setPassword while the second arrives.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      engine.setPassword.mockImplementation(async (_a: string, pw: string) => {
        calls.push('setPassword');
        setPasswordArgs.push(pw);
        await gate;
        return { provisioned: true, reason: null };
      });
      const svc = build();
      const first = svc.adoptEngineAccount(WS, OWNER_UID, input());
      await new Promise((r) => setImmediate(r));
      const second: any = await svc.adoptEngineAccount(WS, OWNER_UID, input()).catch((e) => e);
      expect(second).toBeInstanceOf(ConflictException);
      expect(second.message).toBe('This adoption is still running. Try again in two minutes.');
      release();
      const view = await first;
      expect(view.provision_state).toBe('PROVISIONED');
      expect(engine.setPassword).toHaveBeenCalledTimes(1);
      expect(engine.grantJmapDelegation).toHaveBeenCalledTimes(1);
      expect(engine.revokeJmapDelegation).not.toHaveBeenCalled();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        provisionState: 'PROVISIONED',
        active: true,
        adoptHoldReason: null,
        adoptRunId: null,
      });
    });

    it('a run that lost the row (stale claim taken over) answers 409 and never revokes', async () => {
      seed({ adoptHoldReason: 'delegation_grant_failed' });
      // Run 1 sits inside the grant; its claim goes stale; run 2 takes over.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      engine.grantJmapDelegation.mockImplementationOnce(async () => {
        calls.push('grant');
        await gate;
        return { provisioned: true, reason: null };
      });
      const svc = build();
      const first = svc.adoptEngineAccount(WS, OWNER_UID, input()).catch((e) => e);
      await new Promise((r) => setImmediate(r));
      dbNow += 130_000; // the database clock moves past the 120 second claim
      // run 2 is a resume of a row in code 'rotating' (run 1's claim): needs a proof
      const second: any = await svc.adoptEngineAccount(WS, OWNER_UID, input());
      expect(second.provision_state).toBe('PROVISIONED');
      release();
      const loser: any = await first;
      expect(loser).toBeInstanceOf(ConflictException);
      expect(loser.getResponse()).toMatchObject({ code: 'adopt_run_superseded' });
      expect(engine.revokeJmapDelegation).not.toHaveBeenCalled();
      expect(rows[0]).toMatchObject({
        provisionState: 'PROVISIONED',
        active: true,
        adoptRunId: null,
      });
      expect(audits.some((a) => a.includes('refused reason=run_superseded'))).toBe(true);
    });

    it('the loser of a failed transaction C does not revoke either', async () => {
      seed({ adoptHoldReason: 'delegation_grant_failed' });
      failProvisioned = true;
      // Another run claims the row while this one is between its failing write and the revoke.
      updateManyHook = ({ data }) => {
        if (data.adoptHoldReason === 'provision_update_failed') {
          rows[0].adoptRunId = 'someone-else';
        }
      };
      const err: any = await build()
        .adoptEngineAccount(WS, OWNER_UID, input())
        .catch((e) => e);
      // the hook ran before the match, so the guarded hold write lost
      expect(err).toBeInstanceOf(ConflictException);
      expect(engine.revokeJmapDelegation).not.toHaveBeenCalled();
      expect(rows[0].adoptRunId).toBe('someone-else');
    });
  });

  describe('the fact column adoptRotatedAt decides the proof, the hold code decides nothing', () => {
    const run = (over: Record<string, unknown> = {}) =>
      build()
        .adoptEngineAccount(WS, OWNER_UID, input(over))
        .catch((e) => e);

    it('a hold code of the unknown kind with the fact set resumes with no proof', async () => {
      seed({ adoptHoldReason: 'rotating', adoptRotatedAt: new Date(dbNow - HOUR) });
      engine.verifyLogin.mockResolvedValue('invalid');
      const view: any = await run({ credential: 'not-needed' });
      expect(view.provision_state).toBe('PROVISIONED');
      expect(engine.verifyLogin).not.toHaveBeenCalled();
    });

    it('a hold code of the known kind with the fact NULL needs a proof (the code decides nothing)', async () => {
      seed({ adoptHoldReason: 'delegation_grant_failed', adoptRotatedAt: null });
      engine.verifyLogin.mockResolvedValue('invalid');
      const err: any = await run();
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(engine.setPassword).not.toHaveBeenCalled();
    });

    it('probe a: a resume with the fact set, setPassword fails once, the next resume works with no credential', async () => {
      seed({ adoptHoldReason: 'delegation_grant_failed' });
      engine.setPassword.mockRejectedValueOnce(new Error('timeout'));
      const first: any = await run();
      expect(first.getStatus()).toBe(503);
      expect(first.getResponse().message).toContain('no credential is needed');
      expect(rows[0].adoptRotatedAt).not.toBeNull();
      expect(rows[0].adoptHoldReason).toBe('rotate_unconfirmed');
      engine.verifyLogin.mockResolvedValue('invalid');
      const view: any = await run({ credential: 'not-needed' });
      expect(view.provision_state).toBe('PROVISIONED');
      expect(engine.verifyLogin).not.toHaveBeenCalled();
    });

    it('a first run whose setPassword is unconfirmed never promises "no credential is needed"', async () => {
      engine.setPassword.mockRejectedValueOnce(new Error('timeout'));
      const err: any = await run();
      expect(err.getStatus()).toBe(503);
      expect(err.getResponse().message).not.toContain('no credential is needed');
      expect(err.getResponse().message).toBe(ROTATION_UNCONFIRMED_MESSAGE);
      expect(rows[0].adoptRotatedAt).toBeNull();
    });

    it('probe e: the grant fails and the end write fails; the next resume after the claim aged needs no credential', async () => {
      engine.grantJmapDelegation.mockResolvedValueOnce({ provisioned: false, reason: 'x' });
      updateManyHook = ({ data }) => {
        if (data.adoptHoldReason === 'delegation_grant_failed') throw new Error('conn reset');
      };
      const first: any = await run();
      expect(first.getStatus()).toBe(502);
      expect(rows[0].adoptRotatedAt).not.toBeNull();
      expect(rows[0].adoptRunId).not.toBeNull();
      updateManyHook = null;
      dbNow += 200_000;
      engine.verifyLogin.mockClear();
      engine.verifyLogin.mockResolvedValue('invalid');
      const view: any = await run({ credential: 'not-needed' });
      expect(view.provision_state).toBe('PROVISIONED');
      expect(engine.verifyLogin).not.toHaveBeenCalled();
    });

    it('the gap: setPassword worked and the write of the fact failed: start-over sentence, no promise, no grant', async () => {
      updateManyHook = ({ data }) => {
        if (data.adoptRotatedAt) throw new Error('conn reset');
      };
      const err: any = await run();
      expect(err.getStatus()).toBe(502);
      const body = err.getResponse();
      expect(body.code).toBe('adopt_rotated_unrecorded');
      expect(body.message).toBe(
        'The login was proven and its password WAS changed, to a new one that nobody holds, ' +
          'this install included, but the record of that change could not be saved. The ' +
          'one-time credential no longer works, so a repeat cannot succeed. ' +
          'Delete this mailbox, release it again on the source, then adopt again with the ' +
          'new one-time credential.',
      );
      expect(body.message).not.toContain('no credential is needed');
      expect(body.message).not.toContain('Repeat the same request');
      expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
      expect(rows[0].adoptRotatedAt).toBeNull();
      expect(audits[1]).toContain('detail=rotation_unrecorded');
      expect(everything(err)).not.toContain(CRED);
    });

    it('the repeat after an unrecorded rotation: the start-over answer, no second password change, the row stays not active', async () => {
      // First call: the password WAS changed, the write of that fact failed.
      updateManyHook = ({ data }) => {
        if (data.adoptRotatedAt) throw new Error('conn reset');
      };
      const first: any = await run();
      expect(first.getStatus()).toBe(502);
      expect(first.getResponse().code).toBe('adopt_rotated_unrecorded');
      // The person sends the same request again, once the claim has aged past
      // the 120 second window. The rotation is unrecorded, so a fresh proof is
      // needed; behind the changed password the one-time credential is dead.
      updateManyHook = null;
      dbNow += 200_000;
      engine.verifyLogin.mockResolvedValue('invalid');
      const second: any = await run();
      expect(second).toBeInstanceOf(ForbiddenException);
      expect(second.message).toBe(
        'That credential was not accepted for this address. Delete this mailbox, ' +
          'release it again on the source, then adopt again with the new one-time ' +
          'credential.',
      );
      expect(engine.setPassword).toHaveBeenCalledTimes(1);
      expect(rows[0]).toMatchObject({
        provisionState: 'REGISTERED',
        active: false,
        adoptHoldReason: 'rotating',
        adoptRotatedAt: null,
      });
      expect(audits.some((a) => a.includes('refused reason=bad_credential'))).toBe(true);
    });

    it('the fact write finds the claim gone: 409, no grant', async () => {
      updateManyHook = ({ data }) => {
        if (data.adoptRotatedAt) rows[0].adoptRunId = 'run-new';
      };
      const err: any = await run();
      expect(err).toBeInstanceOf(ConflictException);
      expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
      expect(engine.revokeJmapDelegation).not.toHaveBeenCalled();
    });

    it('the claim is re-checked directly before setPassword: lost means 409 and no password change', async () => {
      beforeRotateHook = () => {
        rows[0].adoptRunId = 'run-new';
        beforeRotateHook = null;
      };
      const err: any = await run();
      expect(err).toBeInstanceOf(ConflictException);
      expect(engine.setPassword).not.toHaveBeenCalled();
      expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
    });

    it('the re-check cannot reach the database: 503, no password change', async () => {
      beforeRotateHook = () => {
        throw new Error('db down');
      };
      const err: any = await run();
      expect(err.getStatus()).toBe(503);
      expect(engine.setPassword).not.toHaveBeenCalled();
    });

    it('the address of the suite principal is refused with the neutral 409, no engine call', async () => {
      const err: any = await run({ emailAddress: PRINCIPAL });
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toBe('That address cannot be adopted here.');
      expect(engine.verifyLogin).not.toHaveBeenCalled();
      expect(engine.setPassword).not.toHaveBeenCalled();
      expect(engine.grantJmapDelegation).not.toHaveBeenCalled();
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
        seed({ workspaceId: 'other-ws' });
      },
    ]) {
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
