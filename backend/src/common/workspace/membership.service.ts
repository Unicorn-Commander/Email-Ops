import {
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Membership, MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { resolveUserAccess } from '../../auth/access-list';
import { tenancyEnabled } from './feature-flags';
import { DEFAULT_WORKSPACE_FALLBACK } from './workspace.util';
import { insertActiveMembership, lockPersonKeys } from './membership-revocation';

/** The one cross-app actor whose principal is declared at first verified use (AUD-EO-5). */
export const CUSTOMER_OPS_FEDERATION_ACTOR = 'customer-ops';

/**
 * EO-STATE-1: the ONE RFC-8058 problem body every locked-workspace refusal
 * throws, so a suspended / archived / deleting workspace answers the same 403
 * whether the write arrives over REST (assertWorkspaceWritable), the compose /
 * approve send choke point, or the MCP write seam.
 */
export function workspaceInactiveProblem(
  workspaceId: string,
  status: string,
  detail = 'Workspace writes are disabled while this workspace is inactive.',
): Record<string, unknown> {
  return {
    type: 'https://docs.unicorncommander.ai/problems/workspace-inactive',
    title: 'Workspace is not active',
    status: 403,
    detail,
    workspace_id: workspaceId,
    workspace_status: status,
  };
}

/** Stable reason a deferred agent send is parked for when its workspace is locked. */
export const WORKSPACE_INACTIVE_SEND_REASON = 'workspace_inactive';

/**
 * EO-STATE-1: true for the 403 a locked workspace throws (compose / approve /
 * assertWorkspaceWritable). The scheduler parks a deferred agent send carrying
 * this reason instead of letting a locked workspace re-enter approve every tick.
 */
export function isWorkspaceInactiveError(err: unknown): boolean {
  if (!(err instanceof HttpException)) return false;
  const body = err.getResponse();
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { type?: string }).type ===
      'https://docs.unicorncommander.ai/problems/workspace-inactive'
  );
}

/**
 * Workspace membership resolution + gating (SUITE-IDENTITY §3, §D5).
 *
 * The cross-app contract: a valid uchub token JIT-provisions the User row, but
 * grants ZERO workspace access until an explicit Membership row exists. The
 * allow-list (EMAIL_OPS_ACCESS_LIST) is a membership-SEEDING convenience — NOT
 * "the tenant". Membership is what gates.
 *
 * Rollout-safety: every gate here is a no-op while EMAIL_OPS_TENANCY_ENABLED is
 * off (its default). With the flag off, callers fall back to
 * DEFAULT_WORKSPACE_ID exactly as before. With the flag on, workspace routes
 * 403 without an active membership and the membership-derived workspace drives
 * the RLS GUC.
 */
