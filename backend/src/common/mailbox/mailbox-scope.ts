import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { MembershipStatus, Prisma, WorkspaceRole } from '@prisma/client';
import { assertMayActThroughMailbox } from './mailbox-fence';
import { currentMailboxPrincipalScope } from './mailbox-principal';

export type MailboxScopeDb = Parameters<typeof resolveMailboxScope>[0];
export interface ResolvedMailboxScope {
  ids: string[];
  governed: boolean;
  unrestricted: boolean;
  /** True only when a non-empty PAT allowlist narrowed the normal user scope. */
  patScoped?: boolean;
  /**
   * EO-VIS-1: the agents this member was granted (ids and keys). A governed
   * caller sees only these agents and the mailbox-less agent-inbox drafts they
   * staged. Empty for an ungoverned caller (who is not fenced by them).
   */
  agentIds?: string[];
  agentKeys?: string[];
  /**
   * EO171-R2-2: every agent key of the workspace, so a mailbox-less queue item
   * (SMS, notice, cleanup) staged by an agent is told apart from one raised by
   * a system source (mail rule, connector). Undefined when not resolved.
   */
  workspaceAgentKeys?: string[];
  /** The caller's ACTIVE membership role, when one was resolved. */
  role?: WorkspaceRole;
  /** Every key the caller is known by (membership key, User.id, keycloakId). */
  memberKeys?: string[];
}

/** Stable machine-readable denial for a PAT selecting a mailbox outside its allowlist. */
export class MailboxOutOfScopeException extends ForbiddenException {
  constructor() {
    super({
      statusCode: 403,
      error: 'Forbidden',
      code: 'mailbox_out_of_scope',
      message: 'mailbox_out_of_scope',
    });
  }
}

type MailboxScopeDbShape = {
  mailboxGrant?: {
    findMany?: (args: any) => Promise<Array<{ mailboxAccountId: string }> | undefined>;
  };
  agentGrant?: { findMany?: (args: any) => Promise<Array<{ agentId: string }> | undefined> };
  agent?: { findMany?: (args: any) => Promise<Array<{ id: string; key: string }> | undefined> };
  membership?: {
    findUnique: (args: any) => Promise<any>;
    findFirst?: (args: any) => Promise<any>;
  };
  user?: { findFirst: (args: any) => Promise<{ id: string; keycloakId: string | null } | null> };
  mailboxAccount?: {
    findMany?: (
      args: any,
    ) => Promise<Array<{ id: string; ownerKind?: string; ownerKey?: string | null }> | undefined>;
  };
};

/**
 * The one mailbox visibility resolver used by human mail, MCP, and mailbox
 * management paths. `userKey` is the membership key (normally the Keycloak
 * subject; local User.id is accepted for the legacy/local auth path).
 *
 * A missing membership is deliberately treated as ungoverned. The guarded
 * request paths reject that caller when tenancy is enabled; this fallback keeps
 * the existing single-tenant/legacy service seams compatible while those paths
 * are exercised directly by workers and older tests.
 */
