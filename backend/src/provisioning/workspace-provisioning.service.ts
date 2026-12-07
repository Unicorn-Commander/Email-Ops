import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Workspace } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export type WorkspaceStatus = 'active' | 'suspended' | 'archived' | 'deleting';
/** The lifecycle states the control plane sends as `state`. */
export type WorkspaceState = 'active' | 'suspended' | 'archived';
export const WORKSPACE_STATES: WorkspaceState[] = ['active', 'suspended', 'archived'];
/** The contract's workspace_id shape. */
export const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/;

export interface ProvisionWorkspaceInput {
  orgId: string;
  workspaceId?: string;
  slug?: string;
  displayName?: string;
  status?: WorkspaceStatus;
}

export interface PatchProvisionedWorkspaceInput {
  orgId: string;
  slug?: string;
  displayName?: string;
  status?: WorkspaceStatus;
}

export interface ProvisionedWorkspaceView {
  workspace_id: string;
  org_id: string;
  slug: string;
  display_name: string;
  status: string;
}

/** The Email-Ops side of the Ops-Center workspace mirror contract. */
@Injectable()
export class WorkspaceProvisioningService {
  constructor(private readonly prisma: PrismaService) {}

  async createOrGet(input: ProvisionWorkspaceInput): Promise<ProvisionedWorkspaceView> {
    const orgId = this.required(input.orgId, 'org_id');
    const existing = await this.findByOrgId(orgId);
    // The same org_id again returns the same workspace, whatever its state and
    // whatever changed in the body: a replay writes nothing and is never an error.
    if (existing) return this.view(existing, orgId);

    const displayName =
      this.cleanDisplayName(input.displayName)?.slice(0, 120) ||
      `Organization ${orgId.slice(0, 8)}`;
    const status = input.status ?? 'active';
    const workspaceId = this.required(input.workspaceId || orgId, 'workspace_id');
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
      throw new ConflictException('workspace_id has an unsupported shape.');
    }
    // A slug that does not fit this app's shape is cosmetic: fall back to the
    // derived one rather than fail the control plane's provisioning call.
    const slug = await this.uniqueSlug(
      this.safeSlug(input.slug) || `org-${orgId.slice(0, 8).toLowerCase()}`,
    );
    try {
      const workspace = await this.prisma.workspace.create({
        data: {
          id: workspaceId,
          slug,
          displayName,
          opsCenterOrgId: orgId,
          status,
        },
      });
      return this.view(workspace, orgId);
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        const winner = await this.findByOrgId(orgId);
        if (winner) return this.view(winner, orgId);
      }
      throw error;
    }
  }

  async get(orgId: string): Promise<ProvisionedWorkspaceView> {
    const normalized = this.required(orgId, 'org_id');
    const workspace = await this.findByOrgId(normalized);
    if (!workspace)
      throw new NotFoundException('No provisioned workspace exists for this organization.');
    return this.view(workspace, normalized);
  }

  /** GET by the workspace id in the path. Only control-plane mapped workspaces. */
  async getById(workspaceId: string): Promise<ProvisionedWorkspaceView> {
    const workspace = await this.findMappedById(workspaceId);
    return this.view(workspace, workspace.opsCenterOrgId!);
  }

  /** PATCH by the workspace id in the path with the contract's `state`. */
  async setStateById(
    workspaceId: string,
    state: WorkspaceState,
  ): Promise<ProvisionedWorkspaceView> {
    const workspace = await this.findMappedById(workspaceId);
    return this.patch({ orgId: workspace.opsCenterOrgId!, status: state });
  }

  /** 404 unless the id names a workspace the control plane provisioned. */
  async findMappedById(workspaceId: string): Promise<Workspace> {
    const id = workspaceId?.trim();
    const workspace =
      id && WORKSPACE_ID_PATTERN.test(id)
        ? await this.prisma.workspace.findUnique({ where: { id } })
        : null;
    if (!workspace?.opsCenterOrgId) {
      throw new NotFoundException('No provisioned workspace exists with this id.');
    }
    return workspace;
  }

  async patch(input: PatchProvisionedWorkspaceInput): Promise<ProvisionedWorkspaceView> {
    const orgId = this.required(input.orgId, 'org_id');
    const existing = await this.findByOrgId(orgId);
    if (!existing)
      throw new NotFoundException('No provisioned workspace exists for this organization.');

    // Ops-Center must be able to reactivate a suspended mirror, but an ordinary
    // metadata write must not use PATCH as a back door around app authorization.
    const changingMetadata = input.slug !== undefined || input.displayName !== undefined;
    if (existing.status !== 'active' && changingMetadata) {
      throw this.lifecycleProblem(existing, 'Workspace metadata writes are disabled.');
    }

    const data: Prisma.WorkspaceUpdateInput = {};
    if (input.slug !== undefined) data.slug = this.required(this.cleanSlug(input.slug), 'slug');
    if (input.displayName !== undefined) {
      data.displayName = this.required(this.cleanDisplayName(input.displayName), 'display_name');
    }
    if (input.status !== undefined) data.status = input.status;
    if (Object.keys(data).length === 0) return this.view(existing, orgId);

    try {
      // EO-STATE r2-1 (KIT ruling): a STATUS-changing write takes the workspace
      // row FOR UPDATE first, in its own short transaction. The send hand-off
      // re-check (EmailService.workspaceStatusForShare) takes the same row FOR
      // SHARE immediately before the transport call, so a lock whose UPDATE
      // commits before that re-check is always seen by it, and a lock that
      // starts after it waits behind the FOR SHARE instead of flipping the
      // state mid-hand-off. Metadata-only PATCHes change no lifecycle state
      // and need no lock.
      if (input.status !== undefined) {
        const updated = await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT id FROM "workspaces" WHERE id = ${existing.id} FOR UPDATE`;
          return tx.workspace.update({ where: { id: existing.id }, data });
        });
        return this.view(updated, orgId);
      }
      const updated = await this.prisma.workspace.update({ where: { id: existing.id }, data });
      return this.view(updated, orgId);
    } catch (error) {
      if (this.isUniqueViolation(error))
        throw new ConflictException('That workspace slug is already in use.');
      throw error;
    }
  }

  private async findByOrgId(orgId: string): Promise<Workspace | null> {
    const mapped = await this.prisma.workspace.findUnique({ where: { opsCenterOrgId: orgId } });
    if (mapped) return mapped;
    // Preserve the P1-era mapping convention where an org UUID can also be the
    // canonical workspace id until Ops-Center supplies a separate workspace id.
    const byId = await this.prisma.workspace.findUnique({ where: { id: orgId } });
    if (!byId || byId.opsCenterOrgId === orgId) return byId;
    if (byId.opsCenterOrgId) return null;
    return this.prisma.workspace.update({
      where: { id: byId.id },
      data: { opsCenterOrgId: orgId },
    });
  }

  private async uniqueSlug(base: string): Promise<string> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
      const taken = await this.prisma.workspace.findUnique({ where: { slug: candidate } });
      if (!taken) return candidate;
    }
    throw new ConflictException('Unable to allocate a unique workspace slug.');
  }

  private view(workspace: Workspace, orgId: string): ProvisionedWorkspaceView {
    return {
      workspace_id: workspace.id,
      org_id: orgId,
      slug: workspace.slug,
      display_name: workspace.displayName,
      status: workspace.status,
    };
  }

  private lifecycleProblem(workspace: Workspace, detail: string): ForbiddenException {
    return new ForbiddenException({
      type: 'https://docs.unicorncommander.ai/problems/workspace-inactive',
      title: 'Workspace is not active',
      status: 403,
      detail,
      workspace_id: workspace.id,
      workspace_status: workspace.status,
    });
  }

  private required(value: string | undefined | null, field: string): string {
    const cleaned = value?.trim();
    if (!cleaned) throw new ConflictException(`${field} is required.`);
    return cleaned;
  }

  private cleanSlug(value?: string): string | undefined {
    const cleaned = value?.trim().toLowerCase();
    if (cleaned && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(cleaned)) {
      throw new ConflictException('slug may contain only lowercase letters, digits, and hyphens.');
    }
    return cleaned || undefined;
  }

  private safeSlug(value?: string): string | undefined {
    const cleaned = value?.trim().toLowerCase();
    return cleaned && /^[a-z0-9][a-z0-9-]{0,47}$/.test(cleaned) ? cleaned : undefined;
  }

  private cleanDisplayName(value?: string): string | undefined {
    const cleaned = value?.trim();
    return cleaned || undefined;
  }

  private isUniqueViolation(error: unknown): boolean {
    return Boolean(
      error && typeof error === 'object' && (error as { code?: unknown }).code === 'P2002',
    );
  }
}
