/**
 * Shared harness for the "a removed member stays removed" integration specs
 * (EOREM-1..7). Real PostgreSQL only: every fence these specs prove is a SQL
 * predicate, a row lock or a database-clock stamp, and none of those exist in
 * a mock.
 *
 * Two connections:
 *   admin    the superuser the suite was migrated with: seeding, cleanup, and
 *            reading back what really is in the tables;
 *   runtime  what the application gets. Every statement runs as the
 *            NOBYPASSRLS runtime role (email_ops_app) AND with a session
 *            TimeZone of the test's choosing, both set at connection start, so
 *            a missing grant, a row level security surprise or a clock that
 *            depends on the session zone fails here instead of in production.
 */
import { randomUUID } from 'crypto';
import { MembershipStatus, PrismaClient, User, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { TEST_DATABASE_URL } from './test-db';

/** UTC, one zone behind it and one ahead: a zone-dependent compare fails in one of them. */
export const ZONES = ['UTC', 'America/Chicago', 'Asia/Tokyo'] as const;
export type Zone = (typeof ZONES)[number];

const URL_VARS = ['DATABASE_URL', 'ADMIN_DATABASE_URL'] as const;

function runtimeUrl(zone: Zone): string {
  const options = encodeURIComponent(`-c role=email_ops_app -c TimeZone=${zone}`);
  return `${TEST_DATABASE_URL}${TEST_DATABASE_URL.includes('?') ? '&' : '?'}options=${options}`;
}

async function open(url: string): Promise<PrismaService> {
  // PrismaService takes its URLs from the environment, and Prisma resolves
  // them while connecting: keep them in place until the connection is up.
  const before = URL_VARS.map((name) => process.env[name]);
  process.env.DATABASE_URL = url;
  process.env.ADMIN_DATABASE_URL = TEST_DATABASE_URL;
  try {
    const prisma = new PrismaService();
    await prisma.$connect();
    return prisma;
  } finally {
    URL_VARS.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    });
  }
}

export interface Harness {
  admin: PrismaService;
  /** The application's connection for `zone`, opened on first use. */
  runtime(zone?: Zone): Promise<PrismaService>;
  /** A person with a user row (keycloakId set unless `local`). */
  user(tag: string, opts?: { email?: string; local?: boolean }): Promise<User>;
  /** A workspace; `org` maps it to an Ops-Center organization id. */
  workspace(opts?: { org?: string }): Promise<string>;
  member(
    workspaceId: string,
    userKey: string,
    role?: WorkspaceRole,
    status?: MembershipStatus,
    extra?: { isDefault?: boolean },
  ): Promise<void>;
  /** The row as it really is: status and role as text, the moment as epoch ms or null. */
  row(
    workspaceId: string,
    userKey: string,
  ): Promise<{ status: string; role: string; isDefault: boolean; revokedAt: number | null } | null>;
  /** The database clock now, epoch ms (read in UTC whatever any session's zone). */
  dbNow(): Promise<number>;
  /** An invitation's creation moment, epoch ms. */
  invitationCreatedAt(id: string): Promise<number>;
  /** A unique tag for emails and keys of this run. */
  readonly tag: string;
  close(): Promise<void>;
}

export async function openHarness(suite: string): Promise<Harness> {
  const tag = `${suite}-${randomUUID().slice(0, 8)}`;
  const admin = await open(TEST_DATABASE_URL);
  const runtimes = new Map<Zone, PrismaService>();
  const workspaces: string[] = [];
  const domain = `${tag}.eorem.example`;
  let seq = 0;

  return {
    admin,
    tag,
    async runtime(zone: Zone = 'UTC') {
      let prisma = runtimes.get(zone);
      if (!prisma) {
        prisma = await open(runtimeUrl(zone));
        const [who] = await prisma.$queryRaw<{ role: string; zone: string; bypass: boolean }[]>`
          SELECT current_user::text AS "role", current_setting('TimeZone') AS "zone",
                 (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS "bypass"`;
        // The harness is the premise of every test below: fail loudly if it is not what it says.
        if (who.role !== 'email_ops_app' || who.zone !== zone || who.bypass !== false) {
          throw new Error(`runtime connection is ${JSON.stringify(who)}, wanted ${zone}`);
        }
        runtimes.set(zone, prisma);
      }
      return prisma;
    },
    async user(name, opts = {}) {
      seq += 1;
      const id = randomUUID();
      const email = opts.email ?? `${name}-${seq}@${domain}`;
      return admin.user.create({
        data: {
          id,
          keycloakId: opts.local ? null : `kc-${tag}-${name}-${seq}`,
          email,
          username: `${name}-${seq}-${tag}`,
        },
      });
    },
    async workspace(opts = {}) {
      const id = randomUUID();
      await admin.workspace.create({
        data: {
          id,
          slug: `eorem-${id.slice(0, 13)}`,
          displayName: `EOREM ${tag}`,
          ...(opts.org ? { opsCenterOrgId: opts.org } : {}),
        },
      });
      workspaces.push(id);
      return id;
    },
    async member(
      workspaceId,
      userKey,
      role = WorkspaceRole.MEMBER,
      status = MembershipStatus.ACTIVE,
      extra = {},
    ) {
      await admin.membership.create({
        data: { workspaceId, userKey, role, status, isDefault: extra.isDefault ?? false },
      });
    },
    async row(workspaceId, userKey) {
      const rows = await admin.$queryRaw<
        { status: string; role: string; isDefault: boolean; revokedAt: number | null }[]
      >`
        SELECT "status"::text AS "status", "role"::text AS "role", "isDefault",
               (extract(epoch FROM ("revokedAt" AT TIME ZONE 'UTC')) * 1000)::float8 AS "revokedAt"
        FROM "memberships" WHERE "workspaceId" = ${workspaceId} AND "userKey" = ${userKey}`;
      if (!rows[0]) return null;
      const at = rows[0].revokedAt;
      return { ...rows[0], revokedAt: at === null ? null : Math.round(Number(at)) };
    },
    async dbNow() {
      const [row] = await admin.$queryRaw<{ now: number }[]>`
        SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS "now"`;
      return Number(row.now);
    },
    async invitationCreatedAt(id) {
      const [row] = await admin.$queryRaw<{ at: number }[]>`
        SELECT (extract(epoch FROM ("createdAt" AT TIME ZONE 'UTC')) * 1000)::float8 AS "at"
        FROM "invitations" WHERE "id" = ${id}`;
      return Math.round(Number(row.at));
    },
    async close() {
      try {
        // Workspaces cascade to memberships, invitations, grants and mailboxes.
        await admin.workspace.deleteMany({ where: { id: { in: workspaces } } });
        await admin.user.deleteMany({
          where: { email: { endsWith: `@${domain}`, mode: 'insensitive' } },
        });
      } finally {
        for (const prisma of runtimes.values()) await prisma.$disconnect();
        await admin.$disconnect();
      }
    },
  };
}

