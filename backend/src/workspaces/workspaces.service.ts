/**
 * WorkspacesService — the multi-org tenancy layer (create-org, members + RBAC,
 * invitations) on top of the existing Workspace + Membership foundation.
 *
 * An org == a Workspace == a hard tenant. This service owns the surface that was
 * missing: minting a new org (the caller becomes its OWNER), listing + managing
 * its members, and the invite → accept flow.
 *
 * `workspaces` and `memberships` are global control tables. Invitations are
 * workspace scoped: admin paths use `withWorkspace` ahead of their follow-up
 * RLS policy. Accept-by-token and
 * list-mine resolve through the filtered system client, since they have no
 * workspace context at entry.
 *
 * The fence is enforced HERE, in app code, by resolving the caller's ACTUAL
 * membership role per request (`resolveCallerRole`) — NOT the membership guard's
 * role (which is permissive OWNER-for-everyone while EMAIL_OPS_TENANCY_ENABLED is
 * off). That makes per-org permissions real regardless of the global flag: you
 * can only manage an org you are actually an ADMIN+ of, and you can never grant a
 * role above your own or strand an org with zero owners.
 */

import { createHash, randomBytes, randomUUID } from 'crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Invitation,
  InvitationStatus,
  MailboxOwnerKind,
  Membership,
  MembershipStatus,
  Prisma,
  User,
  WorkspaceRole,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  MemberGrantSet,
  readMemberGrants,
  replaceMemberGrants,
} from '../common/mailbox/member-grants';
import { MembershipService } from '../common/workspace/membership.service';
import {
  insertActiveMembership,
  invitationIsStale,
  issueInvitation,
  LockedMemberRow,
  lockMemberRows,
  lockPersonKeys,
  readDbNow,
  reviveAt,
  reviveByInvitation,
} from '../common/workspace/membership-revocation';
import { MemberRemovalService, RevocationPlan } from '../provisioning/member-removal.service';
import { MyWorkspace } from '../common/workspace/list-my-workspaces';
import { ucUidOf } from '../common/workspace/workspace.util';
import { roleAtLeast, roleRank } from '../common/workspace/role-rank';
import {
  CreateOrgInput,
  InviteInput,
  InviteView,
  MemberView,
  MyInviteView,
  UpdateMemberInput,
  MemberGrantsView,
  mailboxScopeToWire,
  inviteStatusToWire,
  roleToWire,
  statusToWire,
} from './workspaces.types';

/** Invitations live for two weeks unless re-issued. */
const INVITE_TTL_DAYS = 14;

/** 409 with a machine-readable code (the members and invitations API). */
function conflict(code: string, message: string): ConflictException {
  return new ConflictException({ statusCode: 409, error: 'Conflict', code, message });
}
export const CALENDAR_BACKEND_VALUES = ['legacy', 'core'] as const;
export type CalendarBackend = (typeof CALENDAR_BACKEND_VALUES)[number];

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

