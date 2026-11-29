import { Injectable, Logger } from '@nestjs/common';
import {
  Membership,
  MembershipStatus,
  Prisma,
  User,
  Workspace,
  WorkspaceRole,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MembershipService } from '../common/workspace/membership.service';
import { roleRank } from '../common/workspace/role-rank';
import {
  insertActiveMembership,
  lockMemberRows,
  lockPersonKeys,
} from '../common/workspace/membership-revocation';
import { storedSnapshotOf } from '../connected-accounts/entitlement-resolver';

export interface EntitledWorkspaceEntitlement {
  orgId: string;
  orgName?: string | null;
  tier?: string | null;
  role?: string | null;
  entitlements?: string[];
}

export interface EnsureEntitledWorkspaceRequest {
  user: User;
  entitlement: EntitledWorkspaceEntitlement;
}

export interface EnsureEntitledWorkspaceResult {
  workspaceId: string;
  workspace: Workspace;
  membership: Membership;
}

/**
 * Materializes the Ops-Center organization mirror in Email-Ops.
 *
 * The Ops-Center org id is the idempotency key. A mapped workspace is the
 * canonical target; when no mapping exists, the historical org-id workspace is
 * created and stamped so subsequent logins resolve to it. This service only
 * writes that workspace and the caller's membership; it never renames an
 * existing mirror or changes memberships in another workspace. It creates the
 * caller's membership only when NO row exists for them in that workspace, and
 * never changes the status of one that does (EOREM-2).
 */
@Injectable()
export class WorkspaceProvisioningService {
  private readonly logger = new Logger(WorkspaceProvisioningService.name);

  constructor(private readonly prisma: PrismaService) {}

