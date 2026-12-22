import { MailboxScope, MembershipStatus, Prisma, WorkspaceRole } from '@prisma/client';

/**
 * A removed member stays removed (EOREM-1..7).
 *
 * Removal keeps the membership row as REVOKED and stamps the moment in
 * `revokedAt`. Nothing issued before that moment may bring the person back.
 * This file holds the ONE clock and the ONE predicate every writer uses, so
 * the rule cannot drift between the removal, the invitation accept, the admin
 * re-add and the operator scripts:
 *
 *  - the clock is the DATABASE's (`DB_NOW`), never the app's, read in the same
 *    statement that writes the row and after the row locks are held;
 *  - every REVOKED to ACTIVE write carries `revivableBefore(moment)` inside its
 *    UPDATE's WHERE (never read, compare in JavaScript, then write);
 *  - a REVOKED row whose `revokedAt` is NULL is CLOSED: no moment is later
 *    than an unknown one. Removing the person again stamps it.
 *
 * A person is ONE User row that may be known by two membership keys (the
 * Keycloak subject, and the local User.id from before the account was linked).
 * A removal stamps the row under EVERY key of that User, and every create or
 * revive reads every key: a REVOKED row under any of them wins. The User row
 * is the lock that makes this safe: a removal and the identity link (the
 * UPDATE that sets `keycloakId`, which gives the person a new key) hold it
 * exclusively, a create or revive holds it shared, so none of them can slip
 * between the others. The link also applies a removal on record under one
 * key to the person's rows under the other (`carryRemovals`).
 *
 * WHO removed (EO-MEMBER-ADD-1): every statement that sets REVOKED writes
 * `revokedSource` in the same statement, and every statement that sets the row
 * back to ACTIVE (or any non-REVOKED status) clears it in the same statement.
 * Only the control plane's own member removal writes CONTROL_PLANE; everything
 * else writes WORKSPACE. The control plane's member ADD may open only a row
 * marked CONTROL_PLANE: the mark is part of the ONE revive predicate
 * (`revivableBefore`, `removedUnderAnyKey`), switched on by `controlPlane`;
 * the invitation and admin re-add paths call them without it. A NULL mark (a
 * row that was REVOKED before the column existed) is closed.
 *
 * Lock order, the same in every transaction that touches these rows:
 * invitations, then the workspace row, then the User row, then the
 * active-owner rows, then the person's membership rows. The workspace row
 * comes before the User row because an entitled sign-in holds it (its
 * workspace upsert) while it waits for the User row, and writing a membership
 * row needs it (the foreign key): a removal that took the User row first and
 * the workspace row second would deadlock with that sign-in.
 */

type RawClient = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;

/**
 * The database clock in the form the TIMESTAMP(3) (no zone) columns hold: UTC.
 * Bare now() / clock_timestamp() would be converted with the SESSION TimeZone
 * on the way into such a column and shift the fence by the zone offset.
 * Truncate BEFORE assignment: timestamp(3) casts round and can put a removal
 * into the next millisecond, incorrectly refusing a later decision. All clock
 * readers and writers use this same millisecond floor.
 */
export const DB_NOW = Prisma.sql`date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC')`;

/**
 * THE revive predicate, on a `memberships` row aliased `m`: the row is REVOKED,
 * its moment is known, and that moment is strictly before `moment`.
 */
export function revivableBefore(
  moment: Prisma.Sql,
  opts: { controlPlane?: boolean } = {},
): Prisma.Sql {
  const mark = opts.controlPlane
    ? Prisma.sql` AND m."revokedSource" = 'CONTROL_PLANE'`
    : Prisma.empty;
  return Prisma.sql`m."status" = 'REVOKED' AND m."revokedAt" IS NOT NULL AND m."revokedAt" < ${moment}${mark}`;
}

/** Who sets REVOKED. The control plane's own member removal is the only CONTROL_PLANE writer. */
export type RevokedSource = 'CONTROL_PLANE' | 'WORKSPACE';

/**
 * The mark a removal leaves, decided INSIDE the UPDATE from the stored row
 * (never read first, compared in code, written second). `row` is the alias of
 * the row being revoked, as it is BEFORE this statement. A workspace removal
 * always ends WORKSPACE. A control-plane removal of a row that is already
 * REVOKED keeps what is stored (WORKSPACE stays WORKSPACE, NULL stays NULL);
 * of a SUSPENDED row it writes WORKSPACE (a pause is the workspace's decision);
 * of any other row it writes CONTROL_PLANE.
 */
