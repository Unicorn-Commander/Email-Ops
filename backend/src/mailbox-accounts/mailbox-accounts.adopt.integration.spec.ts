import { ConflictException, ForbiddenException, Logger } from '@nestjs/common';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { MailboxAccountsService } from './mailbox-accounts.service';

/**
 * EO-ADOPT-ENGINE-ACCOUNT-1 (L3): the adopt flow on a real Postgres as the
 * NOBYPASSRLS role email_ops_app (the system client is the BYPASSRLS one, as in
 * production). The engine is a fake that remembers one password per login, so
 * "proof", "rotation" and "a proof for something else buys nothing" are real.
 */
describe('adoptEngineAccount (integration, email_ops_app)', () => {
  const WS_A = '0190a000-7e57-7000-8000-00000000ad01';
  const WS_B = '0190a000-7e57-7000-8000-00000000ad02';
  const OWNER_A = 'adopt-owner-a';
  const OWNER_B = 'adopt-owner-b';
  const ADMIN_A = 'adopt-admin-a';
  const ADDR = 'dana-adopt@example.com';
  const CRED = 'Integration-One-Time-Credential-77';
  const PW = 'adopt-it-app-pw';
  const WS_IDS = [WS_A, WS_B];

  let admin: PrismaService;
  let app: PrismaService;
  const prevAdminUrl = process.env.ADMIN_DATABASE_URL;
  const prevFlag = process.env.ADOPT_ENGINE_ACCOUNT_ENABLED;

  /** login -> its current password (undefined = no such login). */
  let logins: Map<string, string>;
  let engineCalls: string[];
  let grantOk: boolean;
  let slowRotate: boolean;
  let revokeOk: boolean;
  let slowGrant: boolean;
  let setPasswordFailures: number;

  const engine = () => ({
    isConfigured: () => true,
    jmapPrincipal: () => 'hq@example.com',
    verifyLogin: async (a: string, pw: string) => {
      engineCalls.push('verifyLogin');
      await new Promise((r) => setTimeout(r, 150));
      return logins.get(a) === pw ? 'valid' : 'invalid';
    },
    setPassword: async (a: string, pw: string) => {
      engineCalls.push('setPassword');
      if (setPasswordFailures > 0) {
        setPasswordFailures--;
        throw new Error('timeout');
      }
      if (slowRotate) await new Promise((r) => setTimeout(r, 400));
      logins.set(a, pw);
      return { provisioned: true, reason: null };
    },
    grantJmapDelegation: async () => {
      engineCalls.push('grant');
      if (slowGrant) await new Promise((r) => setTimeout(r, 400));
      return grantOk
        ? { provisioned: true, reason: null }
        : { provisioned: false, reason: 'HTTP 500' };
    },
    revokeJmapDelegation: async () => {
      engineCalls.push('revoke');
      return revokeOk
        ? { provisioned: true, reason: null }
        : { provisioned: false, reason: 'HTTP 500' };
    },
    ensureAccount: async () => {
      engineCalls.push('ensureAccount');
      return { provisioned: true, reason: null };
    },
  });
  const service = () => new MailboxAccountsService(app, engine() as never, {} as never);

  async function cleanup() {
    const c = admin.systemClient;
    await c.agentActionEvent.deleteMany({ where: { workspaceId: { in: WS_IDS } } });
    await c.mailboxAccount.deleteMany({ where: { workspaceId: { in: WS_IDS } } });
    await c.mailDomain.deleteMany({ where: { workspaceId: { in: WS_IDS } } });
    await c.membership.deleteMany({ where: { workspaceId: { in: WS_IDS } } });
    await c.workspace.deleteMany({ where: { id: { in: WS_IDS } } });
  }

  beforeAll(async () => {
    process.env.ADOPT_ENGINE_ACCOUNT_ENABLED = 'true';
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.ADMIN_DATABASE_URL = TEST_DATABASE_URL;
    admin = new PrismaService();
    await admin.$connect();
    await admin.$executeRawUnsafe(`ALTER ROLE email_ops_app LOGIN NOBYPASSRLS PASSWORD '${PW}'`);
    const appUrl = new URL(TEST_DATABASE_URL);
    appUrl.username = 'email_ops_app';
    appUrl.password = PW;
    process.env.DATABASE_URL = appUrl.toString();
    app = new PrismaService();
    await app.$connect();
    await cleanup();
    const c = admin.systemClient;
    for (const [id, slug, domain] of [
      [WS_A, 'ws-it-adopt-a', 'example.com'],
      [WS_B, 'ws-it-adopt-b', 'adopt-b.example.net'],
    ]) {
      await c.workspace.create({ data: { id, slug, displayName: slug } });
      await c.mailDomain.create({
        data: { workspaceId: id, domain, verified: true },
      });
    }
    const m = (userKey: string, workspaceId: string, role: 'OWNER' | 'ADMIN') => ({
      userKey,
      workspaceId,
      role,
      status: 'ACTIVE' as const,
      mailboxScope: 'ALL' as const,
    });
    await c.membership.createMany({
      data: [m(OWNER_A, WS_A, 'OWNER'), m(ADMIN_A, WS_A, 'ADMIN'), m(OWNER_B, WS_B, 'OWNER')],
    });
  });

  afterAll(async () => {
    if (admin) await cleanup();
    await app?.$disconnect();
    await admin?.$disconnect();
    if (prevAdminUrl === undefined) delete process.env.ADMIN_DATABASE_URL;
    else process.env.ADMIN_DATABASE_URL = prevAdminUrl;
    if (prevFlag === undefined) delete process.env.ADOPT_ENGINE_ACCOUNT_ENABLED;
    else process.env.ADOPT_ENGINE_ACCOUNT_ENABLED = prevFlag;
  });

  beforeEach(async () => {
    logins = new Map([[ADDR, CRED]]);
    engineCalls = [];
    grantOk = true;
    slowRotate = false;
    revokeOk = true;
    slowGrant = false;
    setPasswordFailures = 0;
    const c = admin.systemClient;
    await c.agentActionEvent.deleteMany({ where: { workspaceId: { in: WS_IDS } } });
    await c.mailboxAccount.deleteMany({ where: { workspaceId: { in: WS_IDS } } });
  });

  const rows = () =>
    admin.systemClient.mailboxAccount.findMany({
      where: { emailAddress: { equals: ADDR, mode: 'insensitive' } },
    });
  const audits = (ws: string) =>
    admin.systemClient.agentActionEvent.findMany({
      where: { workspaceId: ws },
      orderBy: { createdAt: 'asc' },
    });

  it('happy path on real rows: proof, rotation, REGISTERED, grant, PROVISIONED', async () => {
    const view = await service().adoptEngineAccount(WS_A, OWNER_A, {
      emailAddress: ADDR,
      credential: CRED,
      inboundCursor: '2026-12-20T10:00:00.000Z',
    });
    expect(view.provision_state).toBe('PROVISIONED');
    expect(engineCalls).toEqual(['verifyLogin', 'setPassword', 'grant']);
    // The credential is dead; the login holds a password only this install set.
    expect(logins.get(ADDR)).not.toBe(CRED);
    const [row] = await rows();
    expect(row).toMatchObject({
      workspaceId: WS_A,
      provisionState: 'PROVISIONED',
      active: true,
      adoptHoldReason: null,
      inboundCursor: '2026-12-20T10:00:00.000Z',
    });
    const a = await audits(WS_A);
    expect(a.map((x) => x.kind)).toEqual(['PROVISION_REQUESTED', 'PROVISION_APPLIED']);
    expect(a.every((x) => x.actorUcUid === OWNER_A && x.detail?.includes(ADDR))).toBe(true);
    expect(JSON.stringify(a)).not.toContain(CRED);
  });

  it('wrong credential: 403, no row, the login is untouched, audit started+refused', async () => {
    await expect(
      service().adoptEngineAccount(WS_A, OWNER_A, { emailAddress: ADDR, credential: 'wrong' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(await rows()).toHaveLength(0);
    expect(logins.get(ADDR)).toBe(CRED);
    expect(engineCalls).toEqual(['verifyLogin']);
    expect((await audits(WS_A)).map((x) => x.kind)).toEqual([
      'PROVISION_REQUESTED',
      'PROVISION_FAILED',
    ]);
  });

  it('an ADMIN (not an owner) is refused: no engine call, no row, ONE audit row', async () => {
    await expect(
      service().adoptEngineAccount(WS_A, ADMIN_A, { emailAddress: ADDR, credential: CRED }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(engineCalls).toEqual([]);
    expect(await rows()).toHaveLength(0);
    const a = await audits(WS_A);
    expect(a.map((x) => x.kind)).toEqual(['PROVISION_FAILED']);
    expect(a[0].detail).toContain('reason=not_owner');
    expect(a[0].actorUcUid).toBe(ADMIN_A);
  });

  it('an owner of ANOTHER workspace is refused here', async () => {
    await expect(
      service().adoptEngineAccount(WS_A, OWNER_B, { emailAddress: ADDR, credential: CRED }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(engineCalls).toEqual([]);
  });

  it('two requests for the same address at the same time give ONE row and one rotation', async () => {
    const svc = service();
    const results = await Promise.allSettled([
      svc.adoptEngineAccount(WS_A, OWNER_A, { emailAddress: ADDR, credential: CRED }),
      svc.adoptEngineAccount(WS_A, OWNER_A, { emailAddress: ADDR.toUpperCase(), credential: CRED }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(ConflictException);
    expect(await rows()).toHaveLength(1);
    expect(engineCalls.filter((c) => c === 'setPassword')).toHaveLength(1);
  });

  it('the same address raced from two WORKSPACES gives one row (the other is refused)', async () => {
    const svc = service();
    const results = await Promise.allSettled([
      svc.adoptEngineAccount(WS_A, OWNER_A, { emailAddress: ADDR, credential: CRED }),
      svc.adoptEngineAccount(WS_B, OWNER_B, { emailAddress: ADDR, credential: CRED }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
    expect(engineCalls.filter((c) => c === 'setPassword')).toHaveLength(1);
  });

  it.each([
    ['active', true],
    ['inactive', false],
  ])(
    'an address held by ANOTHER workspace (%s) is refused neutrally before the proof',
    async (_n, active) => {
      await admin.systemClient.mailboxAccount.create({
        data: { workspaceId: WS_B, emailAddress: ADDR, active, kind: 'human', ownerKind: 'HUMAN' },
      });
      const err: any = await service()
        .adoptEngineAccount(WS_A, OWNER_A, { emailAddress: ADDR, credential: CRED })
        .catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toBe('That address cannot be adopted here.');
      expect(engineCalls).toEqual([]);
      expect(logins.get(ADDR)).toBe(CRED);
      expect(await rows()).toHaveLength(1);
    },
  );

  it('a failed grant leaves the row REGISTERED, inactive, held with a reason, and unpolled', async () => {
    grantOk = false;
    const err: any = await service()
      .adoptEngineAccount(WS_A, OWNER_A, { emailAddress: ADDR, credential: CRED })
      .catch((e) => e);
    expect(err.getStatus()).toBe(502);
    const [row] = await rows();
    expect(row).toMatchObject({
      provisionState: 'REGISTERED',
      active: false,
      adoptHoldReason: 'delegation_grant_failed',
    });
    // The watcher's own filter (active: true) does not select it.
    const polled = await admin.systemClient.mailboxAccount.findMany({
      where: { active: true, provider: 'stalwart', emailAddress: ADDR },
    });
    expect(polled).toHaveLength(0);
    expect((await audits(WS_A)).map((x) => x.kind)).toEqual([
      'PROVISION_REQUESTED',
      'PROVISION_FAILED',
    ]);
  });

  it('after the failed grant the SAME call from this workspace resumes: one row, no second proof', async () => {
    grantOk = false;
    await service()
      .adoptEngineAccount(WS_A, OWNER_A, { emailAddress: ADDR, credential: CRED })
      .catch(() => undefined);
    const pwAfterFirst = logins.get(ADDR);
    expect(pwAfterFirst).not.toBe(CRED);
    grantOk = true;
    engineCalls = [];
    // The credential is dead now (we rotated it); the repeat needs no proof.
    const view = await service().adoptEngineAccount(WS_A, OWNER_A, {
      emailAddress: ADDR,
      credential: CRED,
    });
    expect(view.provision_state).toBe('PROVISIONED');
    expect(engineCalls).toEqual(['setPassword', 'grant']);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      provisionState: 'PROVISIONED',
      active: true,
      adoptHoldReason: null,
    });
  });

  it('a half-finished adoption by WS_A is refused to WS_B (neutral 409, no engine call)', async () => {
    grantOk = false;
    await service()
      .adoptEngineAccount(WS_A, OWNER_A, { emailAddress: ADDR, credential: CRED })
      .catch(() => undefined);
    engineCalls = [];
    await expect(
      service().adoptEngineAccount(WS_B, OWNER_B, { emailAddress: ADDR, credential: CRED }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(engineCalls).toEqual([]);
  });

  const heldRow = (over: Record<string, unknown> = {}) =>
    admin.systemClient.mailboxAccount.create({
      data: {
        workspaceId: WS_A,
        emailAddress: ADDR,
        active: false,
        kind: 'human',
        ownerKind: 'HUMAN',
        provisionState: 'REGISTERED',
        adoptHoldReason: 'rotating',
        // The fact column: null only where the rotation was never confirmed.
        adoptRotatedAt: ['rotating', 'rotate_unconfirmed'].includes(
          String(over.adoptHoldReason ?? 'rotating'),
        )
          ? null
          : new Date(),
        ...over,
      } as never,
    });
  const age = (hours: number) =>
    admin.$executeRawUnsafe(
      `UPDATE mailbox_accounts SET "createdAt" = (now() AT TIME ZONE 'UTC') - interval '${hours} hours' WHERE "emailAddress" = '${ADDR}'`,
    );
  const call = (ws = WS_A, uid = OWNER_A, credential = CRED) =>
    service()
      .adoptEngineAccount(ws, uid, { emailAddress: ADDR, credential })
      .catch((e) => e);

  it('a crashed run (rotating): refused while its claim is fresh, resumed with a fresh proof once stale', async () => {
    const r = await heldRow();
    await admin.$executeRawUnsafe(
      `UPDATE mailbox_accounts SET "adoptRunId"='dead-run', "adoptClaimedAt"=(now() AT TIME ZONE 'UTC') WHERE id='${r.id}'`,
    );
    const busy: any = await call();
    expect(busy).toBeInstanceOf(ConflictException);
    expect(busy.message).toBe('This adoption is still running. Try again in two minutes.');
    expect(engineCalls).toEqual([]);
    await admin.$executeRawUnsafe(
      `UPDATE mailbox_accounts SET "adoptClaimedAt" = (now() AT TIME ZONE 'UTC') - interval '3 minutes' WHERE id='${r.id}'`,
    );
    const view: any = await call();
    expect(view.provision_state).toBe('PROVISIONED');
    expect(engineCalls).toEqual(['verifyLogin', 'setPassword', 'grant']);
    expect(await rows()).toHaveLength(1);
    expect((await rows())[0]).toMatchObject({
      adoptRunId: null,
      adoptHoldReason: null,
      active: true,
    });
  });

  it('the review probe: an aged row, somebody changed the password, a wrong credential: refused, NO engine write', async () => {
    await heldRow({ adoptHoldReason: 'rotate_unconfirmed' });
    await age(23);
    logins.set(ADDR, 'somebody-changed-it');
    const err: any = await call();
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.message).toContain('Delete this mailbox, release it again on the source');
    expect(engineCalls).toEqual(['verifyLogin']);
    expect(logins.get(ADDR)).toBe('somebody-changed-it');
    expect((await rows())[0]).toMatchObject({ active: false, adoptRunId: null });
  });

  it.each(['delegation_grant_failed', 'rotating', 'rotate_unconfirmed'])(
    '%s at 25 hours is refused with the sentence and no engine call (database clock)',
    async (code) => {
      await heldRow({ adoptHoldReason: code });
      await age(25);
      const err: any = await call();
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.message).toContain('release it again on the source');
      expect(engineCalls).toEqual([]);
    },
  );

  it('a known code at 23 hours resumes with no proof even with the wrong credential', async () => {
    await heldRow({ adoptHoldReason: 'delegation_granted' });
    await age(23);
    const view: any = await call(WS_A, OWNER_A, 'wrong');
    expect(view.provision_state).toBe('PROVISIONED');
    expect(engineCalls).toEqual(['setPassword', 'grant']);
  });

  it('two resumes at once: one 200, one 409, one setPassword, one grant, a clean final row', async () => {
    await heldRow({ adoptHoldReason: 'delegation_grant_failed' });
    slowRotate = true;
    const [a, b] = await Promise.all([call(), call()]);
    const ok = [a, b].filter((x) => x?.provision_state === 'PROVISIONED');
    const lost = [a, b].filter((x) => x instanceof ConflictException);
    expect(ok).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(engineCalls.filter((c) => c === 'setPassword')).toHaveLength(1);
    expect(engineCalls.filter((c) => c === 'grant')).toHaveLength(1);
    expect(engineCalls).not.toContain('revoke'); // the loser never revokes
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      provisionState: 'PROVISIONED',
      active: true,
      adoptHoldReason: null,
      adoptRunId: null,
    });
  });

  it('a run that lost its row writes nothing and revokes nothing (guard on the real row)', async () => {
    const r = await heldRow({ adoptHoldReason: 'delegation_grant_failed' });
    slowRotate = true;
    const first = call();
    await new Promise((x) => setTimeout(x, 150));
    // Another run takes the row over while the first sits inside setPassword.
    await admin.$executeRawUnsafe(
      `UPDATE mailbox_accounts SET "adoptRunId"='newer-run' WHERE id='${r.id}'`,
    );
    const err: any = await first;
    expect(err).toBeInstanceOf(ConflictException);
    expect(engineCalls).not.toContain('revoke');
    expect((await rows())[0]).toMatchObject({
      provisionState: 'REGISTERED',
      adoptRunId: 'newer-run',
    });
  });

  // ── adoptRotatedAt: the fact decides, on real rows ─────────────────────

  const trigger = async (when: string) => {
    await admin.$executeRawUnsafe(
      `CREATE OR REPLACE FUNCTION eo4216_fail() RETURNS trigger AS $f$ BEGIN RAISE EXCEPTION 'eo4216 injected failure'; END $f$ LANGUAGE plpgsql`,
    );
    await admin.$executeRawUnsafe(
      `CREATE TRIGGER eo4216_t BEFORE UPDATE ON mailbox_accounts FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION eo4216_fail()`,
    );
  };
  const untrigger = () =>
    admin.$executeRawUnsafe(`DROP TRIGGER IF EXISTS eo4216_t ON mailbox_accounts`);

  it('probe a: a resume with the fact set, setPassword fails once, the next resume works with no credential', async () => {
    await heldRow({ adoptHoldReason: 'delegation_grant_failed' });
    setPasswordFailures = 1;
    const first: any = await call();
    expect(first.getStatus()).toBe(503);
    expect(first.getResponse().message).toContain('no credential is needed');
    expect((await rows())[0].adoptRotatedAt).not.toBeNull();
    engineCalls = [];
    const view: any = await call(WS_A, OWNER_A, 'not-needed');
    expect(view.provision_state).toBe('PROVISIONED');
    expect(engineCalls).toEqual(['setPassword', 'grant']);
  });

  it('probe e: the grant fails and the end write fails; the next resume after the claim aged needs no credential', async () => {
    grantOk = false;
    await trigger(`NEW."adoptHoldReason" = 'delegation_grant_failed'`);
    let first: any;
    try {
      first = await call();
    } finally {
      await untrigger();
    }
    expect(first.getStatus()).toBe(502);
    const [mid] = await rows();
    expect(mid.adoptRotatedAt).not.toBeNull();
    expect(mid.adoptRunId).not.toBeNull();
    await admin.$executeRawUnsafe(
      `UPDATE mailbox_accounts SET "adoptClaimedAt" = (now() AT TIME ZONE 'UTC') - interval '3 minutes' WHERE id='${mid.id}'`,
    );
    grantOk = true;
    engineCalls = [];
    const view: any = await call(WS_A, OWNER_A, 'not-needed');
    expect(view.provision_state).toBe('PROVISIONED');
    expect(engineCalls).toEqual(['setPassword', 'grant']);
  });

  it('the gap: setPassword worked, the write of the fact failed: start-over sentence, no promise, no grant', async () => {
    await trigger(`NEW."adoptRotatedAt" IS NOT NULL`);
    let err: any;
    try {
      err = await call();
    } finally {
      await untrigger();
    }
    expect(err.getStatus()).toBe(502);
    expect(err.getResponse().code).toBe('adopt_rotated_unrecorded');
    expect(err.getResponse().message).toContain('release it again on the source');
    expect(err.getResponse().message).not.toContain('no credential is needed');
    expect(engineCalls).toEqual(['verifyLogin', 'setPassword']);
    const [row] = await rows();
    expect(row).toMatchObject({
      provisionState: 'REGISTERED',
      active: false,
      adoptRotatedAt: null,
    });
    expect(logins.get(ADDR)).not.toBe(CRED); // the old credential is dead
  });

  it('a revoke that keeps failing for a lost run: three tries, an audit row, one ERROR line with a digest only', async () => {
    await heldRow({ adoptHoldReason: 'delegation_grant_failed' });
    slowGrant = true;
    revokeOk = false;
    const lines: string[] = [];
    const spy = jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => {
      lines.push(String(m));
    });
    const run = call();
    await new Promise((x) => setTimeout(x, 200));
    await admin.$executeRawUnsafe(`DELETE FROM mailbox_accounts WHERE "emailAddress" = '${ADDR}'`);
    const err: any = await run;
    spy.mockRestore();
    expect(err).toBeInstanceOf(ConflictException);
    expect(engineCalls.filter((c) => c === 'revoke')).toHaveLength(3);
    expect(
      (await audits(WS_A)).some((a) => a.detail?.includes('reason=orphan_grant_revoke_failed')),
    ).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/addr#[0-9a-f]{10}/);
    expect(lines[0]).not.toContain(ADDR);
  });

  it('the address of the suite principal is refused with the neutral 409, no engine call', async () => {
    const err: any = await service()
      .adoptEngineAccount(WS_A, OWNER_A, { emailAddress: 'hq@example.com', credential: CRED })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(engineCalls).toEqual([]);
  });

  // ── D: a delete while a run is working; Z: time zones ──────────────────

  it('D: a delete while a run is working is a 409 and the run ends PROVISIONED', async () => {
    await heldRow({ adoptHoldReason: 'delegation_grant_failed' });
    slowRotate = true;
    const run = call();
    await new Promise((x) => setTimeout(x, 200));
    const held = (await rows())[0];
    const del: any = await service()
      .deleteMailbox(WS_A, OWNER_A, held.id)
      .catch((e) => e);
    expect(del).toBeInstanceOf(ConflictException);
    expect(del.message).toBe('This adoption is still running. Try again in two minutes.');
    const view: any = await run;
    expect(view.provision_state).toBe('PROVISIONED');
    expect(engineCalls).not.toContain('revoke');
    expect(await rows()).toHaveLength(1);
  });

  it('D: a row removed by raw SQL during a run: the run answers 409 and takes its own grant back once', async () => {
    await heldRow({ adoptHoldReason: 'delegation_grant_failed' });
    slowGrant = true;
    const run = call();
    await new Promise((x) => setTimeout(x, 200));
    await admin.$executeRawUnsafe(`DELETE FROM mailbox_accounts WHERE "emailAddress" = '${ADDR}'`);
    const err: any = await run;
    expect(err).toBeInstanceOf(ConflictException);
    expect(engineCalls.filter((c) => c === 'grant')).toHaveLength(1);
    expect(engineCalls.filter((c) => c === 'revoke')).toHaveLength(1);
    expect(await rows()).toHaveLength(0);
  });

  it('D: a stale claim does not stop a delete; the grant is taken back first', async () => {
    const r = await heldRow({ adoptHoldReason: 'delegation_granted' });
    await admin.$executeRawUnsafe(
      `UPDATE mailbox_accounts SET "adoptRunId"='dead', "adoptClaimedAt" = (now() AT TIME ZONE 'UTC') - interval '3 minutes' WHERE id='${r.id}'`,
    );
    const res: any = await service().deleteMailbox(WS_A, OWNER_A, r.id);
    expect(res).toEqual({ id: r.id, deleted: true });
    expect(engineCalls).toEqual(['revoke']);
    expect(await rows()).toHaveLength(0);
  });

  describe.each(['UTC', 'America/Los_Angeles', 'Pacific/Auckland'])(
    'Z: ages and claims are right under session zone %s',
    (zone) => {
      const prevApp = () => app;
      let saved: PrismaService;
      let savedAppUrl: string;
      let savedAdminUrl: string;
      beforeAll(async () => {
        // The zone rides on THESE connections alone, as the options startup
        // parameter of each URL (both the app pool and its system pool):
        // never on a role, so a suite running at the same time on this
        // database server keeps its own sessions.
        savedAppUrl = process.env.DATABASE_URL!;
        savedAdminUrl = process.env.ADMIN_DATABASE_URL!;
        const appUrl = new URL(savedAppUrl);
        appUrl.searchParams.set('options', `-c timezone=${zone}`);
        const adminUrl = new URL(savedAdminUrl);
        adminUrl.searchParams.set('options', `-c timezone=${zone}`);
        process.env.DATABASE_URL = appUrl.toString();
        process.env.ADMIN_DATABASE_URL = adminUrl.toString();
        saved = prevApp();
        // New connections pick up the zone from their URL (the old pools keep theirs).
        app = new PrismaService();
        await app.$connect();
      });
      afterAll(async () => {
        await app.$disconnect();
        app = saved;
        process.env.DATABASE_URL = savedAppUrl;
        process.env.ADMIN_DATABASE_URL = savedAdminUrl;
      });

      it('the new connections really run in that zone', async () => {
        const [z] = await app.systemClient.$queryRaw<
          { tz: string }[]
        >`SELECT current_setting('TimeZone') AS tz`;
        expect(z.tz).toBe(zone);
      });

      it.each([
        [23, 'resumes'],
        [25, 'is refused'],
      ])('a known code at %i hours %s', async (hours, outcome) => {
        await heldRow({ adoptHoldReason: 'delegation_grant_failed' });
        await age(hours);
        const res: any = await call();
        if (outcome === 'resumes') {
          expect(res.provision_state).toBe('PROVISIONED');
        } else {
          expect(res).toBeInstanceOf(ConflictException);
          expect(engineCalls).toEqual([]);
        }
      });

      it.each([
        [60, true],
        [180, false],
      ])('a claim of %i s old is refused: %s', async (secs, refused) => {
        const r = await heldRow({ adoptHoldReason: 'delegation_grant_failed' });
        await admin.$executeRawUnsafe(
          `UPDATE mailbox_accounts SET "adoptRunId"='x', "adoptClaimedAt" = (now() AT TIME ZONE 'UTC') - interval '${secs} seconds' WHERE id='${r.id}'`,
        );
        const res: any = await call();
        if (refused) {
          expect(res).toBeInstanceOf(ConflictException);
          expect(res.message).toContain('still running');
        } else {
          expect(res.provision_state).toBe('PROVISIONED');
        }
      });

      it('a claim written by a run reads back as now (UTC) under this zone', async () => {
        await heldRow({ adoptHoldReason: 'delegation_grant_failed' });
        slowRotate = true;
        const run = call();
        await new Promise((x) => setTimeout(x, 250));
        const [row] = await rows();
        expect(Math.abs(Date.now() - row.adoptClaimedAt!.getTime())).toBeLessThan(3000);
        await run;
      });
    },
  );
});
