import { InvitationStatus, MembershipStatus, PrismaClient } from '@prisma/client';
import { resolveUserAccess } from '../../auth/access-list';
import {
  LockedMemberRow,
  lockMemberRows,
  lockPersonKeys,
  readDbNow,
  reviveAt,
  writeRevokedIfStatus,
} from './membership-revocation';

/**
 * AUD-EO-1 one-time cleanup: before the seed was limited to the operator's
 * domains, every allow-listed customer was seeded into the single bootstrap
 * workspace (often as OWNER). This finds those memberships and, only when
 * `apply` is set, marks them REVOKED (reversible; nothing is deleted).
 *
 * A bootstrap-workspace membership is revoked ONLY when ALL hold:
 *  - it is not already REVOKED;
 *  - its key resolves to a User whose email domain is NOT in
 *    EMAIL_OPS_BOOTSTRAP_DOMAINS;
 *  - that person did not join through an ACCEPTED invitation into the
 *    bootstrap workspace (an explicit invite is a legitimate membership);
 *  - EMAIL_OPS_ACCESS_LIST (as seen by THIS process, via resolveUserAccess)
 *    does not admit that email: the operator owners seeded by migration
 *    20260603230300 sit outside the operator domains but are on the list.
 *    Run the prune with the access list trimmed to the operator entries so a
 *    customer entry does not shield a customer membership.
 * Service principals (`federation:*`) and keys with no User row are kept and
 * reported. An empty / unset domain list refuses to run (it would revoke the
 * operator too).
 *
 * Way back: with `apply`, `writeRevertRecord` is REQUIRED and is awaited with
 * only successfully changed rows' locked prior status and isDefault BEFORE
 * COMMIT (a failed record write rolls back the prune). `revertBootstrapPrune`
 * restores exactly those rows from that record.
 */
export interface BootstrapPruneRevertRecord {
  kind: 'bootstrap-membership-prune';
  /** Database UTC timestamp shared by the record and this prune's revocations. */
  issuedAt: string;
  workspaceId: string;
  rows: Array<{ userKey: string; priorStatus: MembershipStatus; priorIsDefault: boolean }>;
}

export interface BootstrapPruneOptions {
  bootstrapWorkspaceId: string;
  bootstrapDomains: string | undefined;
  apply: boolean;
  /** Durably store successful updates' revert record before commit. Required with apply. */
  writeRevertRecord?: (record: BootstrapPruneRevertRecord) => Promise<void> | void;
}

export interface BootstrapPruneResult {
  revoke: Array<{
    userKey: string;
    email: string;
    role: string;
    priorStatus: MembershipStatus;
    priorIsDefault: boolean;
  }>;
  kept: Array<{ userKey: string; reason: string }>;
  applied: boolean;
}

type PruneClient = Pick<
  PrismaClient,
  'membership' | 'user' | 'invitation' | '$executeRaw' | '$queryRaw' | '$transaction'
>;

export function parseBootstrapDomains(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((d) => d.trim().toLowerCase().replace(/^\*?@/, ''))
      .filter((d) => d.length > 0),
  );
}

function domainOf(email: string | null | undefined): string | null {
  if (typeof email !== 'string') return null;
  const at = email.lastIndexOf('@');
  if (at < 0) return null;
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase();
  return domain || null;
}