export interface HeldLock {
  /** The holding session's backend pid (for `waitUntilBlockedBy`). */
  pid: number;
  /** Commit the holding transaction; `beforeCommit` runs in it first. Idempotent. */
  release(beforeCommit?: (tx: any) => Promise<unknown>): Promise<void>;
}

/**
 * Hold row locks from a second session while `body` runs, to force an overlap
 * deterministically (no sleeps, no luck). `lock` runs first inside the holding
 * transaction. `body` calls `held.release()` when the overlap is set up; a
 * `beforeCommit` passed to it runs after the release and before the COMMIT,
 * for "meanwhile another transaction commits X" scenarios. If `body` throws
 * first, the lock is released all the same, so one failing test never leaves a
 * transaction open under the next one.
 */
export async function whileHolding<T>(
  admin: PrismaClient,
  lock: (tx: any) => Promise<unknown>,
  body: (held: HeldLock) => Promise<T>,
): Promise<T> {
  let open!: (fn?: (tx: any) => Promise<unknown>) => void;
  const gate = new Promise<((tx: any) => Promise<unknown>) | undefined>((resolve) => {
    open = resolve;
  });
  let ready!: (pid: number) => void;
  let failed!: (error: unknown) => void;
  const locked = new Promise<number>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  const done: Promise<void> = (admin as any).$transaction(
    async (tx: any) => {
      const [me] = await tx.$queryRaw`SELECT pg_backend_pid()::int AS "pid"`;
      await lock(tx);
      ready(me.pid);
      const beforeCommit = await gate;
      if (beforeCommit) await beforeCommit(tx);
    },
    { maxWait: 10_000, timeout: 30_000 },
  );
  done.catch(failed);
  const pid = await locked;
  let released = false;
  const held: HeldLock = {
    pid,
    async release(beforeCommit) {
      if (released) return;
      released = true;
      open(beforeCommit);
      await done;
    },
  };
  try {
    return await body(held);
  } finally {
    await held.release().catch(() => undefined);
  }
}

/**
 * Mark a promise that is awaited LATER in the test (the operation that is
 * meant to block). If the test fails before it gets there, the promise must
 * not surface as an unhandled rejection of the whole suite.
 */
export function background<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

/** Wait until at least `count` sessions are blocked, directly or not, behind `pid`. */
export async function waitUntilBlockedBy(
  admin: PrismaClient,
  pid: number,
  count = 1,
): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const [row] = await admin.$queryRaw<{ n: number }[]>`
      WITH RECURSIVE waiting AS (
        SELECT a.pid FROM pg_stat_activity a WHERE ${pid}::int = ANY (pg_blocking_pids(a.pid))
        UNION
        SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY (pg_blocking_pids(a.pid))
      )
      SELECT count(*)::int AS "n" FROM waiting`;
    if (row.n >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`nothing blocked behind backend ${pid} after 6 s: the overlap did not happen`);
}

/**
 * Put ONLY the JavaScript clock a year in the past, timers untouched. With it,
 * any moment the APPLICATION clock wrote is a year old, and any moment the
 * DATABASE clock wrote is now: a test can tell the two apart.
 */
export const APP_CLOCK_BEHIND_MS = 365 * 24 * 60 * 60 * 1000;
export function appClockOneYearBehind(): void {
  appClockShiftedBy(-APP_CLOCK_BEHIND_MS);
}

/** The same for any offset: a positive `ms` is an app node whose clock runs FAST. */
export function appClockShiftedBy(ms: number): void {
  jest.useFakeTimers({
    now: Date.now() + ms,
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
}
