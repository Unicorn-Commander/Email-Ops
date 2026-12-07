import { InvitationStatus, MembershipStatus, PrismaClient } from '@prisma/client';
import { resolveUserAccess } from '../../auth/access-list';
import { readDbNow, reviveAt, writeRevokedIfStatus } from './membership-revocation';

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
 * every affected row's prior status and isDefault BEFORE any row changes (a
 * failed write aborts the prune). `revertBootstrapPrune` restores exactly
 * those rows from that record.
 */
export interface BootstrapPruneRevertRecord {
  kind: 'bootstrap-membership-prune';
  workspaceId: string;
  rows: Array<{ userKey: string; priorStatus: MembershipStatus; priorIsDefault: boolean }>;
}

export interface BootstrapPruneOptions {
  bootstrapWorkspaceId: string;
  bootstrapDomains: string | undefined;
  apply: boolean;
  /** Durably store the revert record; awaited before any update. Required with apply. */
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
    await options.writeRevertRecord({
      kind: 'bootstrap-membership-prune',
      workspaceId,
      rows: result.revoke.map((r) => ({
        userKey: r.userKey,
        priorStatus: r.priorStatus,
        priorIsDefault: r.priorIsDefault,
      })),
    });
    for (const r of result.revoke) {
      // Only a row still in the recorded state changes, so the record stays
      // exact. EOREM-1: REVOKED is stamped by the database clock in the same
      // statement, like every other write of it.
      await writeRevokedIfStatus(prisma, workspaceId, r.userKey, r.priorStatus);
    }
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
  return rec as BootstrapPruneRevertRecord;
}

/**
 * Restore exactly the rows a prune revoked, from its revert record. A row is
 * restored only if it is still REVOKED (a later deliberate change is left
 * alone and reported as skipped).
 *
 * EOREM-3: this is a REVOKED to ACTIVE (or SUSPENDED) write, so it carries the
 * one revive predicate, decided at the moment the undo starts: a row revoked
 * at an unknown moment, or stamped ahead of that moment, is skipped. Note the
 * limit: a removal no longer deletes the row, so a person who was removed
 * again AFTER the prune is still REVOKED and is restored too. Check the
 * record against the roster before an undo long after the prune.
 */
export async function revertBootstrapPrune(
  prisma: Pick<PrismaClient, '$executeRaw' | '$queryRaw'>,
  rawRecord: unknown,
): Promise<{ restored: string[]; skipped: string[] }> {
  const record = parseRevertRecord(rawRecord);
  const decidedAt = await readDbNow(prisma);
  const restored: string[] = [];
  const skipped: string[] = [];
  for (const row of record.rows) {
    const revived = await reviveAt(prisma, {
      workspaceId: record.workspaceId,
      userKey: row.userKey,
      decidedAt,
      status: row.priorStatus,
      isDefault: row.priorIsDefault,
    });
    (revived ? restored : skipped).push(row.userKey);
  }
  return { restored, skipped };
}