export async function resolveMailboxScope(
  db: MailboxScopeDbShape,
  workspaceId: string,
  userKey: string | null,
): Promise<ResolvedMailboxScope> {
  const patScope = currentMailboxPrincipalScope();
  const narrowToPat = async (scope: ResolvedMailboxScope): Promise<ResolvedMailboxScope> => {
    if (!patScope || patScope.mailboxIds.length === 0) return scope;
    const allowed = new Set(patScope.mailboxIds);
    const rows =
      (await db.mailboxAccount?.findMany?.({
        where: { workspaceId, id: { in: scope.ids.filter((id) => allowed.has(id)) } },
        select: { id: true, ownerKind: true, ownerKey: true },
      })) ?? [];
    const callerKeys = new Set(keys);
    const currentlyUsable = new Set(
      rows
        .filter(
          (row) => row.ownerKind !== 'HUMAN' || (!!row.ownerKey && callerKeys.has(row.ownerKey)),
        )
        .map((row) => row.id),
    );
    return {
      ...scope,
      ids: scope.ids.filter((id) => allowed.has(id) && currentlyUsable.has(id)),
      governed: true,
      unrestricted: false,
      patScoped: true,
    };
  };
  const keys = new Set<string>();
  let canonicalKey: string | null = null;
  if (userKey?.trim()) keys.add(userKey.trim());
  if (userKey?.trim() && db.user?.findFirst) {
    const user = await db.user.findFirst({
      where: { OR: [{ keycloakId: userKey.trim() }, { id: userKey.trim() }] },
      select: { id: true, keycloakId: true },
    });
    if (user?.id) keys.add(user.id);
    if (user?.keycloakId) keys.add(user.keycloakId);
    canonicalKey = user?.keycloakId ?? null;
  }

  // A user can hold a membership row under BOTH keys (legacy User.id and
  // keycloakId) with different roles/scopes. Fixed tiebreak: the keycloakId row
  // is canonical and is tried first, whichever key the auth path handed us; the
  // other keys are consulted only when no canonical row exists. The first row
  // found decides alone (a suspended canonical row is not rescued by a stale
  // legacy row).
  let membership: any = null;
  if (db.membership?.findUnique && userKey?.trim()) {
    const ordered = [...new Set([canonicalKey ?? userKey.trim(), userKey.trim(), ...keys])];
    for (const key of ordered) {
      membership = await db.membership.findUnique({
        where: { userKey_workspaceId: { userKey: key, workspaceId } },
        select: { role: true, status: true, mailboxScope: true, userKey: true },
      });
      if (membership) break;
    }
  }

  const all = async () => {
    const rows =
      (await db.mailboxAccount?.findMany?.({
        // EO-EXP-1: a disconnected mailbox (active:false, creds wiped) must drop
        // out of scope so its stored emailMessage rows are no longer readable.
        where: { workspaceId, active: true },
        select: { id: true },
      })) ?? [];
    return rows.map((row) => row.id);
  };

  // No membership is an auth-layer concern. Keep the old single-tenant service
  // behavior here; a guarded tenancy-on request never reaches this fallback.
  if (!membership) return narrowToPat({ ids: await all(), governed: false, unrestricted: true });
  if (membership.status !== MembershipStatus.ACTIVE) {
    return narrowToPat({
      ids: [],
      governed: true,
      unrestricted: false,
      agentIds: [],
      agentKeys: [],
    });
  }

  // EO-VIS-1 (Aaron, 11-24): a member sees and acts through ONLY the HUMAN
  // mailboxes they own, the SHARED/AGENT mailboxes granted to them, and the
  // AGENT mailboxes of the agents granted to them. Role does not widen it:
  // OWNER/ADMIN never read a coworker's private mail (see EO171-R3-8 below for
  // what they do see), and the legacy ALL scope no longer means "every
  // mailbox": the migration 20261124180000_member_grants turned a non-admin
  // ALL member's access into grant rows once.
  const grants = await memberGrants(db, workspaceId, membership.userKey ?? userKey!.trim());
  // EO171-R3-8 (Kit recommendation, Aaron deciding): an OWNER/ADMIN uses every
  // SHARED/AGENT mailbox and every agent of the workspace DYNAMICALLY,
  // including ones created after deploy; no grant row is needed. A coworker's
  // HUMAN mailbox stays out, whatever the role.
  const adminRole =
    membership.role === WorkspaceRole.OWNER || membership.role === WorkspaceRole.ADMIN;
  if (adminRole && grants.workspaceAgents) {
    grants.agentIds = grants.workspaceAgents.map((a) => a.id);
    grants.agentKeys = grants.workspaceAgents.map((a) => a.key);
  }
  const owned =
    (await db.mailboxAccount?.findMany?.({
      where: {
        workspaceId,
        // EO-EXP-1: never scope a disconnected (active:false) mailbox, whatever
        // the role — its emailMessage rows must stop listing/opening.
        active: true,
        OR: [
          { ownerKind: 'HUMAN', ownerKey: { in: [...keys] } },
          ...(adminRole ? [{ ownerKind: { in: ['SHARED', 'AGENT'] } }] : []),
          // A grant never opens a HUMAN mailbox: only SHARED/AGENT rows match.
          ...(grants.mailboxIds.length
            ? [{ ownerKind: { in: ['SHARED', 'AGENT'] }, id: { in: grants.mailboxIds } }]
            : []),
          ...(grants.agentKeys.length
            ? [{ ownerKind: 'AGENT', ownerKey: { in: grants.agentKeys } }]
            : []),
          ...(grants.agentIds.length
            ? [
                {
                  ownerKind: 'AGENT',
                  agentMailboxes: { some: { agentId: { in: grants.agentIds } } },
                },
              ]
            : []),
        ],
      },
      select: { id: true },
    })) ?? [];
  return narrowToPat({
    ids: owned.map((row) => row.id),
    governed: true,
    unrestricted: false,
    agentIds: grants.agentIds,
    agentKeys: grants.agentKeys,
    workspaceAgentKeys: grants.workspaceAgentKeys,
    role: membership.role,
    memberKeys: [...keys],
  });
}

