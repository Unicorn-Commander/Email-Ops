/**
 * In-memory stand-in for the raw statements of
 * src/common/workspace/membership-revocation.ts, for the hermetic (no
 * database) specs whose Prisma is a fake.
 *
 * It reads each statement by its SHAPE and applies the same effect to plain
 * arrays of rows. It is NOT the proof of the rule: the SQL itself (the
 * database clock, the one revive predicate, the locks, the races) is proven on
 * a real PostgreSQL in the removed-member integration specs. This only keeps
 * the hermetic suites honest about WHICH rows each statement touches, so they
 * keep testing what they always tested (credentials, the HTTP contract, the
 * key tiebreak) now that the membership write is no longer a Prisma call.
 */

type Row = Record<string, any>;

export interface FakeMembershipTables {
  membership: Row[];
  user?: Row[];
  invitation?: Row[];
}

/** Returned when the statement is not one of membership-revocation.ts's. */
export const NOT_MEMBERSHIP_SQL = Symbol('not-membership-sql');

const time = (value: unknown): number | null =>
  value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : null;

function latest(...moments: Array<unknown>): Date {
  const known = moments.map(time).filter((t): t is number => t !== null && Number.isFinite(t));
  return new Date(Math.max(...known));
}

/** THE revive predicate, in memory: REVOKED, a known moment, strictly before `moment`. */
function revivableBefore(row: Row, moment: number): boolean {
  const revokedAt = time(row.revokedAt);
  return row.status === 'REVOKED' && revokedAt !== null && revokedAt < moment;
}

/**
 * removedUnderAnyKey, in memory: a REVOKED row of the person in the workspace,
 * under any of `keys`, that `moment` is not later than (no moment: any).
 */
function removedUnderAnyKey(
  tables: FakeMembershipTables,
  workspaceId: string,
  keys: string[],
  moment: number | null,
): boolean {
  return tables.membership.some(
    (m) =>
      m.workspaceId === workspaceId &&
      keys.includes(m.userKey) &&
      m.status === 'REVOKED' &&
      (moment === null || !revivableBefore(m, moment)),
  );
}

/**
 * Give a hermetic Prisma fake the raw side of membership-revocation.ts: the
 * two raw calls, and a `$transaction` that runs its callback on the fake
 * itself. `tables()` is read on every call, so a spec may swap its arrays;
 * `after` sees the tables once the statement ran (a spec that keeps its rows
 * in a Map copies new ones back there).
 */
export function attachMembershipSql<T extends Record<string, any>>(
  prisma: T,
  tables: () => FakeMembershipTables,
  after: (tables: FakeMembershipTables) => void = () => undefined,
): T & { $queryRaw: jest.Mock; $executeRaw: jest.Mock; $transaction: jest.Mock } {
  const raw =
    (otherwise: unknown) =>
    async (first: any, ...rest: unknown[]) => {
      const now = tables();
      const result = runMembershipSql(now, first, rest);
      after(now);
      return result === NOT_MEMBERSHIP_SQL ? otherwise : result;
    };
  return Object.assign(prisma, {
    $queryRaw: jest.fn(raw([])),
    $executeRaw: jest.fn(raw(0)),
    $transaction: jest.fn(async (fn: (tx: T) => Promise<unknown>) => fn(prisma)),
  });
}

/**
 * Apply one `$queryRaw` / `$executeRaw` call. `first` is a Prisma.Sql object
 * (the helpers) or a template strings array (an inline tagged statement).
 */