function revokedSourceAfter(source: RevokedSource, row: string): Prisma.Sql {
  if (source === 'WORKSPACE') return Prisma.sql`'WORKSPACE'::"MembershipRevokedSource"`;
  const r = Prisma.raw(row);
  // A pause (SUSPENDED) is the workspace's own decision: removing a paused
  // person leaves WORKSPACE, so a later ADD cannot turn them active.
  return Prisma.sql`CASE WHEN ${r}."status" = 'REVOKED' THEN ${r}."revokedSource"
        WHEN ${r}."status" = 'SUSPENDED' THEN 'WORKSPACE'::"MembershipRevokedSource"
        ELSE 'CONTROL_PLANE'::"MembershipRevokedSource" END`;
}

/**
 * The read-side twin of `revivableBefore`, for code that only asks "is this
 * invitation dead because the person was removed" (the sign-in identity gate,
 * the invitee's own list). `row` is the person's deciding membership row in the
 * invitation's workspace; both dates come from the database clock. True when
 * that row is REVOKED and the invitation was not issued strictly after the
 * removal (an unknown moment counts as "not after").
 */
export function invitationIsStale(
  row: { status: MembershipStatus; revokedAt: Date | null } | null | undefined,
  issuedAt: Date,
): boolean {
  if (!row || row.status !== MembershipStatus.REVOKED) return false;
  return row.revokedAt === null || row.revokedAt.getTime() >= issuedAt.getTime();
}

/**
 * Lock the User row(s) behind a membership key (a Keycloak subject or a local
 * User.id) and return every key that person is known by, as it is NOW.
 * 'EXCLUSIVE' for the removal and the identity link (FOR UPDATE: nobody else
 * may create, revive or re-key meanwhile); 'SHARE' for a create or a revive
 * (FOR KEY SHARE: it blocks those two and nothing else, so an ordinary update
 * of the User row, a token refresh for example, never waits on a sign-in and
 * two sign-ins of one person never deadlock). `key` itself is always in the
 * result: a subject this app has never seen has no User row.
 */