/** OWNER or ADMIN, ACTIVE in the workspace (the scope's resolved role). */
export function isWorkspaceAdmin(scope: ResolvedMailboxScope): boolean {
  return scope.role === WorkspaceRole.OWNER || scope.role === WorkspaceRole.ADMIN;
}

/**
 * EO171-R3-3: may this caller MANAGE the mailbox ACCOUNT (list its metadata,
 * deactivate, reassign, delete)? Anyone who may use it, plus an OWNER/ADMIN
 * for every mailbox of the workspace, a coworker's HUMAN mailbox included.
 * Management is metadata and lifecycle only: every mail, thread and draft
 * reader still uses `ids`, which never holds a coworker's HUMAN mailbox. A
 * mailbox-allowlisted PAT never widens past its allowlist.
 */
export function mayManageMailbox(scope: ResolvedMailboxScope, mailboxId: string): boolean {
  if (!scope.governed || scope.ids.includes(mailboxId)) return true;
  return !scope.patScoped && isWorkspaceAdmin(scope);
}

/** The grant rows of one member (EO-VIS-1). A client without the grant models reads none. */
async function memberGrants(
  db: MailboxScopeDbShape,
  workspaceId: string,
  memberKey: string,
): Promise<{
  mailboxIds: string[];
  agentIds: string[];
  agentKeys: string[];
  workspaceAgentKeys?: string[];
  workspaceAgents?: Array<{ id: string; key: string }>;
}> {
  const mailboxRows =
    (await db.mailboxGrant?.findMany?.({
      where: { workspaceId, memberKey },
      select: { mailboxAccountId: true },
    })) ?? [];
  const agentRows =
    (await db.agentGrant?.findMany?.({
      where: { workspaceId, memberKey },
      select: { agentId: true },
    })) ?? [];
  const agentIds = [...new Set(agentRows.map((r) => r.agentId))];
  const agents = agentIds.length
    ? ((await db.agent?.findMany?.({
        where: { workspaceId, id: { in: agentIds } },
        select: { id: true, key: true },
      })) ?? [])
    : [];
  const workspaceAgents = await db.agent?.findMany?.({
    where: { workspaceId },
    select: { id: true, key: true },
  });
  return {
    mailboxIds: [...new Set(mailboxRows.map((r) => r.mailboxAccountId))],
    agentIds: agents.map((a) => a.id),
    agentKeys: agents.map((a) => a.key),
    ...(workspaceAgents
      ? { workspaceAgentKeys: workspaceAgents.map((a) => a.key), workspaceAgents }
      : {}),
  };
}