export function runMembershipSql(
  tables: FakeMembershipTables,
  first: any,
  rest: unknown[],
): unknown | typeof NOT_MEMBERSHIP_SQL {
  const sql: string = Array.isArray(first) ? first.join('?') : String(first?.sql ?? '');
  const values: any[] = Array.isArray(first) ? rest : (first?.values ?? []);
  const member = (userKey: string, workspaceId: string) =>
    tables.membership.find((m) => m.userKey === userKey && m.workspaceId === workspaceId);

  // eventAtIsTooFarAhead (this fake's database clock is the process clock)
  if (/clock_timestamp\(\) \+ interval '5 seconds'/.test(sql)) {
    return [{ ahead: Date.parse(String(values[0])) > Date.now() + 5_000 }];
  }

  // readDbNow
  if (/SELECT to_char\(/.test(sql)) {
    return [{ now: new Date().toISOString().replace('Z', '') }];
  }

  // lockPersonKeys: the User row(s) behind a key.
  if (/FROM "users"/.test(sql) && /"keycloakId" = \? OR "id" = \?/.test(sql)) {
    const [key] = values;
    return (tables.user ?? [])
      .filter((u) => u.keycloakId === key || u.id === key)
      .map((u) => ({ id: u.id, keycloakId: u.keycloakId ?? null }));
  }

  // carryRemovals: its row lock, then the UPDATE (below).
  if (/^\s*SELECT 1 FROM "memberships" WHERE "userKey" IN/.test(sql)) return [];

  // lockMemberRows
  if (/^\s*SELECT "userKey", "role"::text/.test(sql)) {
    const [workspaceId, ...keys] = values;
    return tables.membership
      .filter((m) => m.workspaceId === workspaceId && keys.includes(m.userKey))
      .sort((a, b) => (a.userKey < b.userKey ? -1 : 1))
      .map((m) => ({
        userKey: m.userKey,
        role: m.role,
        status: m.status,
        revokedAt: m.revokedAt ?? null,
        isDefault: m.isDefault ?? false,
      }));
  }

  // writeRevoked
  if (/INSERT INTO "memberships" AS m/.test(sql)) {
    const [userKey, workspaceId, eventAt] = values;
    const now = new Date();
    const row = member(userKey, workspaceId);
    if (row) {
      Object.assign(row, {
        status: 'REVOKED',
        isDefault: false,
        revokedAt: latest(
          row.revokedAt,
          eventAt,
          now,
          time(row.revokedAt) !== null && time(row.revokedAt)! <= now.getTime()
            ? new Date(time(row.revokedAt)! + 1)
            : null,
        ),
      });
    } else {
      tables.membership.push({
        userKey,
        workspaceId,
        role: 'VIEWER',
        status: 'REVOKED',
        isDefault: false,
        createdAt: now,
        revokedAt: latest(eventAt, now),
      });
    }
    return 1;
  }

  // insertActiveMembership
  if (/INSERT INTO "memberships" \("userKey"/.test(sql) && /DO NOTHING/.test(sql)) {
    const [userKey, workspaceId, role, isDefault, , ...keys] = values;
    let moment: number | null = null;
    if (/FROM "invitations" AS i/.test(sql)) {
      const invite = (tables.invitation ?? []).find((i) => i.id === keys.pop());
      moment = time(invite?.createdAt);
      if (moment === null) return 0;
    }
    if (removedUnderAnyKey(tables, workspaceId, keys, moment)) return 0;
    if (member(userKey, workspaceId)) return 0;
    tables.membership.push({
      userKey,
      workspaceId,
      role,
      status: 'ACTIVE',
      isDefault,
      createdAt: new Date(),
      revokedAt: null,
    });
    return 1;
  }

  if (/UPDATE "memberships" AS m/.test(sql)) {
    // carryRemovals: every row of the person in a workspace where one is REVOKED.
    if (/\) AS removed/.test(sql)) {
      const keys = [...new Set(values as string[])];
      const mine = tables.membership.filter((m) => keys.includes(m.userKey));
      let changed = 0;
      for (const workspaceId of new Set(mine.map((m) => m.workspaceId))) {
        const rows = mine.filter((m) => m.workspaceId === workspaceId);
        const revoked = rows.filter((m) => m.status === 'REVOKED');
        if (revoked.length === 0) continue;
        const at = revoked.some((m) => time(m.revokedAt) === null)
          ? null
          : latest(...revoked.map((m) => m.revokedAt));
        rows.forEach((m) =>
          Object.assign(m, { status: 'REVOKED', isDefault: false, revokedAt: at }),
        );
        changed += rows.length;
      }
      return changed;
    }
    // writeRevokedUnderKeys: the person's other rows, at the subject row's moment.
    if (/FROM "memberships" AS s/.test(sql)) {
      const [workspaceId, subject, , ...keys] = values;
      const at = member(subject, workspaceId)?.revokedAt;
      const rows = tables.membership.filter(
        (m) => m.workspaceId === workspaceId && keys.includes(m.userKey),
      );
      rows.forEach((m) =>
        Object.assign(m, {
          status: 'REVOKED',
          isDefault: false,
          revokedAt: latest(m.revokedAt, at),
        }),
      );
      return rows.length;
    }
    // reviveByInvitation
    if (/FROM "invitations" AS i/.test(sql)) {
      const [makeDefault, invitationId, userKey, ...keys] = values;
      const invite = (tables.invitation ?? []).find((i) => i.id === invitationId);
      if (!invite || invite.status !== 'PENDING') return 0;
      const row = member(userKey, invite.workspaceId);
      const issuedAt = time(invite.createdAt);
      if (!row || issuedAt === null || !revivableBefore(row, issuedAt)) return 0;
      if (removedUnderAnyKey(tables, invite.workspaceId, keys, issuedAt)) return 0;
      Object.assign(row, {
        status: 'ACTIVE',
        role: invite.role,
        revokedAt: null,
        isDefault: makeDefault,
      });
      return 1;
    }
    // writeRevokedIfStatus
    if (/SET "status" = 'REVOKED'/.test(sql)) {
      const [issuedAt, workspaceId, userKey, expected] = values;
      const row = member(userKey, workspaceId);
      if (!row || row.status !== expected) return 0;
      Object.assign(row, {
        status: 'REVOKED',
        isDefault: false,
        revokedAt: latest(row.revokedAt, `${issuedAt}Z`),
      });
      return 1;
    }
    // reviveAt: the SET list names its columns in the order of its values.
    const columns = [...sql.matchAll(/"(status|role|mailboxScope|isDefault)" = \?/g)].map(
      (m) => m[1],
    );
    const patch = Object.fromEntries(columns.map((column, i) => [column, values[i]]));
    const [workspaceId, userKey, decidedAt, , ...keys] = values.slice(columns.length);
    keys.pop(); // the moment again, inside removedUnderAnyKey
    const row = member(userKey, workspaceId);
    // The compare is at the column's millisecond precision, as in SQL.
    const moment = Date.parse(`${String(decidedAt).slice(0, 23)}Z`);
    const undoPrune = /m\."revokedAt" = date_trunc\('milliseconds', \?::timestamp\)/.test(sql);
    if (
      !row ||
      (undoPrune
        ? row.status !== 'REVOKED' || time(row.revokedAt) !== moment
        : !revivableBefore(row, moment))
    )
      return 0;
    if (removedUnderAnyKey(tables, workspaceId, keys, moment)) return 0;
    Object.assign(row, patch, { revokedAt: null });
    return 1;
  }

  // revokePendingInvitationsOf
  if (/UPDATE "invitations" SET "status" = 'REVOKED'/.test(sql)) {
    const [workspaceId, subject] = values;
    const emails = (tables.user ?? [])
      .filter((u) => u.keycloakId === subject || u.id === subject)
      .map((u) => String(u.email).toLowerCase());
    const rows = (tables.invitation ?? []).filter(
      (i) =>
        i.workspaceId === workspaceId &&
        i.status === 'PENDING' &&
        emails.includes(String(i.email).toLowerCase()),
    );
    rows.forEach((i) => (i.status = 'REVOKED'));
    return rows.length;
  }

  return NOT_MEMBERSHIP_SQL;
}
