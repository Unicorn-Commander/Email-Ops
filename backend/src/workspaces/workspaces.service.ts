/**
 * WorkspacesService — the multi-org tenancy layer (create-org, members + RBAC,
 * invitations) on top of the existing Workspace + Membership foundation.
 *
 * An org == a Workspace == a hard tenant. This service owns the surface that was
 * missing: minting a new org (the caller becomes its OWNER), listing + managing
 * its members, and the invite → accept flow.
 *
 * Why NOT `withWorkspace` here: `workspaces`, `memberships`, and `invitations`
 * are CONTROL/IDENTITY tables, deliberately NOT RLS-fenced (create-org has no
 * prior workspace context; accept-by-token + list-mine span workspaces). So
 * these are plain Prisma writes, exactly as AuthService/MembershipService write
 * the global tables.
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
import { MemberRemovalService, RevocationPlan } from '../provisioning/member-removal.service';
import { MyWorkspace } from '../common/workspace/list-my-workspaces';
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
const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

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
    if (!target) return null;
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
    if (!target) return null;
    const callerKey = MembershipService.membershipKey(user);
    // EO171-R2-3 (decision): an ADMIN/OWNER may grant themselves a SHARED or
    // AGENT mailbox or an agent; a lower role never can (requireRole above).
    // A self-grant is audited: each grant row records grantedByKey (here the
    // member themselves) and the service logs a distinct self-grant line.
    const selfGrant = targetUserKey === callerKey || targetUserKey === user.id;
    return this.prisma.withWorkspace(workspaceId, callerKey, async (tx) => {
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
   *  - `revoked`: the removal itself (the one function that writes REVOKED). */
  async updateMember(
    workspaceId: string,
    user: User,
    targetUserKey: string,
    patch: UpdateMemberInput,
  ): Promise<MemberView | null> {
    const callerRole = await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);

    const target = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
    });
    if (!target) return null;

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
      await this.removal.remove(workspaceId, targetUserKey, { protectLastOwner: true });
      const removed = await this.prisma.membership.findUnique({
        where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
      });
      return removed ? this.toMemberView(removed, user) : null;
    }

    const data: Prisma.MembershipUpdateManyMutationInput = {
      ...(patch.role !== undefined ? { role: patch.role } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.mailboxScope !== undefined ? { mailboxScope: patch.mailboxScope } : {}),
    };
    // Last-owner protection — the count check + the write run in ONE transaction
    // that LOCKS the active-owner rows (FOR UPDATE), so two concurrent owner-
    // affecting changes serialize and can't both pass the check (the TOCTOU race).
    // The target is re-read under the lock (its role/status may have moved).
    const updated = await this.prisma.$transaction(async (tx) => {
      await this.lockActiveOwners(tx, workspaceId);
      const fresh = await tx.membership.findUnique({
        where: { userKey_workspaceId: { userKey: targetUserKey, workspaceId } },
      });
      if (!fresh) return null;
      const losesOwner =
        fresh.role === WorkspaceRole.OWNER &&
        fresh.status === MembershipStatus.ACTIVE &&
        ((patch.role !== undefined && patch.role !== WorkspaceRole.OWNER) ||
          (patch.status !== undefined && patch.status !== MembershipStatus.ACTIVE));
      if (losesOwner && (await this.activeOwnerCount(workspaceId, tx)) <= 1) {
        throw new BadRequestException('An organization must keep at least one active owner.');
      }
      // Conditional on the status just read: a removal, pause or resume that
      // commits between that read and this write is never overwritten. A row
      // that leaves REVOKED here no longer carries its moment (EOREM-1).
      const { count } = await tx.membership.updateMany({
        where: { userKey: targetUserKey, workspaceId, status: fresh.status },
        data:
          fresh.status === MembershipStatus.REVOKED && patch.status !== undefined
            ? { ...data, revokedAt: null }
            : data,
      });
      if (count !== 1) {
        throw conflict(
          'membership_status_changed',
          'This member was changed by someone else just now. Reload and try again.',
        );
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
   * (leave the org). Cannot remove the last active owner. False → 404. */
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
    if (!target) return null;
    return this.removal.plan(workspaceId, targetUserKey);
  }

  // ── invitations (admin surface) ──────────────────────────────────────────

  /** Invite an email into the org at a role. ADMIN+; cannot invite above the
   * caller's own rank. Re-inviting a still-pending email refreshes that invite. */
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

    // If that email already maps to ANY membership, there is nothing to invite —
    // including a SUSPENDED/REVOKED one: re-inviting must not be a back door that
    // silently reactivates a deliberately-suspended member at their old role.
    const existingUser = await this.prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      const keys = [
        MembershipService.membershipKey(existingUser),
        existingUser.id,
        existingUser.keycloakId ?? '',
      ].filter(Boolean);
      // Canonical (keycloakId) row first, so the answer never depends on row order.
      const member = await this.membershipByKeys(this.prisma, workspaceId, keys);
      if (member) {
        throw new BadRequestException(
          member.status === MembershipStatus.ACTIVE
            ? 'That person is already a member of this organization.'
            : 'That person already has a suspended/revoked membership: reactivate them in the members list instead of re-inviting.',
        );
      }
    }

    const invitedByKey = MembershipService.membershipKey(user);
    const token = randomBytes(24).toString('base64url');
    const tokenHash = sha256Hex(token);
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);

    const pending = await this.prisma.invitation.findFirst({
      where: { workspaceId, email, status: InvitationStatus.PENDING },
    });
    const invite = pending
      ? await this.prisma.invitation.update({
          where: { id: pending.id },
          data: { role, tokenHash, invitedByKey, createdAt: new Date(), expiresAt },
        })
      : await this.prisma.invitation.create({
          data: { workspaceId, email, role, tokenHash, invitedByKey, expiresAt },
        });

    return this.toInviteView(invite, token);
  }

  /** Pending invitations for an org. ADMIN+. Raw tokens are never re-read. */
  async listInvites(workspaceId: string, user: User): Promise<InviteView[]> {
    await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);
    const invites = await this.prisma.invitation.findMany({
      where: { workspaceId, status: InvitationStatus.PENDING },
      orderBy: { createdAt: 'desc' },
    });
    return Promise.all(invites.map((i) => this.toInviteView(i)));
  }

  /** Rotate a pending invitation's capability. ADMIN+. False → 404. */
  async reissueInvite(
    workspaceId: string,
    user: User,
    inviteId: string,
  ): Promise<InviteView | null> {
    await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);

    const rotated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM invitations
        WHERE id = ${inviteId} AND "workspaceId" = ${workspaceId}
        FOR UPDATE`;
      const invite = await tx.invitation.findFirst({
        where: { id: inviteId, workspaceId, status: InvitationStatus.PENDING },
      });
      if (!invite) return null;

      const token = randomBytes(24).toString('base64url');
      const now = new Date();
      const updated = await tx.invitation.update({
        where: { id: invite.id },
        data: {
          tokenHash: sha256Hex(token),
          invitedByKey: MembershipService.membershipKey(user),
          createdAt: now,
          expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
        },
      });
      return { invite: updated, token };
    });

    return rotated ? this.toInviteView(rotated.invite, rotated.token) : null;
  }

  /** Revoke a pending invitation. ADMIN+. False → 404. */
  async revokeInvite(workspaceId: string, user: User, inviteId: string): Promise<boolean> {
    await this.requireRole(workspaceId, user, WorkspaceRole.ADMIN);
    const invite = await this.prisma.invitation.findFirst({
      where: { id: inviteId, workspaceId },
    });
    if (!invite) return false;
    if (invite.status === InvitationStatus.PENDING) {
      await this.prisma.invitation.update({
        where: { id: invite.id },
        data: { status: InvitationStatus.REVOKED },
      });
    }
    return true;
  }

  // ── invitations (invitee surface) ────────────────────────────────────────

  /** The caller's own pending invitations (matched by email, not expired). */
  async listMyInvites(user: User): Promise<MyInviteView[]> {
    const email = user.email.trim().toLowerCase();
    if (!email) return [];
    const invites = await this.prisma.invitation.findMany({
      where: { email, status: InvitationStatus.PENDING },
      orderBy: { createdAt: 'desc' },
    });
    const now = Date.now();
    const live = invites.filter((i) => !i.expiresAt || i.expiresAt.getTime() > now);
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
   * Existing active membership keeps its role; suspended membership is refused. */
  async acceptInvite(user: User, token: string): Promise<MyWorkspace> {
    const t = (token ?? '').trim();
    if (!t) throw new BadRequestException('An invitation token is required.');
    const tokenHash = sha256Hex(t);

    return this.prisma.$transaction(async (tx) => {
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
      // Serialize against workspace suspension/deletion before granting access.
      await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${invite.workspaceId} FOR SHARE`;
      const ws = await tx.workspace.findUniqueOrThrow({ where: { id: invite.workspaceId } });
      if (ws.status !== 'active') {
        throw new ForbiddenException('This organization is not active.');
      }
      const userKey = MembershipService.membershipKey(user);
      // Same tiebreak as callerMembership: the canonical row decides alone, so
      // a SUSPENDED keycloakId row refuses even beside a stale ACTIVE legacy row.
      const existing = await this.membershipByKeys(tx, invite.workspaceId, this.callerKeys(user));
      // An outstanding invite is never a suspension/revocation override.
      if (existing && existing.status !== MembershipStatus.ACTIVE) {
        throw new ForbiddenException(
          'Membership is suspended or revoked; contact the organization owner.',
        );
      }
      const prior = await tx.membership.count({
        where: { userKey: { in: this.callerKeys(user) }, status: MembershipStatus.ACTIVE },
      });
      const mine =
        existing ??
        (await tx.membership.create({
          data: {
            userKey,
            workspaceId: invite.workspaceId,
            role: invite.role,
            status: MembershipStatus.ACTIVE,
            isDefault: prior === 0,
          },
        }));
      await tx.invitation.update({
        where: { id: invite.id },
        data: { status: InvitationStatus.ACCEPTED, acceptedByKey: userKey, acceptedAt: new Date() },
      });
      return {
        workspace_id: invite.workspaceId,
        slug: ws.slug,
        display_name: ws.displayName,
        role: roleToWire(mine.role),
        is_default: mine.isDefault,
      };
    });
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