/**
 * EO-VIS-1: the agent-inbox predicate for a resolved scope, shared by the queue
 * (list/get/approve/reject/bulk), the home summary and the stats readers.
 * An email draft follows its staged mailbox; a draft staged without a mailbox is
 * visible to members granted the agent that drafted it (and see EO171-R3-4).
 *
 * EO171-R2-2: an item with no email message (SMS, notice, cleanup) staged by
 * an AGENT follows that agent's grant, like an email draft. An item raised by
 * a system source that is not an agent of the workspace (a mail rule, a
 * connector, no drafter) keeps its own owner/approval-tier checks.
 */
export function agentInboxVisibleWhere(
  scope: ResolvedMailboxScope,
): Prisma.AgentInboxItemWhereInput {
  if (!scope.governed) return {};
  const agentKeys = scope.agentKeys ?? [];
  return {
    OR: [
      ...(agentKeys.length ? [{ messageId: null, draftedBy: { in: agentKeys } }] : []),
      ...nonAgentDrafter(scope.workspaceAgentKeys).map((d) => ({ messageId: null, ...d })),
      { message: { is: { mailboxAccountId: { in: scope.ids } } } },
      ...(agentKeys.length
        ? [{ draftedBy: { in: agentKeys }, message: { is: { mailboxAccountId: null } } }]
        : []),
      // EO171-R3-4: an email draft staged with no mailbox by a drafter that is
      // not an agent of the workspace (or by no one) is never orphaned: its
      // drafter sees it, and so does every OWNER/ADMIN.
      ...(scope.memberKeys?.length
        ? [{ draftedBy: { in: scope.memberKeys }, message: { is: { mailboxAccountId: null } } }]
        : []),
      ...(isWorkspaceAdmin(scope)
        ? nonAgentDrafter(scope.workspaceAgentKeys).map((d) => ({
            ...d,
            message: { is: { mailboxAccountId: null } },
          }))
        : []),
    ],
  };
}

/** Drafter predicates for "not an agent of this workspace". */
function nonAgentDrafter(
  workspaceAgentKeys: string[] | undefined,
): Prisma.AgentInboxItemWhereInput[] {
  if (!workspaceAgentKeys || workspaceAgentKeys.length === 0) return [{}];
  return [{ draftedBy: null }, { draftedBy: { notIn: workspaceAgentKeys } }];
}

/** EO-VIS-1: the agent rows a resolved scope may see (granted agents only). */
export function agentVisibleWhere(scope: ResolvedMailboxScope): Prisma.AgentWhereInput {
  // AND, never a bare `id` key: spread into a where that already names an id,
  // a bare key would REPLACE that id filter instead of narrowing it.
  return scope.governed ? { AND: [{ id: { in: scope.agentIds ?? [] } }] } : {};
}

/** The public resolver named by the mailbox-scope contract. */
export async function visibleMailboxIds(
  db: Parameters<typeof resolveMailboxScope>[0],
  workspaceId: string,
  userKey: string | null,
): Promise<string[]> {
  return (await resolveMailboxScope(db, workspaceId, userKey)).ids;
}

/**
 * Guard an already-loaded mailbox for auxiliary mailbox surfaces (contacts,
 * signatures, vacation, rules, and management). Governed human members get a
 * 404 for an out-of-scope id; a mailbox-scoped PAT gets the stable 403. Every
 * caller, governed or not, still passes the HUMAN-owner fence
 * (ForbiddenException), exactly as on main: scope narrows access and never
 * widens it.
 */
export async function assertMailboxVisible(
  db: MailboxScopeDb,
  workspaceId: string,
  userKey: string | null,
  mailbox: { id: string; ownerKind: string; ownerKey: string | null },
): Promise<void> {
  const scope = await resolveMailboxScope(db, workspaceId, userKey);
  if (scope.governed && !scope.ids.includes(mailbox.id)) {
    if (scope.patScoped) throw new MailboxOutOfScopeException();
    throw new NotFoundException('Mailbox not found.');
  }
  await assertMayActThroughMailbox(
    db as unknown as { user: { findFirst: (args: any) => Promise<any> } },
    mailbox,
    userKey,
  );
}
