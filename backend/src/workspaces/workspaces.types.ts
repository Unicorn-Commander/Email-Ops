/**
 * Wire + service types for the multi-org tenancy surface (create-org / switch /
 * invite / members). Wire JSON is snake_case (the suite interchange vocabulary);
 * service inputs are camelCase. The org list shape itself (`MyWorkspace`) is the
 * existing `list_my_workspaces` projection — reused verbatim so create-org and
 * `GET /auth/me/workspaces` return the identical shape.
 */

import { InvitationStatus, MailboxScope, MembershipStatus, WorkspaceRole } from '@prisma/client';

export type WorkspaceRoleWire = 'viewer' | 'member' | 'manager' | 'admin' | 'owner';
export type MembershipStatusWire = 'active' | 'suspended' | 'revoked';
export type MailboxScopeWire = 'all' | 'owned';
export type InvitationStatusWire = 'pending' | 'accepted' | 'revoked' | 'expired';

/** A member of a workspace (the per-org RBAC roster). */
/** EO-VIS-1: one member's grants + what an ADMIN may grant (never a HUMAN mailbox). */
export interface MemberGrantsView {
  user_key: string;
  mailbox_ids: string[];
  agent_ids: string[];
  grantable_mailboxes: { id: string; email_address: string; owner_kind: string }[];
  grantable_agents: { id: string; key: string; display_name: string }[];
}

export interface MemberView {
  /** == keycloakId ?? User.id (the Membership key). */
  user_key: string;
  /** Resolved from the User row when present (a seeded key may have no User yet). */
  email: string | null;
  display_name: string | null;
  role: WorkspaceRoleWire;
  status: MembershipStatusWire;
  mailbox_scope: MailboxScopeWire;
  is_default: boolean;
  /** True when this row is the caller. */
  is_self: boolean;
  created_at: string;
}

/** An invitation, admin-facing (within an org). `token` is only present on the
 * create/reissue response; list responses never disclose the raw capability. */
export interface InviteView {
  id: string;
  email: string;
  role: WorkspaceRoleWire;
  status: InvitationStatusWire;
  invited_by_email: string | null;
  token: string | null;
  can_reissue: boolean;
  created_at: string;
  expires_at: string | null;
  accepted_at: string | null;
}

/** An invitation as seen by the INVITEE (resolves the org name to accept into). */
export interface MyInviteView {
  id: string;
  workspace_id: string;
  workspace_display_name: string;
  role: WorkspaceRoleWire;
  invited_by_email: string | null;
  created_at: string;
  expires_at: string | null;
}

export interface CreateOrgInput {
  displayName: string;
  slug?: string;
}

export interface InviteInput {
  email: string;
  role?: WorkspaceRole;
}

export interface UpdateMemberInput {
  role?: WorkspaceRole;
  status?: MembershipStatus;
  mailboxScope?: MailboxScope;
}

// ── wire ⇄ enum mappers (the one place the casing crosses the boundary) ──────

export function roleToWire(role: WorkspaceRole): WorkspaceRoleWire {
  return String(role).toLowerCase() as WorkspaceRoleWire;
}

export function roleFromWire(wire: WorkspaceRoleWire): WorkspaceRole {
  switch (wire) {
    case 'viewer':
      return WorkspaceRole.VIEWER;
    case 'member':
      return WorkspaceRole.MEMBER;
    case 'manager':
      return WorkspaceRole.MANAGER;
    case 'admin':
      return WorkspaceRole.ADMIN;
    case 'owner':
      return WorkspaceRole.OWNER;
  }
}

export function statusToWire(status: MembershipStatus): MembershipStatusWire {
  return String(status).toLowerCase() as MembershipStatusWire;
}

export function statusFromWire(wire: MembershipStatusWire): MembershipStatus {
  switch (wire) {
    case 'active':
      return MembershipStatus.ACTIVE;
    case 'suspended':
      return MembershipStatus.SUSPENDED;
    case 'revoked':
      return MembershipStatus.REVOKED;
  }
}

export function mailboxScopeToWire(scope: MailboxScope): MailboxScopeWire {
  return String(scope).toLowerCase() as MailboxScopeWire;
}

export function mailboxScopeFromWire(wire: MailboxScopeWire): MailboxScope {
  switch (wire) {
    case 'owned':
      return MailboxScope.OWNED;
    case 'all':
      return MailboxScope.ALL;
  }
}

export function inviteStatusToWire(status: InvitationStatus): InvitationStatusWire {
  return String(status).toLowerCase() as InvitationStatusWire;
}
