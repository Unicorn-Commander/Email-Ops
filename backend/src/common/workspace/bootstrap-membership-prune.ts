import { InvitationStatus, MembershipStatus, PrismaClient } from '@prisma/client';
import { resolveUserAccess } from '../../auth/access-list';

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
 */
export interface BootstrapPruneOptions {
  bootstrapWorkspaceId: string;
  bootstrapDomains: string | undefined;
  apply: boolean;
}

export interface BootstrapPruneResult {
  revoke: Array<{ userKey: string; email: string; role: string }>;
  kept: Array<{ userKey: string; reason: string }>;
  applied: boolean;
}

type PruneClient = Pick<PrismaClient, 'membership' | 'user' | 'invitation'>;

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
    select: { userKey: true, role: true },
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
  const invited = new Set(
    (
      await prisma.invitation.findMany({
        where: { workspaceId, status: InvitationStatus.ACCEPTED, acceptedByKey: { in: keys } },
        select: { acceptedByKey: true },
      })
    )
      .map((i) => i.acceptedByKey)
      .filter((k): k is string => typeof k === 'string'),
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
    result.revoke.push({ userKey: m.userKey, email: user.email, role: String(m.role) });
  }

  if (options.apply && result.revoke.length > 0) {
    await prisma.membership.updateMany({
      where: {
        workspaceId,
        userKey: { in: result.revoke.map((r) => r.userKey) },
        status: { not: MembershipStatus.REVOKED },
      },
      data: { status: MembershipStatus.REVOKED, isDefault: false },
    });
    result.applied = true;
  }
  return result;
}