@Injectable()
export class WorkspacesService {
  private readonly removal: MemberRemovalService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly membership: MembershipService,
    @Optional() removal?: MemberRemovalService,
    @Optional() private readonly config: ConfigService = new ConfigService(),
  ) {
    this.removal = removal ?? new MemberRemovalService(prisma);
  }

  private readonly logger = new Logger(WorkspacesService.name);

  // ── create / rename org ─────────────────────────────────────────────────

  /**
   * Create a new org. The caller becomes its OWNER; it is their default org iff
   * they had no prior membership. Mints the workspace id (Email-Ops becomes an
   * org minter for native orgs) + a unique slug derived from the display name.
   */
  async createOrg(user: User, input: CreateOrgInput): Promise<MyWorkspace> {
    const displayName = input.displayName.trim();
    if (!displayName) throw new BadRequestException('A display name is required.');

    const userKey = MembershipService.membershipKey(user);
    const priorMemberships = await this.membership.listActiveMemberships(user);
    const isDefault = priorMemberships.length === 0;

    const id = randomUUID();
    const slug = await this.uniqueSlug(input.slug?.trim() || displayName);

    const workspace = await this.prisma.workspace.create({
      data: { id, slug, displayName },
    });
    await this.prisma.membership.create({
      data: {
        userKey,
        workspaceId: workspace.id,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
        isDefault,
      },
    });

    return {
      workspace_id: workspace.id,
      slug: workspace.slug,
      display_name: workspace.displayName,
      role: roleToWire(WorkspaceRole.OWNER),
      is_default: isDefault,
    };
  }

  /** Rename an org (display name). ADMIN+. */
  async renameOrg(workspaceId: string, user: User, displayName: string): Promise<MyWorkspace> {
    const role = await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);
    const name = displayName.trim();
    if (!name) throw new BadRequestException('A display name is required.');
    const ws = await this.prisma.workspace.update({
      where: { id: workspaceId },
      data: { displayName: name },
    });
    const mine = await this.callerMembership(workspaceId, user);
    return {
      workspace_id: ws.id,
      slug: ws.slug,
      display_name: ws.displayName,
      role: roleToWire(role),
      is_default: mine?.isDefault ?? false,
    };
  }

  /** Read workspace settings for any active member. */
  async getWorkspaceSettings(
    workspaceId: string,
    user: User,
  ): Promise<{ calendar_backend: CalendarBackend }> {
    await this.requireMember(workspaceId, user);
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { calendarBackend: true },
    });
    if (!workspace) throw new NotFoundException('Workspace not found.');
    return { calendar_backend: this.assertCalendarBackend(workspace.calendarBackend) };
  }

  /** Update workspace settings during the operator-controlled cutover only. */
  async updateWorkspaceSettings(
    workspaceId: string,
    user: User,
    input: { calendarBackend: string },
  ): Promise<{ calendar_backend: CalendarBackend }> {
    const role = await this.requireMember(workspaceId, user);
    if (!this.operatorSwitchEnabled() || role !== WorkspaceRole.OWNER) {
      throw new ForbiddenException(
        'The calendar backend is changed by the operator during cutover.',
      );
    }
    const calendarBackend = this.parseCalendarBackend(input.calendarBackend);
    const current = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { calendarBackend: true },
    });
    if (!current) throw new NotFoundException('Workspace not found.');
    const from = this.assertCalendarBackend(current.calendarBackend);
    const workspace = await this.prisma.workspace.update({
      where: { id: workspaceId },
      data: { calendarBackend },
      select: { calendarBackend: true },
    });
    this.logger.log(
      `calendar backend switch workspace=${workspaceId} caller=${MembershipService.membershipKey(user)} from=${from} to=${calendarBackend}`,
    );
    return { calendar_backend: this.assertCalendarBackend(workspace.calendarBackend) };
  }

  // ── members ─────────────────────────────────────────────────────────────

  /** The org roster. Any active member may view. A REVOKED row is a removal on
   * record, not a member: it is never listed (EOREM-7). */
  async listMembers(workspaceId: string, user: User): Promise<MemberView[]> {
    await this.requireMember(workspaceId, user);
    const callerKeys = new Set(this.callerKeys(user));

    const memberships = await this.prisma.membership.findMany({
      where: { workspaceId, status: { not: MembershipStatus.REVOKED } },
      orderBy: [{ role: 'desc' }, { createdAt: 'asc' }],
    });
    const users = await this.usersByKey(memberships.map((m) => m.userKey));

    return memberships.map((m) => {
      const u = users.get(m.userKey);
      return {
        user_key: m.userKey,
        email: u?.email ?? null,
        display_name: u ? this.userDisplayName(u) : null,
        role: roleToWire(m.role),
        status: statusToWire(m.status),
        mailbox_scope: mailboxScopeToWire(m.mailboxScope),
        is_default: m.isDefault,
        is_self: callerKeys.has(m.userKey),
        created_at: m.createdAt.toISOString(),
      };
    });
  }

  // ── member grants (EO-VIS-1) ──────────────────────────────────────────

  /**
   * One member's grants plus what may be granted (SHARED/AGENT mailboxes and
   * agents; never a HUMAN mailbox). ADMIN+. Null when the target is not in the
   * org (404). Managing grants reads no mail.
   */
  async getMemberGrants(
    workspaceId: string,
    user: User,
    targetUserKey: string,
  ): Promise<MemberGrantsView | null> {
    await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);
    const target = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
    });
    if (!target || target.status === MembershipStatus.REVOKED) return null;
    return this.prisma.withWorkspace(workspaceId, MembershipService.membershipKey(user), (tx) =>
      this.grantsView(tx, workspaceId, targetUserKey),
    );
  }

  /** Replace one member's grants. ADMIN+. 400 on a HUMAN mailbox or a foreign id. */
  async setMemberGrants(
    workspaceId: string,
    user: User,
    targetUserKey: string,
    next: MemberGrantSet,
  ): Promise<MemberGrantsView | null> {
    await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);
    const target = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
    });
    if (!target || target.status === MembershipStatus.REVOKED) return null;
    const callerKey = MembershipService.membershipKey(user);
    // EO171-R2-3 (decision): an ADMIN/OWNER may grant themselves a SHARED or
    // AGENT mailbox or an agent; a lower role never can (requireRole above).
    // A self-grant is audited: each grant row records grantedByKey (here the
    // member themselves) and the service logs a distinct self-grant line.
    const selfGrant = targetUserKey === callerKey || targetUserKey === user.id;
    return this.prisma.withWorkspace(workspaceId, callerKey, async (tx) => {
      // EOREM-1: the grants no longer go with the row (it stays, REVOKED), so
      // a grant must never be written onto a row a removal is revoking. Hold
      // the member's row FOR SHARE and re-read it: the removal takes the same
      // row FOR UPDATE before it deletes the grants.
      const [locked] = await lockMemberRows(tx, workspaceId, [targetUserKey], 'SHARE');
      if (!locked || locked.status === MembershipStatus.REVOKED) return null;
      await replaceMemberGrants(tx, workspaceId, targetUserKey, next, callerKey);
      if (selfGrant) {
        this.logger.warn(
          `member self-grant workspace=${workspaceId} member=${targetUserKey} mailboxes=${next.mailboxIds.length} agents=${next.agentIds.length}`,
        );
      }
      this.logger.log(
        `member grants set workspace=${workspaceId} member=${targetUserKey} by=${callerKey} mailboxes=${next.mailboxIds.length} agents=${next.agentIds.length}`,
      );
      return this.grantsView(tx, workspaceId, targetUserKey);
    });
  }

  private async grantsView(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    memberKey: string,
  ): Promise<MemberGrantsView> {
    const [grants, mailboxes, agents] = await Promise.all([
      readMemberGrants(tx, workspaceId, memberKey),
      tx.mailboxAccount.findMany({
        where: {
          workspaceId,
          ownerKind: { in: [MailboxOwnerKind.SHARED, MailboxOwnerKind.AGENT] },
        },
        select: { id: true, emailAddress: true, ownerKind: true },
        orderBy: { emailAddress: 'asc' },
      }),
      tx.agent.findMany({
        where: { workspaceId },
        select: { id: true, key: true, displayName: true },
        orderBy: { displayName: 'asc' },
      }),
    ]);
    return {
      user_key: memberKey,
      mailbox_ids: grants.mailboxIds,
      agent_ids: grants.agentIds,
      grantable_mailboxes: mailboxes.map((m) => ({
        id: m.id,
        email_address: m.emailAddress,
        owner_kind: m.ownerKind.toLowerCase(),
      })),
      grantable_agents: agents.map((a) => ({ id: a.id, key: a.key, display_name: a.displayName })),
    };
  }

  /** Change a member's role/status. ADMIN+. Cannot act on a higher-ranked member,
   * cannot grant above the caller's own rank, cannot strand the org with 0
   * active owners. Returns null when the target isn't in the org (→ 404).
   *
   * Status changes (EOREM-5): every write is conditional on the status this
   * call read, so a change that lands in between is a 409, never overwritten.
   *  - suspend / resume: ACTIVE ⇄ SUSPENDED;
   *  - `revoked`: the removal itself (the one function that writes REVOKED);
   *  - `active` on a REVOKED member: the explicit admin re-add (EOREM-3 b).
   * A REVOKED row is not a member: any other change to it is a 404. */
  async updateMember(
    workspaceId: string,
    user: User,
    targetUserKey: string,
    patch: UpdateMemberInput,
  ): Promise<MemberView | null> {
    // The moment of a re-add is the moment it was ASKED for: read the database
    // clock before anything else, so a removal that commits while this call is
    // still running is the later decision and wins.
    const decidedAt =
      patch.status === MembershipStatus.ACTIVE ? await readDbNow(this.prisma) : null;
    const callerRole = await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);

    const target = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
    });
    if (!target) return null;
    const readd = patch.status === MembershipStatus.ACTIVE;
    if (target.status === MembershipStatus.REVOKED && !readd) return null;

    // An admin cannot act on someone who outranks them (e.g. demote an owner).
    if (
      !this.callerKeys(user).includes(targetUserKey) &&
      roleRank(target.role) > roleRank(callerRole)
    ) {
      throw new ForbiddenException('Cannot modify a member with a higher role than yours.');
    }
    if (patch.role !== undefined && roleRank(patch.role) > roleRank(callerRole)) {
      throw new ForbiddenException('Cannot grant a role above your own.');
    }

    // EOREM-1: REVOKED has ONE writer. Revoking through this route is the same
    // removal the DELETE runs (credentials, grants, invitations, the stamp).
    if (patch.status === MembershipStatus.REVOKED) {
      if (patch.role !== undefined || patch.mailboxScope !== undefined) {
        throw new BadRequestException('A removal takes no other change.');
      }
      await this.removal.remove(workspaceId, targetUserKey, {
        protectLastOwner: true,
        actorUcUid: ucUidOf(user),
      });
      const removed = await this.prisma.membership.findUnique({
        where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
      });
      return removed ? this.toMemberView(removed, user) : null;
    }

    const data: Prisma.MembershipUpdateManyMutationInput = {
      ...(patch.role !== undefined ? { role: patch.role } : {}),
      // EO-MEMBER-ADD-1: a status write that is not REVOKED clears the mark with it.
      ...(patch.status !== undefined ? { status: patch.status, revokedSource: null } : {}),
      ...(patch.mailboxScope !== undefined ? { mailboxScope: patch.mailboxScope } : {}),
    };
    // Last-owner protection — the count check + the write run in ONE transaction
    // that LOCKS the active-owner rows (FOR UPDATE), so two concurrent owner-
    // affecting changes serialize and can't both pass the check (the TOCTOU race).
    // The target is re-read under the lock (its role/status may have moved).
    const updated = await this.prisma.$transaction(async (tx) => {
      // requireRole above authorized this workspace; grant cleanup is RLS-scoped.
      await tx.$executeRaw`SELECT set_config('app.current_workspace', ${workspaceId}, true)`;
      // A re-add is a revive: hold the person's User row (a removal holds it
      // exclusively) and read every key they are known by under it.
      const personKeys = readd ? await lockPersonKeys(tx, targetUserKey, 'SHARE') : [];
      await this.lockActiveOwners(tx, workspaceId);
      const fresh = await tx.membership.findUnique({
        where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
      });
      if (!fresh) return null;
      if (fresh.status === MembershipStatus.REVOKED && patch.status !== MembershipStatus.ACTIVE) {
        return null;
      }
      const losesOwner =
        fresh.role === WorkspaceRole.OWNER &&
        fresh.status === MembershipStatus.ACTIVE &&
        ((patch.role !== undefined && patch.role !== WorkspaceRole.OWNER) ||
          (patch.status !== undefined && patch.status !== MembershipStatus.ACTIVE));
      if (losesOwner && (await this.activeOwnerCount(workspaceId, tx)) <= 1) {
        throw new BadRequestException('An organization must keep at least one active owner.');
      }
      if (fresh.status === MembershipStatus.REVOKED && patch.status === MembershipStatus.ACTIVE) {
        // The explicit re-add. One UPDATE whose WHERE carries the check: the
        // row is still REVOKED, its moment is known, and that moment is before
        // this request (`decidedAt`). A removal stamped later, a control-plane
        // eventAt still ahead, or a row with no moment at all: 0 rows, 409.
        const revived = await reviveAt(tx, {
          workspaceId,
          userKey: targetUserKey,
          decidedAt: decidedAt!,
          keys: personKeys,
          role: patch.role,
          mailboxScope: patch.mailboxScope,
        });
        if (!revived) {
          throw conflict(
            'stale_membership_event',
            'This person was removed at or after this request (or at an unrecorded moment). ' +
              'Remove them again and re-add them, or send a new invitation.',
          );
        }
      } else {
        // Conditional on the status just read: a removal, pause or resume that
        // commits between that read and this write is never overwritten.
        const { count } = await tx.membership.updateMany({
          where: { userKey: targetUserKey, workspaceId, status: fresh.status },
          data,
        });
        if (count !== 1) {
          throw conflict(
            'membership_status_changed',
            'This member was changed by someone else just now. Reload and try again.',
          );
        }
      }
      return tx.membership.findUnique({
        where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
      });
    });
    if (!updated) return null;
    return this.toMemberView(updated, user);
  }

  private async toMemberView(m: Membership, caller: User): Promise<MemberView> {
    const u = (await this.usersByKey([m.userKey])).get(m.userKey);
    return {
      user_key: m.userKey,
      email: u?.email ?? null,
      display_name: u ? this.userDisplayName(u) : null,
      role: roleToWire(m.role),
      status: statusToWire(m.status),
      mailbox_scope: mailboxScopeToWire(m.mailboxScope),
      is_default: m.isDefault,
      is_self: this.callerKeys(caller).includes(m.userKey),
      created_at: m.createdAt.toISOString(),
    };
  }

  /** Remove a member. ADMIN+ to remove others; any member may remove THEMSELVES
   * (leave the org). Cannot remove the last active owner. False → 404: no such
   * row, or the person was already removed (the removal still runs and moves
   * their REVOKED moment forward: the latest decision is a removal). */
  async removeMember(workspaceId: string, user: User, targetUserKey: string): Promise<boolean> {
    const isSelf = this.callerKeys(user).includes(targetUserKey);
    const callerRole = isSelf
      ? await this.requireMember(workspaceId, user)
      : await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);

    const target = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
    });
    if (!target) return false;

    if (!isSelf && roleRank(target.role) > roleRank(callerRole)) {
      throw new ForbiddenException('Cannot remove a member with a higher role than yours.');
    }

    // The same removal the control plane calls: membership + the credentials
    // bound to this workspace, in one transaction, last-owner protected.
    const result = await this.removal.remove(workspaceId, targetUserKey, {
      protectLastOwner: true,
      actorUcUid: ucUidOf(user),
    });
    return result.removed;
  }

  /** What removing this member would revoke, shown before the removal is
   * confirmed. OWNER only. Null → 404 (no such member, as the DELETE answers). */
  async removalPlan(
    workspaceId: string,
    user: User,
    targetUserKey: string,
  ): Promise<(RevocationPlan & { member: boolean }) | null> {
    await this.requireRole(workspaceId, user, WorkspaceRole.OWNER);
    const target = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
    });
    if (!target || target.status === MembershipStatus.REVOKED) return null;
    return this.removal.plan(workspaceId, targetUserKey);
  }

  // ── invitations (admin surface) ──────────────────────────────────────────

  /** Invite an email into the org at a role. ADMIN+; cannot invite above the
   * caller's own rank. Re-inviting a still-pending email refreshes that invite.
   *
   * EOREM-3 (a): an invitation is one of the ways back for a removed person,
   * so it may be issued to someone whose membership is REVOKED. It counts only
   * when it is issued AFTER the removal, by someone who is still an admin when
   * it commits: `createdAt` is the database clock, and the inviter's own
   * membership is held FOR SHARE and re-read inside the transaction (an admin
   * being removed right now cannot leave an invitation behind for later). */
  async invite(workspaceId: string, user: User, input: InviteInput): Promise<InviteView> {
    const callerRole = await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);
    const role = input.role ?? WorkspaceRole.MEMBER;
    if (roleRank(role) > roleRank(callerRole)) {
      throw new ForbiddenException('Cannot invite at a role above your own.');
    }
    const email = input.email.trim().toLowerCase();
    if (!email || !email.includes('@')) {
      throw new BadRequestException('A valid email address is required.');
    }

    const invitedByKey = MembershipService.membershipKey(user);
    const token = randomBytes(24).toString('base64url');
    const tokenHash = sha256Hex(token);

    const invite = await this.prisma.withWorkspace(workspaceId, invitedByKey, async (tx) => {
      // Lock order: invitations, then memberships (as accept and removal do).
      await tx.$queryRaw`
        SELECT "id" FROM "invitations"
        WHERE "workspaceId" = ${workspaceId} AND "email" = ${email} AND "status"::text = 'PENDING'
        ORDER BY "id"
        FOR UPDATE`;
      await this.assertStillMayIssue(tx, workspaceId, user, role);

      // If that email already maps to a LIVE membership, there is nothing to
      // invite: an ACTIVE member is in, and re-inviting must not be a back door
      // that reactivates a deliberately SUSPENDED member. A REVOKED (removed)
      // person may be invited again: that is the way back.
      const existingUser = await tx.user.findUnique({ where: { email } });
      if (existingUser) {
        const keys = [
          MembershipService.membershipKey(existingUser),
          existingUser.id,
          existingUser.keycloakId ?? '',
        ].filter(Boolean);
        // Canonical (keycloakId) row first, so the answer never depends on row order.
        const member = await this.membershipByKeys(tx, workspaceId, keys);
        if (member && member.status !== MembershipStatus.REVOKED) {
          throw new BadRequestException(
            member.status === MembershipStatus.ACTIVE
              ? 'That person is already a member of this organization.'
              : 'That person has a suspended membership: resume them in the members list instead of re-inviting.',
          );
        }
      }

      const pending = await tx.invitation.findFirst({
        where: { workspaceId, email, status: InvitationStatus.PENDING },
      });
      const id = pending?.id ?? randomUUID();
      await issueInvitation(tx, {
        id,
        existing: pending !== null,
        workspaceId,
        email,
        role,
        tokenHash,
        invitedByKey,
        ttlDays: INVITE_TTL_DAYS,
      });
      return tx.invitation.findUniqueOrThrow({ where: { id, workspaceId } });
    });

    return this.toInviteView(invite, token);
  }

  /**
   * Inside an issuing transaction: lock the caller's own membership rows FOR
   * SHARE and re-read them. The caller must STILL be an ADMIN+ who outranks
   * (or equals) `role` when the invitation commits. A removal of the caller
   * takes the same rows FOR UPDATE before it stamps `revokedAt`, so either it
   * waits for this transaction (and its stamp is then later than this
   * invitation), or this read sees the caller REVOKED and refuses.
   */
  private async assertStillMayIssue(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    user: User,
    role: WorkspaceRole,
  ): Promise<void> {
    const keys = this.callerKeys(user);
    const rows = await lockMemberRows(tx, workspaceId, keys, 'SHARE');
    const mine = this.decidingRow(rows, keys);
    if (
      !mine ||
      mine.status !== MembershipStatus.ACTIVE ||
      !roleAtLeast(mine.role, WorkspaceRole.ADMIN)
    ) {
      throw new ForbiddenException('This action requires the admin role or higher.');
    }
    if (roleRank(role) > roleRank(mine.role)) {
      throw new ForbiddenException('Cannot invite at a role above your own.');
    }
  }

  /** The row that decides for a person: the first of `keys` (canonical first)
   * that has one. Same tiebreak as `membershipByKeys`, on rows already read. */
  private decidingRow(rows: LockedMemberRow[], keys: string[]): LockedMemberRow | null {
    for (const key of keys) {
      const row = rows.find((r) => r.userKey === key);
      if (row) return row;
    }
    return null;
  }

  /** Pending invitations for an org. ADMIN+. Raw tokens are never re-read. */
  async listInvites(workspaceId: string, user: User): Promise<InviteView[]> {
    await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);
    const invites = await this.prisma.withWorkspace(
      workspaceId,
      MembershipService.membershipKey(user),
      (tx) =>
        tx.invitation.findMany({
          where: { workspaceId, status: InvitationStatus.PENDING },
          orderBy: { createdAt: 'desc' },
        }),
    );
    return Promise.all(invites.map((i) => this.toInviteView(i)));
  }

  /** Rotate a pending invitation's capability. ADMIN+. False → 404.
   * A re-issue IS an issue (EOREM-3): it moves `createdAt` to the database
   * clock, so it is held to the same rule as `invite` (the caller is still an
   * admin when it commits, and may not issue above their own rank). */
  async reissueInvite(
    workspaceId: string,
    user: User,
    inviteId: string,
  ): Promise<InviteView | null> {
    await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);

    const rotated = await this.prisma.withWorkspace(
      workspaceId,
      MembershipService.membershipKey(user),
      async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM invitations
          WHERE id = ${inviteId} AND "workspaceId" = ${workspaceId}
          FOR UPDATE`;
        const invite = await tx.invitation.findFirst({
          where: { id: inviteId, workspaceId, status: InvitationStatus.PENDING },
        });
        if (!invite) return null;
        await this.assertStillMayIssue(tx, workspaceId, user, invite.role);

        const token = randomBytes(24).toString('base64url');
        await issueInvitation(tx, {
          id: invite.id,
          existing: true,
          workspaceId,
          email: invite.email,
          role: invite.role,
          tokenHash: sha256Hex(token),
          invitedByKey: MembershipService.membershipKey(user),
          ttlDays: INVITE_TTL_DAYS,
        });
        const updated = await tx.invitation.findUniqueOrThrow({
          where: { id: invite.id, workspaceId },
        });
        return { invite: updated, token };
      },
    );

    return rotated ? this.toInviteView(rotated.invite, rotated.token) : null;
  }

  /** Revoke a pending invitation. ADMIN+. False → 404. A revoke that lost the
   * race to a concurrent ACCEPT 409s (revocation is an access decision — the
   * caller reloads and removes the member). A revoke that lost the race to a
   * concurrent REVOCATION, or reads an already-REVOKED invite, reports success
   * (idempotent: the invite is in the requested terminal state). */
  async revokeInvite(workspaceId: string, user: User, inviteId: string): Promise<boolean> {
    await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);
    return this.prisma.withWorkspace(
      workspaceId,
      MembershipService.membershipKey(user),
      async (tx) => {
        const invite = await tx.invitation.findFirst({ where: { id: inviteId, workspaceId } });
        if (!invite) return false;
        if (invite.status !== InvitationStatus.PENDING) {
          if (invite.status === InvitationStatus.REVOKED) return true;
          throw conflict('invite_no_longer_pending', 'This invitation is no longer pending.');
        }
        // EO-STATUS-GUARD-1 (S7): revoke only an invite that is STILL PENDING.
        // A concurrent writer may have claimed it after our read; a bare update
        // would clobber its state. The claim matches 0 rows then and the row is
        // left intact.
        const { count } = await tx.invitation.updateMany({
          where: { id: invite.id, workspaceId, status: InvitationStatus.PENDING },
          data: { status: InvitationStatus.REVOKED },
        });
        if (count === 0) {
          // Lost the claim: a concurrent write changed the invite between our
          // PENDING read and this claim. Re-read and decide. A concurrent
          // REVOCATION (an admin revoke, or a member removal revoking its
          // invites) already put the invite in the state we wanted — idempotent
          // success. An ACCEPT (or anything else) conflicts with the revoke —
          // 409 so the admin can remove the member (P2-3).
          const current = await tx.invitation.findFirst({ where: { id: invite.id, workspaceId } });
          if (!current || current.status === InvitationStatus.REVOKED) return true;
          throw conflict('invite_no_longer_pending', 'This invitation is no longer pending.');
        }
        return true;
      },
    );
  }

  // ── invitations (invitee surface) ────────────────────────────────────────

  /** The caller's own pending invitations (matched by email, not expired). */
  async listMyInvites(user: User): Promise<MyInviteView[]> {
    const email = user.email.trim().toLowerCase();
    if (!email) return [];
    const invites = await this.prisma.systemClient.invitation.findMany({
      where: { email, status: InvitationStatus.PENDING },
      orderBy: { createdAt: 'desc' },
    });
    const now = Date.now();
    const unexpired = invites.filter((i) => !i.expiresAt || i.expiresAt.getTime() > now);
    if (unexpired.length === 0) return [];
    // EOREM-3: an invitation issued before the caller was removed from that
    // workspace is dead (the accept refuses and revokes it); do not list it.
    const keys = this.callerKeys(user);
    const mine = await this.prisma.membership.findMany({
      where: { userKey: { in: keys }, workspaceId: { in: unexpired.map((i) => i.workspaceId) } },
      select: { userKey: true, workspaceId: true, status: true, revokedAt: true },
    });
    const live = unexpired.filter((i) => {
      // A removal on record under ANY of the caller's keys decides, exactly as
      // the accept judges it.
      const rows = mine.filter((m) => m.workspaceId === i.workspaceId);
      return !rows.some((row) => invitationIsStale(row, i.createdAt));
    });
    if (live.length === 0) return [];

    const workspaces = await this.membership.findWorkspaces(live.map((i) => i.workspaceId));
    const byId = new Map(workspaces.map((w) => [w.id, w]));
    const inviters = await this.usersByKey(live.map((i) => i.invitedByKey));

    return live.map((i) => ({
      id: i.id,
      workspace_id: i.workspaceId,
      workspace_display_name: byId.get(i.workspaceId)?.displayName ?? i.workspaceId,
      role: roleToWire(i.role),
      invited_by_email: inviters.get(i.invitedByKey)?.email ?? null,
      created_at: i.createdAt.toISOString(),
      expires_at: i.expiresAt?.toISOString() ?? null,
    }));
  }

  /** Accept a live invitation exactly once, atomically with its membership.
   * Existing active membership keeps its role; suspended membership is refused.
   *
   * EOREM-3 (a): over a REVOKED membership the invitation is the way back only
   * when it was created AFTER the removal. That check lives in ONE conditional
   * UPDATE (`reviveByInvitation`), and the member takes the invitation's role.
   * An older invitation is marked REVOKED, the mark is COMMITTED, and only
   * then is the accept refused (a throw inside the transaction would undo the
   * mark and leave the dead invitation pending). */
  async acceptInvite(user: User, token: string): Promise<MyWorkspace> {
    const t = (token ?? '').trim();
    if (!t) throw new BadRequestException('An invitation token is required.');
    const tokenHash = sha256Hex(t);

    const outcome = await this.prisma.systemClient.$transaction(async (tx) => {
      // Serialize accept/revoke/reissue on the same invitation. Re-read after
      // the lock; a consumed/rotated capability must not authorize a retry.
      await tx.$queryRaw`SELECT id FROM invitations WHERE "tokenHash" = ${tokenHash} FOR UPDATE`;
      const invite = await tx.invitation.findUnique({ where: { tokenHash } });
      if (!invite) throw new NotFoundException('That invitation could not be found.');
      if (invite.status !== InvitationStatus.PENDING) {
        throw new BadRequestException('That invitation is no longer valid.');
      }
      if (invite.expiresAt && invite.expiresAt.getTime() <= Date.now()) {
        throw new BadRequestException('That invitation has expired.');
      }
      if (invite.email.trim().toLowerCase() !== (user.email ?? '').trim().toLowerCase()) {
        throw new ForbiddenException('This invitation was issued to a different email address.');
      }
      // The invitation establishes the workspace before touching RLS grant
      // tables: a successful revive clears grants retained by other removers.
      await tx.$executeRaw`SELECT set_config('app.current_workspace', ${invite.workspaceId}, true)`;
      // Serialize against workspace suspension/deletion before granting access.
      await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${invite.workspaceId} FOR SHARE`;
      const ws = await tx.workspace.findUniqueOrThrow({ where: { id: invite.workspaceId } });
      if (ws.status !== 'active') {
        throw new ForbiddenException('This organization is not active.');
      }
      const userKey = MembershipService.membershipKey(user);
      // The person's User row (shared; a removal holds it exclusively), then
      // their membership rows under EVERY key, both locked AFTER the
      // invitation: the removal takes the same locks in the same order, so
      // the two never deadlock, and a removal that got here first is
      // committed before this read.
      const keys = [
        ...new Set([...this.callerKeys(user), ...(await lockPersonKeys(tx, user.id, 'SHARE'))]),
      ];
      const rows = await lockMemberRows(tx, invite.workspaceId, keys);
      // Same tiebreak as callerMembership: the canonical row decides alone, so
      // a SUSPENDED keycloakId row refuses even beside a stale ACTIVE legacy row.
      const existing = this.decidingRow(rows, keys);
      // An outstanding invite is never a suspension override.
      if (existing?.status === MembershipStatus.SUSPENDED) {
        throw new ForbiddenException(
          'Membership is suspended or revoked; contact the organization owner.',
        );
      }
      const prior = await tx.membership.count({
        where: { userKey: { in: keys }, status: MembershipStatus.ACTIVE },
      });
      const own = rows.find((row) => row.userKey === userKey) ?? null;
      const removed = rows.some((row) => row.status === MembershipStatus.REVOKED);
      // The membership this accept leaves ACTIVE lives under the canonical key.
      let mineKey = existing?.userKey ?? userKey;
      let stale = false;
      if (own?.status === MembershipStatus.REVOKED) {
        // The way back: one conditional UPDATE. A removal under ANY key of the
        // person that is not older than the invitation refuses it.
        mineKey = userKey;
        stale = !(await reviveByInvitation(tx, {
          invitationId: invite.id,
          workspaceId: invite.workspaceId,
          userKey,
          keys,
          makeDefault: prior === 0,
        }));
      } else if (!own && (removed || !existing)) {
        // No row under the canonical key: create it, in one statement that
        // refuses when a removal under any key stands against the invitation.
        mineKey = userKey;
        const created = await insertActiveMembership(tx, {
          workspaceId: invite.workspaceId,
          userKey,
          role: invite.role,
          isDefault: prior === 0,
          keys,
          invitationId: invite.id,
        });
        if (!created) {
          // A removal stands against it, or someone wrote this person's row
          // while the insert waited. Read what is there and judge that.
          const now = await lockMemberRows(tx, invite.workspaceId, keys);
          const mineNow = now.find((row) => row.userKey === userKey);
          if (mineNow?.status === MembershipStatus.SUSPENDED) {
            throw new ForbiddenException(
              'Membership is suspended or revoked; contact the organization owner.',
            );
          }
          if (mineNow?.status === MembershipStatus.REVOKED) {
            stale = !(await reviveByInvitation(tx, {
              invitationId: invite.id,
              workspaceId: invite.workspaceId,
              userKey,
              keys,
              makeDefault: prior === 0,
            }));
          } else if (!mineNow) {
            if (!now.some((row) => row.status === MembershipStatus.REVOKED)) {
              throw conflict(
                'membership_status_changed',
                'Membership changed just now. Try again.',
              );
            }
            stale = true;
          }
        }
      }
      if (stale) {
        // Issued before the removal (or the removal's moment is unknown).
        await tx.invitation.update({
          where: { id: invite.id, workspaceId: invite.workspaceId },
          data: { status: InvitationStatus.REVOKED },
        });
        return { stale: true as const };
      }
      const mine = await tx.membership.findUniqueOrThrow({
        where: {
          userKey_workspaceId: { userKey: mineKey, workspaceId: invite.workspaceId },
        },
      });
      await tx.invitation.update({
        where: { id: invite.id, workspaceId: invite.workspaceId },
        data: { status: InvitationStatus.ACCEPTED, acceptedByKey: userKey, acceptedAt: new Date() },
      });
      return {
        stale: false as const,
        workspace: {
          workspace_id: invite.workspaceId,
          slug: ws.slug,
          display_name: ws.displayName,
          role: roleToWire(mine.role),
          is_default: mine.isDefault,
        },
      };
    });
    if (outcome.stale) {
      throw new ForbiddenException(
        'This invitation was issued before you were removed from the organization. ' +
          'Ask an owner for a new one.',
      );
    }
    return outcome.workspace;
  }

  // ── RBAC + identity helpers ──────────────────────────────────────────────

  /** Every id this caller may be keyed by (keycloakId ?? id, plus both raw). */
  private callerKeys(user: User): string[] {
    return [
      ...new Set(
        [MembershipService.membershipKey(user), user.id, user.keycloakId ?? ''].filter(Boolean),
      ),
    ];
  }

  /**
   * The caller's ACTIVE membership in the org (resolved across the id ambiguity).
   *
   * A user can hold a row under BOTH keys (legacy User.id and keycloakId). The
   * tiebreak is fixed: the keycloakId row is canonical and is tried first, the
   * legacy id row only when no canonical row exists. The chosen row decides
   * alone: a SUSPENDED/REVOKED canonical row denies even when a stale legacy
   * row is still ACTIVE (fail closed), so the RBAC fence never depends on the
   * order the database happens to return rows in.
   */
  private async callerMembership(workspaceId: string, user: User) {
    const row = await this.membershipByKeys(this.prisma, workspaceId, this.callerKeys(user));
    return row && row.status === MembershipStatus.ACTIVE ? row : null;
  }

  /**
   * The ONE membership row for a person in an org, any status: the first key
   * in `keys` that has a row wins (callers pass the canonical keycloakId key
   * first). Never a single unordered lookup across both keys.
   */
  private async membershipByKeys(
    client: Pick<Prisma.TransactionClient, 'membership'>,
    workspaceId: string,
    keys: string[],
  ) {
    for (const userKey of [...new Set(keys)]) {
      const row = await client.membership.findFirst({ where: { workspaceId, userKey } });
      if (row) return row;
    }
    return null;
  }

  /** The caller's real role, or null if they have no active membership. This is
   * the actual fence (independent of the permissive guard role pre-flag-flip). */
  private async resolveCallerRole(workspaceId: string, user: User): Promise<WorkspaceRole | null> {
    const m = await this.callerMembership(workspaceId, user);
    return m?.role ?? null;
  }

  private parseCalendarBackend(value: string): CalendarBackend {
    if ((CALENDAR_BACKEND_VALUES as readonly string[]).includes(value)) {
      return value as CalendarBackend;
    }
    throw new BadRequestException('calendar_backend must be legacy or core.');
  }

  private operatorSwitchEnabled(): boolean {
    return this.config.get<string>('CALENDAR_BACKEND_OPERATOR_SWITCH') === 'enabled';
  }

  private assertCalendarBackend(value: unknown): CalendarBackend {
    if (
      typeof value === 'string' &&
      (CALENDAR_BACKEND_VALUES as readonly string[]).includes(value)
    ) {
      return value as CalendarBackend;
    }
    throw new InternalServerErrorException('Workspace calendar backend setting is invalid.');
  }

  /** Assert the caller is an active member; returns their role. 403 otherwise. */
  private async requireMember(workspaceId: string, user: User): Promise<WorkspaceRole> {
    const role = await this.resolveCallerRole(workspaceId, user);
    if (!role) throw new ForbiddenException('You are not a member of this organization.');
    return role;
  }

  /** Assert the caller is at least `min`; returns their role. 403 otherwise. */
  private async requireRole(
    workspaceId: string,
    user: User,
    min: WorkspaceRole,
  ): Promise<WorkspaceRole> {
    const role = await this.requireMember(workspaceId, user);
    if (!roleAtLeast(role, min)) {
      throw new ForbiddenException(
        `This action requires the ${String(min).toLowerCase()} role or higher.`,
      );
    }
    return role;
  }

  /** Count of ACTIVE OWNER memberships (the last-owner guard). Pass the tx client
   * to count under the same transaction as the owner-row lock. */
  private async activeOwnerCount(
    workspaceId: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<number> {
    return client.membership.count({
      where: { workspaceId, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
    });
  }

  /** Lock the workspace's ACTIVE OWNER rows for the current transaction so a
   * concurrent owner-affecting write serializes behind it (closes the last-owner
   * TOCTOU race). A no-op when the org has no active owners. */
  private async lockActiveOwners(tx: Prisma.TransactionClient, workspaceId: string): Promise<void> {
    await tx.$executeRaw`
      SELECT 1 FROM "memberships"
      WHERE "workspaceId" = ${workspaceId} AND "role"::text = 'OWNER' AND "status"::text = 'ACTIVE'
      FOR UPDATE`;
  }

  /** Load Users for a set of membership keys, indexed by the key that matched
   * (a key is either a keycloakId or a local User.id). */
  private async usersByKey(keys: string[]): Promise<Map<string, User>> {
    const unique = [...new Set(keys.filter(Boolean))];
    if (unique.length === 0) return new Map();
    const users = await this.prisma.user.findMany({
      where: { OR: [{ keycloakId: { in: unique } }, { id: { in: unique } }] },
    });
    const byKey = new Map<string, User>();
    for (const k of unique) {
      const u = users.find((x) => x.keycloakId === k || x.id === k);
      if (u) byKey.set(k, u);
    }
    return byKey;
  }

  private userDisplayName(u: User): string {
    const full = `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim();
    return full || u.username || u.email;
  }

  private async toInviteView(invite: Invitation, token: string | null = null): Promise<InviteView> {
    const inviter = (await this.usersByKey([invite.invitedByKey])).get(invite.invitedByKey);
    return {
      id: invite.id,
      email: invite.email,
      role: roleToWire(invite.role),
      status: inviteStatusToWire(invite.status),
      invited_by_email: inviter?.email ?? null,
      token,
      can_reissue: invite.status === InvitationStatus.PENDING,
      created_at: invite.createdAt.toISOString(),
      expires_at: invite.expiresAt?.toISOString() ?? null,
      accepted_at: invite.acceptedAt?.toISOString() ?? null,
    };
  }

  // ── slug minting ─────────────────────────────────────────────────────────

  /** A URL-safe, unique slug derived from a seed (display name or explicit slug). */
  private async uniqueSlug(seed: string): Promise<string> {
    const base =
      seed
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'org';
    for (let attempt = 0; attempt < 50; attempt++) {
      const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
      const taken = await this.prisma.workspace.findUnique({ where: { slug: candidate } });
      if (!taken) return candidate;
    }
    return `${base}-${randomBytes(3).toString('hex')}`;
  }
}