export async function lockPersonKeys(
  tx: RawClient,
  key: string,
  mode: 'EXCLUSIVE' | 'SHARE',
): Promise<string[]> {
  const strength = mode === 'EXCLUSIVE' ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR KEY SHARE`;
  const users = await tx.$queryRaw<{ id: string; keycloakId: string | null }[]>(Prisma.sql`
    SELECT "id", "keycloakId" FROM "users"
    WHERE "keycloakId" = ${key} OR "id" = ${key}
    ORDER BY "id"
    ${strength}`);
  return [...new Set([key, ...users.flatMap((u) => [u.id, u.keycloakId ?? ''])])].filter(Boolean);
}

/**
 * True (in SQL) when the person has a REVOKED row in the workspace, under ANY
 * of their keys, that `moment` is not later than. With no `moment`: any REVOKED
 * row at all. The complement of `revivableBefore`, over every key: this is
 * what makes a REVOKED row under one key win over a create or a revive under
 * another.
 */
export function removedUnderAnyKey(
  workspaceId: Prisma.Sql,
  keys: string[],
  moment: Prisma.Sql | null,
  opts: { controlPlane?: boolean } = {},
): Prisma.Sql {
  const mark = opts.controlPlane
    ? Prisma.sql` AND o."revokedSource" = 'CONTROL_PLANE'`
    : Prisma.empty;
  const unlessOlder = moment
    ? Prisma.sql`AND NOT (o."revokedAt" IS NOT NULL AND o."revokedAt" < ${moment}${mark})`
    : Prisma.empty;
  return Prisma.sql`EXISTS (
      SELECT 1 FROM "memberships" AS o
      WHERE o."workspaceId" = ${workspaceId} AND o."userKey" IN (${Prisma.join(keys)})
        AND o."status" = 'REVOKED' ${unlessOlder})`;
}

/**
 * A control plane `eventAt` may be at most five SECONDS ahead: clock skew and
 * nothing more. Measured against the DATABASE clock, in SQL, because the
 * moment it is compared with later (`revokedAt`) and the control plane's own
 * stamp are database clocks: an app node that runs a minute fast must not let
 * an event half a minute ahead through. Time only moves forward, so an
 * `eventAt` that passes here is still inside the bound when the row is
 * written; the check therefore runs first, before anything is revoked.
 */
export async function eventAtIsTooFarAhead(tx: RawClient, eventAt: Date): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ ahead: boolean }[]>(Prisma.sql`
    SELECT (${eventAt.toISOString()}::timestamptz > clock_timestamp() + interval '5 seconds') AS "ahead"`);
  return row?.ahead !== false;
}

export interface LockedMemberRow {
  userKey: string;
  role: WorkspaceRole;
  status: MembershipStatus;
  revokedAt: Date | null;
  revokedSource: RevokedSource | null;
  isDefault: boolean;
}

/**
 * Lock one person's membership rows in one workspace (every key they are known
 * by) and return them as they are NOW. FOR UPDATE for a writer; FOR SHARE for
 * a caller whose own authority must hold until its transaction commits.
 */
export async function lockMemberRows(
  tx: RawClient,
  workspaceId: string,
  userKeys: string[],
  mode: 'UPDATE' | 'SHARE' = 'UPDATE',
): Promise<LockedMemberRow[]> {
  const keys = [...new Set(userKeys.filter(Boolean))];
  if (keys.length === 0) return [];
  const strength = mode === 'SHARE' ? Prisma.sql`FOR SHARE` : Prisma.sql`FOR UPDATE`;
  return tx.$queryRaw<LockedMemberRow[]>(Prisma.sql`
    SELECT "userKey", "role"::text AS "role", "status"::text AS "status", "revokedAt",
           "revokedSource"::text AS "revokedSource", "isDefault"
    FROM "memberships"
    WHERE "workspaceId" = ${workspaceId} AND "userKey" IN (${Prisma.join(keys)})
    ORDER BY "userKey"
    ${strength}`);
}

/**
 * THE write that revokes a membership. One statement, run after the locks are
 * held:
 *
 *  - an existing row (any status, REVOKED included) becomes REVOKED and its
 *    moment moves to the LATEST of what it had, the control plane's `eventAt`
 *    and the database clock, so a repeated removal always advances the fence;
 *    At column precision a repeated removal must still advance an elapsed
 *    fence, even within the same millisecond, so prune undo cannot mistake it
 *    for the original prune. A future eventAt fence stays as given.
 *  - no row: a REVOKED row at the lowest role is written, so a sign-in or an
 *    older invitation cannot create the membership the removal just refused;
 *  - a row another transaction is creating right now: the INSERT waits for it
 *    and the conflict arm revokes it (never "nothing to do").
 */
export async function writeRevoked(
  tx: RawClient,
  workspaceId: string,
  userKey: string,
  eventAt: Date | null = null,
  source: RevokedSource = 'WORKSPACE',
): Promise<void> {
  const event = eventAt
    ? Prisma.sql`(${eventAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')`
    : Prisma.sql`NULL::timestamp`;
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "memberships" AS m
      ("userKey", "workspaceId", "role", "status", "isDefault", "createdAt", "revokedAt", "revokedSource")
    VALUES
      (${userKey}, ${workspaceId}, 'VIEWER', 'REVOKED', false, ${DB_NOW}, GREATEST(${DB_NOW}, ${event}),
       ${source}::"MembershipRevokedSource")
    ON CONFLICT ("userKey", "workspaceId") DO UPDATE
      SET "revokedSource" = ${revokedSourceAfter(source, 'm')},
          "status" = 'REVOKED',
          "isDefault" = false,
          "revokedAt" = GREATEST(m."revokedAt", ${event}, ${DB_NOW},
            CASE WHEN m."revokedAt" <= ${DB_NOW}
                 THEN m."revokedAt" + interval '1 millisecond' END)`);
}

/**
 * The same removal for the person's OTHER keys (see the file header), run
 * right after `writeRevoked` wrote the row under `subject`: the rows that
 * exist under them become REVOKED at the SAME moment (one removal, one
 * moment; a later one already on a row is kept). No row is created under a
 * key that has none: the row under the subject is what refuses a later create
 * under any key.
 */
export async function writeRevokedUnderKeys(
  tx: RawClient,
  workspaceId: string,
  subject: string,
  otherKeys: string[],
  source: RevokedSource = 'WORKSPACE',
): Promise<number> {
  if (otherKeys.length === 0) return 0;
  return tx.$executeRaw(Prisma.sql`
    UPDATE "memberships" AS m
    SET "revokedSource" = ${revokedSourceAfter(source, 'm')},
        "status" = 'REVOKED',
        "isDefault" = false,
        "revokedAt" = date_trunc('milliseconds', GREATEST(m."revokedAt", s."revokedAt"))
    FROM "memberships" AS s
    WHERE s."workspaceId" = ${workspaceId} AND s."userKey" = ${subject}
      AND m."workspaceId" = ${workspaceId} AND m."userKey" IN (${Prisma.join(otherKeys)})`);
}

/**
 * The identity link gives a person a new membership key. Called inside the
 * link's transaction, with the User row held exclusively: in every workspace
 * where the person has a REVOKED row under any of `keys`, every row they have
 * there becomes REVOKED at that removal's moment (the latest one; unknown
 * stays unknown, which is closed). The moment is carried, not moved to now:
 * an invitation issued after the removal still brings the person back. The
 * mark travels too, chosen over ALL the person's rows there, never from the
 * row whose moment wins: WORKSPACE if any REVOKED row is WORKSPACE or any row
 * is SUSPENDED (a pause is the workspace's decision), else NULL if any REVOKED
 * row is NULL, else CONTROL_PLANE; a merge never opens a closed mark.
 *
 * It only UPDATES rows. No row is written under a key that has none: every
 * create reads every key (`removedUnderAnyKey`), and an INSERT here would need
 * the workspace row after the User row, against the lock order above.
 */
export async function carryRemovals(tx: RawClient, keys: string[]): Promise<void> {
  const all = [...new Set(keys)].filter(Boolean);
  if (all.length < 2) return;
  await tx.$queryRaw(Prisma.sql`
    SELECT 1 FROM "memberships" WHERE "userKey" IN (${Prisma.join(all)})
    ORDER BY "workspaceId", "userKey" FOR UPDATE`);
  // The moment is the latest one (unknown outranks known). The MARK is chosen
  // over ALL the person's rows there, never from the row whose moment wins:
  // WORKSPACE if any REVOKED row is WORKSPACE or any row is SUSPENDED (a pause
  // is the workspace's decision), else NULL if any REVOKED row is NULL, else
  // CONTROL_PLANE. A merge never opens a closed mark.
  await tx.$executeRaw(Prisma.sql`
    UPDATE "memberships" AS m
    SET "status" = 'REVOKED', "isDefault" = false, "revokedAt" = date_trunc('milliseconds', removed."at"),
        "revokedSource" = removed."src"
    FROM (
      SELECT g."workspaceId", g."at",
        (SELECT CASE WHEN bool_or(k."status" = 'SUSPENDED')
                       OR bool_or(k."status" = 'REVOKED' AND k."revokedSource" = 'WORKSPACE') THEN 'WORKSPACE'
                     WHEN bool_or(k."status" = 'REVOKED' AND k."revokedSource" IS NULL) THEN NULL
                     ELSE 'CONTROL_PLANE' END::"MembershipRevokedSource"
           FROM "memberships" AS k
           WHERE k."workspaceId" = g."workspaceId" AND k."userKey" IN (${Prisma.join(all)})) AS "src"
      FROM (
        SELECT r."workspaceId",
               CASE WHEN bool_or(r."revokedAt" IS NULL) THEN NULL ELSE max(r."revokedAt") END AS "at"
        FROM "memberships" AS r
        WHERE r."userKey" IN (${Prisma.join(all)}) AND r."status" = 'REVOKED'
        GROUP BY r."workspaceId"
      ) AS g
    ) AS removed
    WHERE m."workspaceId" = removed."workspaceId" AND m."userKey" IN (${Prisma.join(all)})`);
}

/**
 * Revoke a row only while it still has the status the caller recorded (the
 * operator prune). Its database issue time was read after locks were held
 * and is durably recorded for successful writes before commit. True when it changed.
 */
export async function writeRevokedIfStatus(
  tx: RawClient,
  workspaceId: string,
  userKey: string,
  expected: MembershipStatus,
  issuedAt: string,
): Promise<boolean> {
  const changed = await tx.$executeRaw(Prisma.sql`
    UPDATE "memberships" AS m
    SET "status" = 'REVOKED',
        "isDefault" = false,
        "revokedSource" = 'WORKSPACE',
        "revokedAt" = GREATEST(m."revokedAt", date_trunc('milliseconds', ${issuedAt}::timestamp))
    WHERE m."workspaceId" = ${workspaceId} AND m."userKey" = ${userKey}
      AND m."status" = ${expected}::"MembershipStatus"`);
  return changed === 1;
}

/**
 * Prune and carryRemovals retain grant rows; MemberRemovalService deletes
 * them. A successful revive must not resurrect those retained permissions.
 * Call only after the conditional UPDATE succeeded, in the SAME transaction
 * with app.current_workspace set by the authorized caller. Delete only the
 * revived row's grants; failed/stale revives and other members are untouched.
 */
async function clearRevivedGrants(
  tx: RawClient,
  workspaceId: Prisma.Sql,
  userKey: string,
): Promise<void> {
  await tx.$executeRaw(Prisma.sql`
    DELETE FROM "mailbox_grants"
    WHERE "workspaceId" = ${workspaceId} AND "memberKey" = ${userKey}`);
  await tx.$executeRaw(Prisma.sql`
    DELETE FROM "agent_grants"
    WHERE "workspaceId" = ${workspaceId} AND "memberKey" = ${userKey}`);
}

/**
 * Way back (a): an invitation created AFTER the removal, accepted. The compare
 * is column to column inside the UPDATE (the invitation's `createdAt` against
 * the row's `revokedAt`, both written by the database clock), and the member
 * takes the INVITATION's role. False: the row is not REVOKED any more, or the
 * invitation is older than the removal (or the moment is unknown), under this
 * key or under any other key of the person (`keys`). No revocation source
 * bypasses this strict rule; a successful revive starts with no retained grants.
 */
export async function reviveByInvitation(
  tx: RawClient,
  args: {
    invitationId: string;
    workspaceId: string;
    userKey: string;
    keys: string[];
    makeDefault: boolean;
  },
): Promise<boolean> {
  const changed = await tx.$executeRaw(Prisma.sql`
    UPDATE "memberships" AS m
    SET "status" = 'ACTIVE', "role" = i."role", "revokedAt" = NULL, "revokedSource" = NULL, "isDefault" = ${args.makeDefault}
    FROM "invitations" AS i
    WHERE i."id" = ${args.invitationId} AND i."workspaceId" = ${args.workspaceId}
      AND i."status" = 'PENDING'
      AND m."workspaceId" = i."workspaceId" AND m."userKey" = ${args.userKey}
      AND ${revivableBefore(Prisma.sql`i."createdAt"`)}
      AND NOT ${removedUnderAnyKey(Prisma.sql`i."workspaceId"`, args.keys, Prisma.sql`i."createdAt"`)}`);
  if (changed === 1) {
    await clearRevivedGrants(
      tx,
      Prisma.sql`(SELECT "workspaceId" FROM "invitations" WHERE "id" = ${args.invitationId})`,
      args.userKey,
    );
  }
  return changed === 1;
}

/**
 * The database clock, read once, as UTC text. A deliberate re-add records its
 * moment with this BEFORE it takes any lock: if a removal commits while the
 * re-add waits, the removal is the later decision and the re-add is refused.
 * (Reading the clock inside the UPDATE would not do: PostgreSQL evaluates a
 * volatile function again when it re-checks a row after a lock wait, so the
 * waiting re-add would always look newer than the removal it waited for.)
 */
export async function readDbNow(tx: RawClient): Promise<string> {
  const rows = await tx.$queryRaw<{ now: string }[]>(
    Prisma.sql`SELECT to_char(${DB_NOW}, 'YYYY-MM-DD"T"HH24:MI:SS.MS') AS "now"`,
  );
  return rows[0].now;
}

/**
 * Way back (b): a deliberate re-add decided at
 * `decidedAt` (from `readDbNow`). A removal stamped at or after that moment
 * wins, including a control plane `eventAt` a few seconds ahead. The
 * moment is cut to the column's precision so the compare cannot be opened by
 * sub-millisecond rounding. `status` is ACTIVE for the members API; the prune
 * undo may restore SUSPENDED. Undo uses exact prune provenance instead of
 * the normal strict-before rule. Both discard the revived row's old grants.
 */
export async function reviveAt(
  tx: RawClient,
  args: {
    workspaceId: string;
    userKey: string;
    decidedAt: string;
    /** Every key of the person: a newer removal under another key refuses too. */
    keys?: string[];
    /** Undo only the prune stamped exactly at decidedAt; never a later removal. */
    restorePrune?: boolean;
    status?: MembershipStatus;
    role?: WorkspaceRole;
    mailboxScope?: MailboxScope;
    isDefault?: boolean;
    /**
     * The control plane's member ADD: only a row marked CONTROL_PLANE opens
     * (this row and every other key of the person). The in-app paths leave it off.
     */
    controlPlane?: boolean;
  },
): Promise<boolean> {
  const sets: Prisma.Sql[] = [
    Prisma.sql`"status" = ${args.status ?? MembershipStatus.ACTIVE}::"MembershipStatus"`,
    Prisma.sql`"revokedAt" = NULL`,
    Prisma.sql`"revokedSource" = NULL`,
  ];
  if (args.role !== undefined) sets.push(Prisma.sql`"role" = ${args.role}::"WorkspaceRole"`);
  if (args.mailboxScope !== undefined) {
    sets.push(Prisma.sql`"mailboxScope" = ${args.mailboxScope}::"MailboxScope"`);
  }
  if (args.isDefault !== undefined) sets.push(Prisma.sql`"isDefault" = ${args.isDefault}`);
  const moment = Prisma.sql`date_trunc('milliseconds', ${args.decidedAt}::timestamp)`;
  const predicate = args.restorePrune
    ? Prisma.sql`m."status" = 'REVOKED' AND m."revokedAt" = ${moment}`
    : revivableBefore(moment, { controlPlane: args.controlPlane });
  const keys = args.keys?.length ? args.keys : [args.userKey];
  // This row's exact prune stamp is allowed; every other key still uses the
  // strict fence (an equal, newer or unknown removal refuses the undo).
  const otherKeys = args.restorePrune ? keys.filter((key) => key !== args.userKey) : keys;
  const blocked = otherKeys.length
    ? removedUnderAnyKey(Prisma.sql`${args.workspaceId}`, otherKeys, moment, {
        controlPlane: args.controlPlane,
      })
    : Prisma.sql`false`;
  const changed = await tx.$executeRaw(Prisma.sql`
    UPDATE "memberships" AS m
    SET ${Prisma.join(sets, ', ')}
    WHERE m."workspaceId" = ${args.workspaceId} AND m."userKey" = ${args.userKey}
      AND ${predicate}
      AND NOT ${blocked}`);
  if (changed === 1) await clearRevivedGrants(tx, Prisma.sql`${args.workspaceId}`, args.userKey);
  return changed === 1;
}

/**
 * Revoke every PENDING invitation of this workspace addressed to the person
 * behind `subject` (EOREM-4): the email is compared lowercase on BOTH sides,
 * and the rows are locked in id order. Unconditional: it runs on every
 * removal, also when nothing matches. Returns how many it revoked.
 *
 * The removal calls it twice. FIRST, before it touches a membership row, and
 * waiting for any lock: invitations, then memberships, is the order the accept
 * takes, so the two never deadlock. AGAIN once it holds the person's
 * membership rows, with `skipLocked`, to catch an invitation committed in
 * between: an invitation an accept is holding at that point is skipped, not
 * waited for (the accept is about to block on the membership rows this
 * removal holds, and is then refused by the stamp and revokes it itself).
 */
export async function revokePendingInvitationsOf(
  tx: RawClient,
  workspaceId: string,
  subject: string,
  opts: { skipLocked?: boolean } = {},
): Promise<number> {
  const lock = opts.skipLocked
    ? Prisma.sql`FOR UPDATE OF i SKIP LOCKED`
    : Prisma.sql`FOR UPDATE OF i`;
  return tx.$executeRaw(Prisma.sql`
    UPDATE "invitations" SET "status" = 'REVOKED'
    WHERE "id" IN (
      SELECT i."id" FROM "invitations" AS i
      WHERE i."workspaceId" = ${workspaceId} AND i."status" = 'PENDING'
        AND lower(i."email") IN (
          SELECT lower(u."email") FROM "users" AS u
          WHERE u."keycloakId" = ${subject} OR u."id" = ${subject}
        )
      ORDER BY i."id"
      ${lock}
    )`);
}

/**
 * Create an ACTIVE membership unless a row already exists under that key, or
 * the person has a REVOKED row under ANY of their keys that stands against it:
 * for a sign-in any REVOKED row does; for an accepted invitation (pass its id)
 * one that is not older than the invitation. One statement. ON CONFLICT DO
 * NOTHING, not a caught unique violation: PostgreSQL aborts the transaction on
 * the violation, and the caller still has to read the row a concurrent removal
 * (or sign-in) wrote first. True when it inserted.
 */
export async function insertActiveMembership(
  tx: RawClient,
  args: {
    workspaceId: string;
    userKey: string;
    role: WorkspaceRole;
    isDefault: boolean;
    keys: string[];
    invitationId?: string;
    /**
     * The control plane's member ADD (EO-MEMBER-ADD-1): the person's REVOKED
     * rows under other keys stand against the create unless they are marked
     * CONTROL_PLANE and older than this moment (UTC text, as `reviveAt`'s).
     */
    controlPlaneAt?: string;
  },
): Promise<boolean> {
  const moment = args.invitationId
    ? Prisma.sql`(SELECT i."createdAt" FROM "invitations" AS i WHERE i."id" = ${args.invitationId} AND i."workspaceId" = ${args.workspaceId})`
    : args.controlPlaneAt
      ? Prisma.sql`date_trunc('milliseconds', ${args.controlPlaneAt}::timestamp)`
      : null;
  const inserted = await tx.$executeRaw(Prisma.sql`
    INSERT INTO "memberships" ("userKey", "workspaceId", "role", "status", "isDefault", "createdAt")
    SELECT ${args.userKey}, ${args.workspaceId}, ${args.role}::"WorkspaceRole",
           'ACTIVE'::"MembershipStatus", ${args.isDefault}::boolean, ${DB_NOW}
    WHERE NOT ${removedUnderAnyKey(Prisma.sql`${args.workspaceId}`, args.keys, moment, {
      controlPlane: Boolean(args.controlPlaneAt),
    })}
    ON CONFLICT ("userKey", "workspaceId") DO NOTHING`);
  return inserted === 1;
}

/**
 * Issue an invitation: a new row, or a still-PENDING one refreshed in place
 * (`existing`). Either way `createdAt` is the DATABASE clock, read in the
 * writing statement: the same clock `revokedAt` comes from, and an invitation
 * revives a removed member only when this value is later than the removal.
 * `expiresAt` is derived from the same single reading. A refresh that finds
 * the row no longer PENDING changes nothing and returns false.
 */
export async function issueInvitation(
  tx: RawClient,
  args: {
    id: string;
    existing: boolean;
    workspaceId: string;
    email: string;
    role: WorkspaceRole;
    tokenHash: string;
    invitedByKey: string;
    ttlDays: number;
  },
): Promise<boolean> {
  const clock = Prisma.sql`(SELECT ${DB_NOW} AS "now") AS c`;
  const expires = Prisma.sql`c."now" + make_interval(days => ${args.ttlDays}::int)`;
  const written = args.existing
    ? await tx.$executeRaw(Prisma.sql`
        UPDATE "invitations" AS i
        SET "role" = ${args.role}::"WorkspaceRole", "tokenHash" = ${args.tokenHash},
            "invitedByKey" = ${args.invitedByKey}, "createdAt" = c."now", "expiresAt" = ${expires}
        FROM ${clock}
        WHERE i."id" = ${args.id} AND i."workspaceId" = ${args.workspaceId}
          AND i."status" = 'PENDING'`)
    : await tx.$executeRaw(Prisma.sql`
        INSERT INTO "invitations"
          ("id", "workspaceId", "email", "role", "tokenHash", "status", "invitedByKey",
           "createdAt", "expiresAt")
        SELECT ${args.id}, ${args.workspaceId}, ${args.email}, ${args.role}::"WorkspaceRole",
               ${args.tokenHash}, 'PENDING', ${args.invitedByKey}, c."now", ${expires}
        FROM ${clock}`);
  return written === 1;
}