export async function pruneForeignBootstrapMemberships(
  prisma: PruneClient,
  options: BootstrapPruneOptions,
): Promise<BootstrapPruneResult> {
  const domains = parseBootstrapDomains(options.bootstrapDomains);
  if (domains.size === 0) {
    throw new Error(
      'EMAIL_OPS_BOOTSTRAP_DOMAINS is empty: refusing to prune (every bootstrap member would be revoked).',
    );
  }
  const workspaceId = options.bootstrapWorkspaceId.trim();
  if (!workspaceId) throw new Error('A bootstrap workspace id is required.');

  const memberships = await prisma.membership.findMany({
    where: { workspaceId, status: { not: MembershipStatus.REVOKED } },
    select: { userKey: true, role: true, status: true, isDefault: true },
  });
  const keys = memberships.map((m) => m.userKey).filter((k) => !k.startsWith('federation:'));
  const users = keys.length
    ? await prisma.user.findMany({
        where: { OR: [{ keycloakId: { in: keys } }, { id: { in: keys } }] },
        select: { id: true, keycloakId: true, email: true },
      })
    : [];
  const userByKey = new Map<string, { email: string }>();
  for (const u of users) {
    // The membership key is keycloakId ?? id (MembershipService.membershipKey).
    userByKey.set(u.keycloakId ?? u.id, { email: u.email });
  }
  const invitedRows = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('app.current_workspace', ${workspaceId}, true)`;
    return tx.invitation.findMany({
      where: { workspaceId, status: InvitationStatus.ACCEPTED, acceptedByKey: { in: keys } },
      select: { acceptedByKey: true },
    });
  });
  const invited = new Set(
    invitedRows.map((i) => i.acceptedByKey).filter((k): k is string => typeof k === 'string'),
  );

  const result: BootstrapPruneResult = { revoke: [], kept: [], applied: false };
  for (const m of memberships) {
    if (m.userKey.startsWith('federation:')) {
      result.kept.push({ userKey: m.userKey, reason: 'service principal' });
      continue;
    }
    const user = userByKey.get(m.userKey);
    if (!user) {
      result.kept.push({ userKey: m.userKey, reason: 'no matching user row' });
      continue;
    }
    const domain = domainOf(user.email);
    if (domain && domains.has(domain)) {
      result.kept.push({ userKey: m.userKey, reason: 'operator domain' });
      continue;
    }
    if (invited.has(m.userKey)) {
      result.kept.push({ userKey: m.userKey, reason: 'accepted invitation' });
      continue;
    }
    const access = resolveUserAccess(user.email);
    if (access.allowed) {
      result.kept.push({ userKey: m.userKey, reason: `access list admits (${access.reason})` });
      continue;
    }
    result.revoke.push({
      userKey: m.userKey,
      email: user.email,
      role: String(m.role),
      priorStatus: m.status,
      priorIsDefault: m.isDefault,
    });
  }

  if (options.apply && result.revoke.length > 0) {
    if (!options.writeRevertRecord) {
      throw new Error('Refusing to apply without a revert record writer.');
    }
    result.revoke = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "workspaces" WHERE "id" = ${workspaceId} FOR KEY SHARE`;
      const people: string[][] = [];
      for (const r of [...result.revoke].sort((a, b) => a.userKey.localeCompare(b.userKey))) {
        people.push(await lockPersonKeys(tx, r.userKey, 'EXCLUSIVE'));
      }
      const lockedRows = new Map<string, LockedMemberRow>();
      for (const keys of people) {
        for (const row of await lockMemberRows(tx, workspaceId, keys)) {
          lockedRows.set(row.userKey, row);
        }
      }
      // Re-read by locking: the candidate scan may predate another removal or
      // status/default change. Record only writes THIS prune actually performs.
      const issuedAt = await readDbNow(tx);
      const changed: BootstrapPruneResult['revoke'] = [];
      for (const candidate of result.revoke) {
        const row = lockedRows.get(candidate.userKey);
        if (
          !row ||
          row.status === MembershipStatus.REVOKED ||
          !(await writeRevokedIfStatus(tx, workspaceId, row.userKey, row.status, issuedAt))
        ) {
          result.kept.push({
            userKey: candidate.userKey,
            reason: 'skipped: membership disappeared, was revoked, or conditional write failed',
          });
          continue;
        }
        changed.push({
          ...candidate,
          role: String(row.role),
          priorStatus: row.status,
          priorIsDefault: row.isDefault,
        });
      }
      // Still inside the transaction: failure to persist the exact undo record
      // must roll back all writes, while failed writes must never enter it.
      await options.writeRevertRecord!({
        kind: 'bootstrap-membership-prune',
        workspaceId,
        issuedAt,
        rows: changed.map((r) => ({
          userKey: r.userKey,
          priorStatus: r.priorStatus,
          priorIsDefault: r.priorIsDefault,
        })),
      });
      return changed;
    });
    result.applied = true;
  }
  return result;
}

const RESTORABLE = new Set<string>([MembershipStatus.ACTIVE, MembershipStatus.SUSPENDED]);

function parseRevertRecord(raw: unknown): BootstrapPruneRevertRecord {
  const rec = raw as Partial<BootstrapPruneRevertRecord> | null;
  if (
    !rec ||
    rec.kind !== 'bootstrap-membership-prune' ||
    typeof rec.workspaceId !== 'string' ||
    !rec.workspaceId ||
    !Array.isArray(rec.rows)
  ) {
    throw new Error('Not a bootstrap-membership-prune revert record.');
  }
  for (const row of rec.rows) {
    if (
      !row ||
      typeof row.userKey !== 'string' ||
      !row.userKey ||
      !RESTORABLE.has(row.priorStatus as string) ||
      typeof row.priorIsDefault !== 'boolean'
    ) {
      throw new Error('Revert record has a malformed row; nothing restored.');
    }
  }
  if (
    typeof rec.issuedAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/.test(rec.issuedAt) ||
    !Number.isFinite(Date.parse(`${rec.issuedAt}Z`)) ||
    new Date(`${rec.issuedAt}Z`).toISOString() !== `${rec.issuedAt}Z`
  ) {
    throw new Error('Revert record has no valid issue time; nothing restored.');
  }
  return rec as BootstrapPruneRevertRecord;
}

/**
 * Undo only this prune's exact revocation, never a later removal. Old records
 * without a database issue time are refused. The same person/workspace locks
 * as other writers keep a concurrent removal or identity link from slipping
 * between the key lookup and the conditional restore.
 */
export async function revertBootstrapPrune(
  prisma: Pick<PrismaClient, '$transaction'>,
  rawRecord: unknown,
): Promise<{ restored: string[]; skipped: string[] }> {
  const record = parseRevertRecord(rawRecord);
  const restored: string[] = [];
  const skipped: string[] = [];
  for (const row of record.rows) {
    const revived = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace', ${record.workspaceId}, true)`;
      await tx.$queryRaw`SELECT 1 FROM "workspaces" WHERE "id" = ${record.workspaceId} FOR KEY SHARE`;
      const keys = await lockPersonKeys(tx, row.userKey, 'SHARE');
      await lockMemberRows(tx, record.workspaceId, keys);
      return reviveAt(tx, {
        workspaceId: record.workspaceId,
        userKey: row.userKey,
        decidedAt: record.issuedAt,
        keys,
        restorePrune: true,
        status: row.priorStatus,
        isDefault: row.priorIsDefault,
      });
    });
    (revived ? restored : skipped).push(row.userKey);
  }
  return { restored, skipped };
}