  async ensureEntitledWorkspace(
    request: EnsureEntitledWorkspaceRequest,
  ): Promise<EnsureEntitledWorkspaceResult> {
    const orgId = request.entitlement.orgId?.trim();
    if (!orgId) throw new Error('Entitled organization id is required');

    const userKey = MembershipService.membershipKey(request.user);
    if (!userKey) throw new Error('Entitled workspace membership key is required');

    const id8 = orgId.slice(0, 8);
    const baseSlug = `org-${id8.toLowerCase()}`;
    const displayName = request.entitlement.orgName?.trim() || `Organization ${id8}`;
    const desiredRole =
      request.entitlement.role?.trim().toLowerCase() === 'owner'
        ? WorkspaceRole.OWNER
        : WorkspaceRole.MEMBER;

    // A concurrent first login can race on either the org primary key, the
    // global slug, or the composite membership key. Replaying the idempotent
    // transaction lets the winner's rows become the inputs for this request.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.prisma.$transaction((tx) =>
          this.materialize(tx, {
            orgId,
            baseSlug,
            displayName,
            userKey,
            userId: request.user.id,
            desiredRole,
            entitlements: request.entitlement.entitlements,
          }),
        );
      } catch (error) {
        if (!this.isUniqueViolation(error) || attempt === 2) throw error;
      }
    }

    throw new Error('Entitled workspace provisioning did not complete');
  }

  private async materialize(
    tx: Prisma.TransactionClient,
    fields: {
      orgId: string;
      baseSlug: string;
      displayName: string;
      userKey: string;
      desiredRole: WorkspaceRole;
      entitlements?: string[];
      userId: string;
    },
  ): Promise<EnsureEntitledWorkspaceResult> {
    const mapped = await tx.workspace.findUnique({
      where: { opsCenterOrgId: fields.orgId },
    });
    const existing = mapped ?? (await tx.workspace.findUnique({ where: { id: fields.orgId } }));
    if (existing?.opsCenterOrgId && existing.opsCenterOrgId !== fields.orgId) {
      throw new Error(
        `Workspace ${existing.id} is already mapped to Ops-Center org ${existing.opsCenterOrgId}`,
      );
    }

    const slug = existing?.slug ?? (await this.uniqueSlug(tx, fields.baseSlug));
    // AUD-EO-4: persist the verified org snapshot as the workspace's stored
    // entitlement row; the compose / approve-send gates read only this row.
    const stored = Array.isArray(fields.entitlements)
      ? (storedSnapshotOf({
          orgId: fields.orgId,
          entitlements: fields.entitlements,
        }) as unknown as Prisma.InputJsonValue)
      : undefined;
    const workspace = await tx.workspace.upsert({
      where: { id: existing?.id ?? fields.orgId },
      update: { opsCenterOrgId: fields.orgId, ...(stored ? { entitlementCache: stored } : {}) },
      create: {
        id: fields.orgId,
        slug,
        displayName: fields.displayName,
        opsCenterOrgId: fields.orgId,
        ...(stored ? { entitlementCache: stored } : {}),
      },
    });
    const workspaceId = workspace.id;

    // EOREM-2: the person's User row (shared; a removal holds it exclusively)
    // and then their rows under EVERY key they are known by. A local account
    // that was removed under its User.id and linked to Keycloak afterwards
    // signs in under a NEW key: the REVOKED row under the old one still wins.
    const keys = [
      ...new Set([fields.userKey, ...(await lockPersonKeys(tx, fields.userId, 'SHARE'))]),
    ];
    const locked = await lockMemberRows(tx, workspaceId, keys);
    const existingMembership = await tx.membership.findUnique({
      where: {
        userKey_workspaceId: {
          userKey: fields.userKey,
          workspaceId,
        },
      },
    });
    const removedUnder = locked.find(
      (row) => row.userKey !== fields.userKey && row.status === MembershipStatus.REVOKED,
    );

    let membership: Membership;
    if (existingMembership) {
      // EOREM-2: sign-in never brings a membership back. A REVOKED row is a
      // removal on record and a SUSPENDED one an owner's pause; neither status
      // is written here, however fresh the entitlement answer is. The ways
      // back are deliberate acts (an invitation issued after the removal, or
      // an admin re-add), and the request-time check answers this person 403
      // for this workspace until one of them happens.
      //
      // The role still follows the entitlement upward for a member who is
      // ACTIVE or paused (never downward). A REVOKED row is left exactly as
      // the removal wrote it: the WHERE below excludes it, so a removal that
      // commits between the read above and this write also wins.
      const role =
        roleRank(existingMembership.role) >= roleRank(fields.desiredRole)
          ? existingMembership.role
          : fields.desiredRole;
      membership = existingMembership;
      if (
        role !== existingMembership.role &&
        existingMembership.status !== MembershipStatus.REVOKED
      ) {
        const raised = await tx.membership.updateMany({
          where: {
            userKey: fields.userKey,
            workspaceId,
            status: { not: MembershipStatus.REVOKED },
          },
          data: { role },
        });
        if (raised.count === 1) membership = { ...existingMembership, role };
      }
    } else {
      // A REVOKED row elsewhere is not a membership: it must not cost the
      // person the default flag on their first real workspace.
      const hasAnyMembership = await tx.membership.findFirst({
        where: { userKey: fields.userKey, status: MembershipStatus.ACTIVE },
        select: { workspaceId: true },
      });
      // One statement: it creates the row unless a REVOKED row stands under
      // any of the person's keys, or a row appeared under this key meanwhile.
      const created = await insertActiveMembership(tx, {
        workspaceId,
        userKey: fields.userKey,
        role: fields.desiredRole,
        isDefault: !hasAnyMembership,
        keys,
      });
      const after = await tx.membership.findUnique({
        where: {
          userKey_workspaceId: {
            userKey: created ? fields.userKey : (removedUnder?.userKey ?? fields.userKey),
            workspaceId,
          },
        },
      });
      if (!after) throw new Error('Entitled workspace membership could not be read back');
      membership = after;
    }

    this.logger.log(
      `Ensured entitled workspace ${workspaceId} for Ops-Center org ${fields.orgId} ` +
        `and membership ${fields.userKey} (${membership.role})`,
    );
    return { workspaceId, workspace, membership };
  }

  /**
   * AUD-EO-4: refresh the stored entitlement row of the workspace already
   * mapped to this org (never creates one, never touches another org's row).
   * Called on every verified sign-in snapshot, entitled or not, so a revoked
   * feature stops granting compose at the next sign-in.
   */
  async recordOrgEntitlements(entitlement: {
    orgId: string;
    entitlements: string[];
  }): Promise<void> {
    const orgId = entitlement.orgId?.trim();
    if (!orgId || !Array.isArray(entitlement.entitlements)) return;
    await this.prisma.workspace.updateMany({
      where: { opsCenterOrgId: orgId },
      data: {
        entitlementCache: storedSnapshotOf({
          orgId,
          entitlements: entitlement.entitlements,
        }) as unknown as Prisma.InputJsonValue,
      },
    });
  }

  private async uniqueSlug(tx: Prisma.TransactionClient, base: string): Promise<string> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
      const taken = await tx.workspace.findUnique({ where: { slug: candidate } });
      if (!taken) return candidate;
    }
    throw new Error(`Unable to allocate a unique workspace slug for ${base}`);
  }

  private isUniqueViolation(error: unknown): boolean {
    return Boolean(
      error && typeof error === 'object' && (error as { code?: unknown }).code === 'P2002',
    );
  }
}