@Injectable()
export class MembershipService implements OnModuleInit {
  private readonly logger = new Logger(MembershipService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /**
   * EO-TOK-4: say it loudly at boot when the membership gate is off. Production
   * already refuses to boot (main.ts); this is for every other environment.
   */
  onModuleInit(): void {
    if (this.enabled) return;
    this.logger.warn(
      'EMAIL_OPS_TENANCY_ENABLED is OFF: RLS is not the fence. Roles still come from the ' +
        'membership (no membership means VIEWER). Only the bootstrap workspace is served without a membership; any other ' +
        'workspace still requires one. Never run like this with real customer data.',
    );
  }

  private get enabled(): boolean {
    return tenancyEnabled((k) => this.config.get<string>(k));
  }

  /** The single bootstrap/dogfood workspace id seeded by the RLS migration. */
  get bootstrapWorkspaceId(): string {
    return this.config.get<string>('DEFAULT_WORKSPACE_ID', DEFAULT_WORKSPACE_FALLBACK);
  }

  /**
   * The membership key for a user == uchub `sub` == User.keycloakId. Local
   * (non-SSO) users have no keycloakId; their membership key falls back to the
   * local user id so the dogfood seed still resolves.
   */
  static membershipKey(user: Pick<User, 'id' | 'keycloakId'>): string {
    return user.keycloakId ?? user.id;
  }

  /**
   * EO-BRIGADE-NOCLAIM-2: whether `user` is a HUMAN principal bound to a
   * Brigade token's workspace claim: JwtStrategy tags every verified
   * Brigade-issuer token's claim as `__brigadeWorkspaceClaim`, and the only
   * synthetic principal that path can yield (AuthService.buildFederationPrincipal
   * for an allow-listed RFC-8693 actor) carries `__isFederationActor`. So a set
   * claim WITHOUT that actor flag is a person crossing the Brigade fence, and
   * their workspace access must rest on existing Membership rows alone: they are
   * membership-checked whatever EMAIL_OPS_TENANCY_ENABLED says and are never
   * JIT-seeded into the bootstrap workspace.
   */
  static isBrigadeBoundHuman(user: object): boolean {
    const identity = user as {
      __brigadeWorkspaceClaim?: string | null;
      __isFederationActor?: boolean;
    };
    return (
      typeof identity.__brigadeWorkspaceClaim === 'string' &&
      identity.__brigadeWorkspaceClaim.trim() !== '' &&
      identity.__isFederationActor !== true
    );
  }

  /**
   * Load the workspace mirror rows for a set of ids (display fields for the
   * list_my_workspaces projection). Read-through accessor so callers don't need
   * their own Prisma dependency.
   */
  async findWorkspaces(ids: string[]) {
    if (ids.length === 0) return [];
    return this.prisma.workspace.findMany({ where: { id: { in: ids } } });
  }

  /** All ACTIVE memberships for a user (keyed by sub/keycloakId or local id). */
  async listActiveMemberships(user: Pick<User, 'id' | 'keycloakId'>): Promise<Membership[]> {
    const userKey = MembershipService.membershipKey(user);
    return this.prisma.membership.findMany({
      where: { userKey, status: MembershipStatus.ACTIVE },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
  }

  /** True iff the user has an ACTIVE membership in `workspaceId`. */
  async isActiveMember(
    user: Pick<User, 'id' | 'keycloakId'>,
    workspaceId: string,
  ): Promise<boolean> {
    const userKey = MembershipService.membershipKey(user);
    const m = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey, workspaceId } },
    });
    return !!m && m.status === MembershipStatus.ACTIVE;
  }

  /**
   * EO-VIEWER-WRITE-FIX-1 (F-0): the workspace a request that addresses NONE
   * should run in. For a PAT, the workspace it is bound to (EO-TOK-2 — the
   * same override resolveAndAuthorize applies); otherwise the caller's own
   * default ACTIVE membership — the `isDefault` one else the oldest active
   * (listActiveMemberships orders isDefault desc, createdAt asc). That is the
   * same choice the cockpit makes (components/ActiveWorkspaceProvider.tsx:
   * stored id ?? is_default ?? first, over the list_my_workspaces order) and
   * the one resolveAndAuthorize already makes for a no-target request
   * (:229-231). `workspaceId` is null when the caller has no active
   * membership at all — the guard then keeps the bootstrap fallback and
   * fails closed.
   *
   * EO-GUARD-P3-2: also returns the ACTIVE list it loaded, so the guard can
   * hand the SAME list to resolveWithRole and the header-less guarded
   * request stops querying memberships three times (the list here, the
   * membership re-check in resolveAndAuthorize, the role lookup in
   * resolveWithRole). `memberships` is null when the PAT-bound short-circuit
   * (EO-TOK-2) applied and no list was loaded.
   */
  async ownDefaultWorkspace(
    user: Pick<User, 'id' | 'keycloakId'>,
  ): Promise<{ workspaceId: string | null; memberships: Membership[] | null }> {
    const bound = (user as { __patAuth?: { workspaceId?: string } }).__patAuth?.workspaceId;
    if (typeof bound === 'string' && bound.trim()) {
      return { workspaceId: bound.trim(), memberships: null };
    }
    const memberships = await this.listActiveMemberships(user);
    const def = memberships.find((m) => m.isDefault) ?? memberships[0];
    return { workspaceId: def ? def.workspaceId : null, memberships };
  }

  /**
   * Resolve the workspace a request should run in for `user`, and ensure the
   * user is an active member of it.
   *
   *  - Flag OFF (default): returns the requested/default workspace WITHOUT a
   *    membership check (today's single-tenant behavior, never throws).
   *  - Flag ON: the user must have an active membership; an allow-listed user
   *    on an operator domain (EMAIL_OPS_BOOTSTRAP_DOMAINS) with no membership
   *    is seeded JIT into the bootstrap workspace; anyone
   *    else gets a 403. The requested workspace (path/header/claim) must be one
   *    the user actually belongs to, else 403.
   *
   * @param requestedWorkspaceId optional explicit target (from path/header/claim).
   * @param activeMemberships EO-GUARD-P3-2: the caller's ACTIVE list pre-loaded
   *   moments ago by the guard's own-default tier (ownDefaultWorkspace). When
   *   non-empty it is authoritative for this request and the membership queries
   *   below are skipped; empty/absent keeps the existing fetch, so the JIT
   *   seeding (ensureSeededMembership) and the customer-ops declaration can
   *   still add the row they create before the check runs.
   */
  async resolveAndAuthorize(
    user: User,
    requestedWorkspaceId?: string | null,
    activeMemberships?: Membership[] | null,
  ): Promise<string> {
    const fallback = this.bootstrapWorkspaceId;

    // EO-TOK-2: a PAT acts in the ONE workspace recorded at mint. No requested
    // workspace means that one; any other is a 403, whatever the owner's
    // memberships. The membership check below still applies to the bound id.
    const patWorkspace = (user as { __patAuth?: { workspaceId?: string } }).__patAuth?.workspaceId;
    if (patWorkspace) {
      const asked = requestedWorkspaceId?.trim();
      if (asked && asked !== patWorkspace) {
        this.logger.warn(`403 PAT workspace for user ${user.id}: token bound to another workspace`);
        throw new ForbiddenException('This personal access token is bound to another workspace.');
      }
      requestedWorkspaceId = patWorkspace;
    }

    // EO-BRIGADE-NOCLAIM-1: a Brigade token acts ONLY in the workspace its
    // verified token claims (surfaced as __brigadeWorkspaceClaim by JwtStrategy;
    // the claim itself is mandatory: AuthService refuses a Brigade token
    // without one). A different explicit target (REST path/header/query or MCP
    // tool argument workspace_id) is a 403 even when the user is a member
    // there; an absent target uses the claim, never the bootstrap default,
    // never the caller's own default. The membership check below applies to the
    // claimed id whatever the tenancy flag: EO-BRIGADE-NOCLAIM-2 removed the
    // last flag-off escape, where a claim equal to the bootstrap id returned
    // the bootstrap workspace with NO membership check at all.
    const brigadeWorkspace = (user as { __brigadeWorkspaceClaim?: string | null })
      .__brigadeWorkspaceClaim;
    // EO-BRIGADE-NOCLAIM-2: a human principal bound to a Brigade token's claim
    // (not the synthetic federation actor) gets access ONLY from existing
    // Membership rows: checked whatever the flag, and never JIT-seeded or
    // declared (the customer-ops declaration is for federation actors).
    const brigadeHuman = MembershipService.isBrigadeBoundHuman(user);
    if (typeof brigadeWorkspace === 'string' && brigadeWorkspace.trim()) {
      const bound = brigadeWorkspace.trim();
      const asked = requestedWorkspaceId?.trim();
      if (asked && asked !== bound) {
        this.logger.warn(
          `403 Brigade workspace for user ${user.id}: token is bound to another workspace`,
        );
        throw new ForbiddenException('This token is bound to another workspace.');
      }
      requestedWorkspaceId = bound;
    }

    if (!this.enabled) {
      // EO-TOK-4: fail closed. With tenancy off this used to return ANY
      // requested workspace with no membership check. The single-tenant dev
      // path keeps the bootstrap workspace; any other workspace needs an
      // ACTIVE membership, exactly like tenancy on.
      const asked = requestedWorkspaceId?.trim();
      // EO-BRIGADE-NOCLAIM-2: the flag-off bootstrap return is closed to a
      // Brigade-bound HUMAN principal (the flag stays irrelevant for it): a
      // claim naming the bootstrap workspace is membership-checked here exactly
      // like any other bound id. Federation actors keep the flag-off behavior.
      if ((!asked || asked === fallback) && !brigadeHuman) return fallback;
      const target = asked || fallback;
      // EO-GUARD-P3-2: a pre-loaded non-empty list decides the same question
      // isActiveMember would (same userKey, one row per userKey_workspaceId,
      // ACTIVE filter) without the extra query.
      const member =
        activeMemberships && activeMemberships.length > 0
          ? activeMemberships.some((m) => m.workspaceId === target)
          : await this.isActiveMember(user, target);
      if (member) return target;
      this.logger.warn(
        `403 workspace access for user ${user.id} (tenancy off): not a member of ${target}`,
      );
      throw new ForbiddenException('Not a member of the requested workspace.');
    }

    // Tenancy live: membership gates. Seed allow-listed users JIT - but never a
    // Brigade-bound human (EO-BRIGADE-NOCLAIM-2), whose access comes only from
    // rows that already exist, and for whom the customer-ops actor declaration
    // is not applicable either.
    if (!brigadeHuman) {
      await this.ensureSeededMembership(user);
      await this.ensureCustomerOpsPrincipal(user, requestedWorkspaceId);
    }

    // EO-GUARD-P3-2: reuse the guard's pre-loaded list when it is non-empty;
    // with an empty one the seeding / declaration above may have created the
    // very row this check needs, so fetch as before.
    const memberships =
      activeMemberships && activeMemberships.length > 0
        ? activeMemberships
        : await this.listActiveMemberships(user);
    if (memberships.length === 0) {
      this.logger.warn(
        `403 workspace access for ${user.email} (${MembershipService.membershipKey(user)}): no active membership`,
      );
      throw new ForbiddenException('No workspace access for this user.');
    }

    if (requestedWorkspaceId?.trim()) {
      const target = requestedWorkspaceId.trim();
      if (!memberships.some((m) => m.workspaceId === target)) {
        this.logger.warn(`403 workspace access for ${user.email}: not a member of ${target}`);
        throw new ForbiddenException('Not a member of the requested workspace.');
      }
      return target;
    }

    // No explicit target: the default membership, else the first.
    const def = memberships.find((m) => m.isDefault) ?? memberships[0];
    return def.workspaceId;
  }

  /**
   * Like resolveAndAuthorize, but ALSO surfaces the caller's role in the resolved
   * workspace — the role the bare resolve discards, which the provisioning RBAC
   * gates need: the ACTIVE membership's role, VIEWER when there is none
   * (fail closed).
   *
   * EO171-R2-3: with the tenancy flag OFF this used to return OWNER for every
   * caller, so any member could manage grants, provisioning and agents. The
   * flag no longer changes the role: it is always the membership's.
   *
   * @param activeMemberships EO-GUARD-P3-2: the guard's pre-loaded ACTIVE list
   *   (ownDefaultWorkspace). When it contains the resolved workspace, the role
   *   comes off that row (the list is ACTIVE by construction, exactly what the
   *   findUnique below verified) and no extra query runs; otherwise the lookup
   *   below stands (explicit addressing, PAT-bound and empty-list paths).
   */
  async resolveWithRole(
    user: User,
    requestedWorkspaceId?: string | null,
    activeMemberships?: Membership[] | null,
  ): Promise<{ workspaceId: string; role: WorkspaceRole }> {
    const workspaceId = await this.resolveAndAuthorize(
      user,
      requestedWorkspaceId,
      activeMemberships,
    );
    const fromList = activeMemberships?.find((m) => m.workspaceId === workspaceId);
    if (fromList) return { workspaceId, role: fromList.role };
    const userKey = MembershipService.membershipKey(user);
    const m = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey, workspaceId } },
    });
    const active = !!m && m.status === MembershipStatus.ACTIVE;
    return { workspaceId, role: active ? m.role : WorkspaceRole.VIEWER };
  }

  /**
   * Reads remain available for inactive workspaces so an operator can explain
   * the state to a customer; all mutating workspace routes must call this
   * before doing their write. The provisioning control-plane PATCH is separate
   * and uses its service JWT, so it can reactivate a mirror.
   */
  async assertWorkspaceWritable(workspaceId: string): Promise<void> {
    if (!this.enabled) return;
    await this.assertWorkspaceActive(workspaceId);
  }

  /**
   * EO-STATE r2-5: the status half of assertWorkspaceWritable, INDEPENDENT of
   * the EMAIL_OPS_TENANCY_ENABLED flag. A suspended / archived / deleting
   * workspace is locked whether or not multi-tenant mode is on, so the send
   * choke point and the MCP write seam call THIS (the flag only governs
   * membership resolution, never the lifecycle lock).
   */
  async assertWorkspaceActive(workspaceId: string): Promise<void> {
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true, status: true },
    });
    if (workspace && workspace.status !== 'active') {
      throw new ForbiddenException(workspaceInactiveProblem(workspace.id, workspace.status));
    }
  }

  /**
   * Fresh member-or-higher authority for a human inbox decision.
   *
   * EO-ROLE-FLOOR-1: the MEMBER floor no longer short-circuits when
   * EMAIL_OPS_TENANCY_ENABLED is off. Approving an agent-inbox draft is a SEND
   * decision, and an explicit VIEWER membership means VIEWER whatever the flag
   * (EO171-R2-3 made the role flag-independent; onModuleInit:88-92 already
   * warns "no membership means VIEWER"). With the flag off, the legacy
   * bootstrap path (resolveAndAuthorize:180) still serves the single bootstrap
   * workspace to a caller with NO membership row at all — that stays allowed
   * (dev/dogfood single-tenant); production cannot reach the flag-off state
   * because main.ts:38 refuses to boot prod without tenancy
   * ('tenancy-required-in-production'). An explicit non-MEMBER membership is
   * refused either way.
   */
  async assertCanReviewInbox(user: User, requestedWorkspaceId?: string): Promise<string> {
    const workspaceId = await this.resolveAndAuthorize(user, requestedWorkspaceId);
    const member = await this.prisma.membership.findUnique({
      where: {
        userKey_workspaceId: { userKey: MembershipService.membershipKey(user), workspaceId },
      },
      include: { workspace: { select: { status: true } } },
    });
    if (!member && !this.enabled) {
      // Flag-off bootstrap path only: a caller with no membership row at all
      // (unreachable in production, see the docblock). Anything with a
      // membership row falls through to the full check below.
      return workspaceId;
    }
    if (
      !member ||
      member.status !== MembershipStatus.ACTIVE ||
      member.workspace.status !== 'active' ||
      ![
        WorkspaceRole.MEMBER,
        WorkspaceRole.MANAGER,
        WorkspaceRole.ADMIN,
        WorkspaceRole.OWNER,
      ].includes(member.role as any)
    ) {
      throw new ForbiddenException(
        'An active MEMBER or higher workspace role is required to approve or reject drafts.',
      );
    }
    return workspaceId;
  }

  /**
   * If `user` is on the SSO allow-list, on an operator domain
   * (EMAIL_OPS_BOOTSTRAP_DOMAINS), and has no membership yet, seed one into the
   * bootstrap workspace at the role mapped from their access-list role.
   * Idempotent. Only runs when tenancy is enabled.
   */
  async ensureSeededMembership(user: User): Promise<void> {
    if (!this.enabled) return;
    // EO-BRIGADE-NOCLAIM-2: a Brigade-bound human principal is never seeded on
    // ANY caller path (the MCP guard's pre-check included): a Brigade token
    // grants access only through a membership that already exists.
    if (MembershipService.isBrigadeBoundHuman(user)) return;
    const userKey = MembershipService.membershipKey(user);

    const existing = await this.prisma.membership.findFirst({ where: { userKey } });
    if (existing) return;

    const access = resolveUserAccess(user.email);
    if (!access.allowed) return; // not allow-listed -> no seed; gate will 403.

    // AUD-EO-1: the bootstrap workspace belongs to the OPERATOR's org. The
    // allow-list only says "may sign in"; it says nothing about which org a
    // person is in, so seeding every allow-listed email here made two
    // customers co-OWNERs of one workspace. Seed only emails on a domain the
    // operator explicitly declared as theirs; everyone else must arrive via
    // entitlement provisioning (their own org workspace) or an invitation.
    // Unset/empty == seed nobody (fail closed).
    if (!this.isBootstrapDomain(user.email)) {
      this.logger.warn(
        `Not seeding ${user.email} into bootstrap workspace: domain not in EMAIL_OPS_BOOTSTRAP_DOMAINS`,
      );
      return;
    }

    const workspaceId = this.bootstrapWorkspaceId;
    // Only seed if the bootstrap workspace actually exists locally.
    const ws = await this.prisma.workspace.findUnique({ where: { id: workspaceId } });
    if (!ws) {
      this.logger.warn(
        `Cannot seed membership for ${user.email}: bootstrap workspace ${workspaceId} not present`,
      );
      return;
    }

    const role = MembershipService.suiteRoleForAccess(access.role);
    // EOREM-2: one statement under the person's User row lock. It creates the
    // row unless a removal is on record under ANY key the person is known by
    // (the Keycloak subject and the local User.id): a REVOKED row left under
    // the old key of a linked account is not seeded around.
    const seeded = await this.prisma.$transaction(async (tx) => {
      const keys = await lockPersonKeys(tx, user.id, 'SHARE');
      return insertActiveMembership(tx, {
        workspaceId,
        userKey,
        role,
        isDefault: true,
        keys: [...new Set([userKey, ...keys])],
      });
    });
    if (!seeded) return;
    this.logger.log(
      `Seeded ${role} membership for ${user.email} in workspace ${workspaceId} (allow-list)`,
    );
  }

  /**
   * AUD-EO-4: the workspace's stored Ops-Center org entitlement row, the
   * system of record for the compose / approve-send SKU gates.
   */
  async storedOrgEntitlements(
    workspaceId: string,
  ): Promise<{ opsCenterOrgId: string | null; entitlementCache: unknown } | null> {
    return this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { opsCenterOrgId: true, entitlementCache: true },
    });
  }

  /**
   * AUD-EO-5: declare the Customer-Ops federation principal in a workspace on
   * its first verified call, so a freshly provisioned org does not 403 until
   * someone hand-INSERTs `federation:customer-ops`.
   *
   * Fail closed. ALL must hold, else nothing is written (the gate then 403s):
   *  - the caller is the synthetic federation principal AuthService built for a
   *    verified RFC-8693 actor (`__isFederationActor` + `__isFederationAuth`),
   *    and that actor is `customer-ops` AND is in EMAIL_OPS_FEDERATION_ACTORS;
   *  - the token carries an org claim (`__orgClaim`, the verified `org_id`);
   *  - the requested workspace exists, is active, and its Ops-Center org
   *    (`opsCenterOrgId`) equals that org claim.
   * Idempotent; an existing row in ANY status (e.g. REVOKED) is left alone.
   */
  async ensureCustomerOpsPrincipal(
    user: User,
    requestedWorkspaceId?: string | null,
  ): Promise<void> {
    const identity = user as User & {
      __isFederationActor?: boolean;
      __isFederationAuth?: boolean;
      __federationActor?: string | null;
      __orgClaim?: string | null;
    };
    if (!identity.__isFederationActor || !identity.__isFederationAuth) return;
    const actor = identity.__federationActor;
    if (actor !== CUSTOMER_OPS_FEDERATION_ACTOR) return;
    const allowed = (this.config.get<string>('EMAIL_OPS_FEDERATION_ACTORS') ?? '')
      .split(',')
      .map((a) => a.trim());
    if (!allowed.includes(actor)) return;
    const orgId = typeof identity.__orgClaim === 'string' ? identity.__orgClaim.trim() : '';
    const workspaceId = requestedWorkspaceId?.trim();
    if (!orgId || !workspaceId) return;

    const userKey = MembershipService.membershipKey(user);
    if (userKey !== `federation:${CUSTOMER_OPS_FEDERATION_ACTOR}`) return;
    const existing = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey, workspaceId } },
    });
    if (existing) return;

    const ws = await this.prisma.workspace.findUnique({ where: { id: workspaceId } });
    if (!ws || ws.status !== 'active' || !ws.opsCenterOrgId || ws.opsCenterOrgId !== orgId) {
      this.logger.warn(
        `Not declaring ${userKey} in workspace ${workspaceId}: workspace org does not match the token org`,
      );
      return;
    }

    await this.prisma.membership.upsert({
      where: { userKey_workspaceId: { userKey, workspaceId } },
      update: {},
      create: {
        userKey,
        workspaceId,
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        isDefault: false,
      },
    });
    this.logger.log(`Declared ${userKey} MEMBER in workspace ${workspaceId} (org ${orgId})`);
  }

  /**
   * True iff `email`'s domain is one the operator declared as belonging to the
   * bootstrap workspace's org (EMAIL_OPS_BOOTSTRAP_DOMAINS, comma-separated).
   */
  private isBootstrapDomain(email: string | null | undefined): boolean {
    const raw = this.config.get<string>('EMAIL_OPS_BOOTSTRAP_DOMAINS') ?? '';
    const domains = new Set(
      raw
        .split(',')
        .map((d) => d.trim().toLowerCase().replace(/^\*?@/, ''))
        .filter((d) => d.length > 0),
    );
    if (domains.size === 0 || typeof email !== 'string') return false;
    const at = email.lastIndexOf('@');
    if (at < 0) return false;
    return domains.has(
      email
        .slice(at + 1)
        .trim()
        .toLowerCase(),
    );
  }

  /**
   * Resolve the canonical suite WorkspaceRole to seed (SUITE-IDENTITY §7).
   * Email-Ops' access list already returns canonical suite roles, so this is
   * the identity — kept as an explicit seam so the call site reads the same as
   * the rest of the suite (which map an app-local role here).
   */
  static suiteRoleForAccess(role: WorkspaceRole): WorkspaceRole {
    return role;
  }
}
