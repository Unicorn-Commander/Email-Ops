import {
  Injectable,
  UnauthorizedException,
  ServiceUnavailableException,
  Logger,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import { User, InvitationStatus, MembershipStatus, Prisma, WorkspaceRole } from '@prisma/client';
import { resolveUserAccess, describeAccessList } from './access-list';
import { encrypt, isEncryptionConfigured } from '../connected-accounts/crypto';
import { DEFAULT_WORKSPACE_FALLBACK } from '../common/workspace/workspace.util';
import { isDatabaseUnavailableError } from '../common/database-availability';
import { NoWorkspaceAccessException } from './no-workspace-access.exception';
import { BrigadeTokenMissingWorkspaceException } from './brigade-token-workspace.exception';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { PAT_PREFIX } from './pat.service';
import { avatarUrlFromClaims } from './avatar-url';
import {
  emailOpsEntitlementsEnabled,
  OrgEntitlement,
  resolveOrgEntitlement,
} from './org-entitlements.client';
import { WorkspaceProvisioningService } from '../workspaces/workspace-provisioning.service';
import {
  carryRemovals,
  insertActiveMembership,
  invitationIsStale,
  lockPersonKeys,
} from '../common/workspace/membership-revocation';

const LOCAL_PASSWORD_SCHEME = 'scrypt';
const LOCAL_PASSWORD_KEY_LENGTH = 64;
const LOCAL_PASSWORD_SALT_LENGTH = 16;
const LOCAL_PASSWORD_SCRYPT_OPTIONS = { N: 16_384, r: 8, p: 1 } as const;

const USERINFO_TIMEOUT_MS = 3_000;
const USERINFO_CACHE_MAX_ENTRIES = 5_000;
const USERINFO_CACHE_MAX_TTL_S = 900;

interface UserinfoCacheEntry {
  email: string | null;
  emailVerified: boolean;
  expiresAt: number;
}

const userinfoCache = new Map<string, UserinfoCacheEntry>();

/** Test helper: clear the userinfo cache between tests. */
export function __resetUserinfoCacheForTests(): void {
  userinfoCache.clear();
}

// EO-GATEWAY-MEMBER-JIT-1 (CLFT-1217A-383 item 4): canonical-UUID shape of the
// token's ops_center_org_id claim.
const UUID_CLAIM_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function trimmedClaim(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizedEmail(value: unknown): string {
  return trimmedClaim(value)?.toLowerCase() ?? '';
}

function encodeLocalPasswordHash(password: string, salt: Buffer): string {
  const digest = scryptSync(
    password,
    salt,
    LOCAL_PASSWORD_KEY_LENGTH,
    LOCAL_PASSWORD_SCRYPT_OPTIONS,
  );
  return `${LOCAL_PASSWORD_SCHEME}$${salt.toString('base64')}$${digest.toString('base64')}`;
}

function hashLocalPassword(password: string): string {
  return encodeLocalPasswordHash(password, randomBytes(LOCAL_PASSWORD_SALT_LENGTH));
}

function verifyLocalPassword(password: string, encoded: unknown): boolean {
  if (typeof encoded !== 'string') return false;
  const [scheme, saltEncoded, digestEncoded] = encoded.split('$');
  if (scheme !== LOCAL_PASSWORD_SCHEME || !saltEncoded || !digestEncoded) return false;

  try {
    const salt = Buffer.from(saltEncoded, 'base64');
    const expected = Buffer.from(digestEncoded, 'base64');
    if (
      salt.length !== LOCAL_PASSWORD_SALT_LENGTH ||
      expected.length !== LOCAL_PASSWORD_KEY_LENGTH
    ) {
      return false;
    }
    const actual = scryptSync(password, salt, expected.length, LOCAL_PASSWORD_SCRYPT_OPTIONS);
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// Always perform a real scrypt check for an email that is not the configured
// bootstrap address. The salt and digest are fixed, but the password is not a
// configured credential and is never accepted by a real login.
const DUMMY_LOCAL_PASSWORD_HASH = encodeLocalPasswordHash(
  'email-ops-invalid-local-password',
  Buffer.alloc(LOCAL_PASSWORD_SALT_LENGTH, 0x5a),
);

interface BootstrapAdminConfig {
  email: string;
  password: string;
  workspaceId: string;
  workspaceSlug: string;
  workspaceName: string;
}

interface EnsureBootstrapAdminOptions {
  refreshExisting?: boolean;
}

export interface JwtPayload {
  sub: string;
  uc_uid?: string;
  login_iss?: string;
  login_sub?: string;
  email: string;
  role: string;
  username: string;
}

export interface KeycloakValidationOptions {
  /** Bearer callers cache the endpoint verdict; browser callbacks re-check. */
  cacheEntitlement?: boolean;
  /** Verified bearer expiry, in seconds, for the bounded verdict cache. */
  tokenExp?: number;
}

/**
 * Email-Ops authentication.
 *
 * Hosted installs may use the uchub Keycloak realm (RS256), either through the
 * OIDC browser callback or a forwarded realm/Brigade token. A self-host install
 * can instead set the bootstrap-admin variables: the idempotent local bootstrap
 * creates one OWNER membership and the local password route issues the same
 * HS256 session JWT used after OIDC. Every entry point still resolves by
 * `keycloakId`/`sub` FIRST (email is a linking fallback only). A valid token
 * grants ZERO workspace access until a Membership row exists.
 */
@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    @Optional() private readonly provisioning?: WorkspaceProvisioningService,
  ) {
    const meta = describeAccessList();
    this.logger.log(
      `SSO access list: ${meta.ruleCount} rule${meta.ruleCount === 1 ? '' : 's'} (source: ${meta.source})`,
    );
  }

  /**
   * Create the one local bootstrap identity after Prisma migrations have run.
   * The self-host entrypoint invokes migrations before starting Nest, while
   * hosted deployments leave these variables unset and retain SSO-only boot.
   */
  async onModuleInit(): Promise<void> {
    await this.ensureBootstrapAdmin();
  }

  /**
   * Idempotently provision the self-host admin and its workspace membership.
   * Passwords are stored only as scrypt hashes; the plaintext is read from the
   * process environment and is never logged or returned by this method. An
   * existing user's password and active state are preserved during startup;
   * `refreshExisting` is used only after a successful local password check.
   */
  async ensureBootstrapAdmin(options: EnsureBootstrapAdminOptions = {}): Promise<User | null> {
    const config = AuthService.bootstrapAdminConfig();
    if (!config) return null;

    if (config.password.length < 12) {
      throw new Error('BOOTSTRAP_ADMIN_PASSWORD must contain at least 12 characters');
    }

    // The checked-in Prisma client predates the optional passwordHash field;
    // the self-host Docker build regenerates it from schema.prisma. Keeping the
    // boundary `any` here lets the existing unit-test client remain usable until
    // the host performs that normal image-build generation step.
    const prisma = this.prisma as any;
    let user = await prisma.user.findUnique({ where: { email: config.email } });

    if (!user) {
      const passwordHash = hashLocalPassword(config.password);
      user = await prisma.user.create({
        data: {
          email: config.email,
          username: config.email,
          firstName: 'Local',
          lastName: 'Admin',
          passwordHash,
          keycloakId: null,
          isActive: true,
        },
      });
    } else if (options.refreshExisting && !user.keycloakId) {
      const passwordHash = hashLocalPassword(config.password);
      user = await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash, isActive: true },
      });
    }

    await prisma.workspace.upsert({
      where: { id: config.workspaceId },
      update: { slug: config.workspaceSlug, displayName: config.workspaceName, status: 'active' },
      create: {
        id: config.workspaceId,
        slug: config.workspaceSlug,
        displayName: config.workspaceName,
        status: 'active',
      },
    });

    // EOREM-2: this runs at boot and on every local sign-in, so it follows the
    // sign-in rule. It creates the OWNER row only when the admin has none,
    // re-asserts OWNER on a row that is ACTIVE, and never changes the status
    // of one that is REVOKED or SUSPENDED: a removed bootstrap admin stays
    // removed until an owner invites or re-adds them.
    const userKey = user.keycloakId ?? user.id;
    const person = user;
    await prisma.$transaction(async (tx) => {
      // A REVOKED row under ANY key the admin is known by refuses the create.
      const keys = await lockPersonKeys(tx, person.id, 'SHARE');
      await insertActiveMembership(tx, {
        workspaceId: config.workspaceId,
        userKey,
        role: 'OWNER',
        isDefault: true,
        keys: [...new Set([userKey, ...keys])],
      });
    });
    await prisma.membership.updateMany({
      where: { userKey, workspaceId: config.workspaceId, status: 'ACTIVE' },
      data: { role: 'OWNER', isDefault: true },
    });

    this.logger.log('Local bootstrap admin and OWNER workspace membership are ready');
    return user;
  }

  /** Whether both bootstrap credentials are configured for the self-host login. */
  isLocalLoginEnabled(): boolean {
    return Boolean(
      process.env.BOOTSTRAP_ADMIN_EMAIL?.trim() && process.env.BOOTSTRAP_ADMIN_PASSWORD,
    );
  }

  /** Authenticate the self-host bootstrap admin and issue the normal session JWT. */
  async localLogin(email: string, password: string) {
    const config = AuthService.bootstrapAdminConfig();
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const candidatePassword = typeof password === 'string' ? password : '';

    if (!config || normalizedEmail !== config.email) {
      verifyLocalPassword(candidatePassword, DUMMY_LOCAL_PASSWORD_HASH);
      throw new UnauthorizedException('Invalid local admin credentials');
    }

    const prisma = this.prisma as any;
    const user = await prisma.user.findUnique({ where: { email: config.email } });
    const passwordMatches = user
      ? verifyLocalPassword(candidatePassword, user.passwordHash ?? DUMMY_LOCAL_PASSWORD_HASH)
      : verifyLocalPassword(candidatePassword, hashLocalPassword(config.password));

    if (user?.keycloakId) {
      this.logger.warn('Refusing local password login for a Keycloak-linked user');
      throw new UnauthorizedException('Invalid local admin credentials');
    }

    if (!passwordMatches) {
      throw new UnauthorizedException('Invalid local admin credentials');
    }

    const ensured = await this.ensureBootstrapAdmin({ refreshExisting: true });
    if (!ensured || ensured.keycloakId) {
      if (ensured?.keycloakId) {
        this.logger.warn('Refusing local password login for a Keycloak-linked user');
      }
      throw new UnauthorizedException('Invalid local admin credentials');
    }

    const updated = await this.prisma.user.update({
      where: { id: ensured.id },
      data: { lastLoginAt: new Date() },
    });
    return this.generateTokenForUser(updated);
  }

  /**
   * Fetch the Keycloak userinfo endpoint for a verified human realm bearer.
   * Caches DEFINITIVE verdicts per bearer digest (sha256, never the raw token)
   * until min(exp, 900 s): a 2xx with a matching sub (verified email,
   * unverified email, or no email), an endpoint 401/403 (the endpoint refused
   * THIS bearer), and a sub mismatch (the endpoint answered for a different
   * identity). RAISED failures (network, timeout, 5xx, malformed JSON) are
   * transient: they are NOT cached, and the caller must answer them with a
   * retryable 5xx — a Keycloak blip can never become a sticky "no account"
   * answer.
   *
   * Returns:
   *   - `{ definitive: true, ... }` for the verdicts above (email is null when
   *     the endpoint had none or the bearer was refused),
   *   - `{ definitive: false }` when the call raised before a verdict could be
   *     read — callers keep the legacy no-email behavior for that attempt.
   */
  private async fetchUserinfo(
    issuer: string,
    tokenSub: string,
    bearer: string,
    exp: number | undefined,
  ): Promise<{
    definitive: boolean;
    email: string | null;
    emailVerified: boolean;
  }> {
    const digest = createHash('sha256').update(bearer, 'utf8').digest('hex');
    const now = Date.now();
    const ttlS = Math.min(
      USERINFO_CACHE_MAX_TTL_S,
      exp ? exp - Math.floor(now / 1000) : USERINFO_CACHE_MAX_TTL_S,
    );

    const cached = userinfoCache.get(digest);
    if (cached && cached.expiresAt > now) {
      return { definitive: true, email: cached.email, emailVerified: cached.emailVerified };
    }

    const remember = (verdict: { email: string | null; emailVerified: boolean }) => {
      if (ttlS <= 0) return;
      if (userinfoCache.size >= USERINFO_CACHE_MAX_ENTRIES) {
        const firstKey = userinfoCache.keys().next().value;
        if (firstKey !== undefined) userinfoCache.delete(firstKey);
      }
      userinfoCache.set(digest, { ...verdict, expiresAt: now + ttlS * 1000 });
    };

    let response: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), USERINFO_TIMEOUT_MS);
      response = await fetch(`${issuer}/protocol/openid-connect/userinfo`, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${bearer}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      clearTimeout(timer);
    } catch {
      // Transient (network / timeout / redirect refused): NOT cached, and the
      // caller must answer retryable (5xx) rather than a permanent denial.
      return { definitive: false, email: null, emailVerified: false };
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        // The endpoint REFUSED this bearer: a definitive "no verified email"
        // answer (cached, answered with 403), not a transient blip.
        remember({ email: null, emailVerified: false });
        return { definitive: true, email: null, emailVerified: false };
      }
      // 5xx / other: transient, not cached, answered retryable by the caller.
      return { definitive: false, email: null, emailVerified: false };
    }

    let body: any;
    try {
      body = await response.json();
    } catch {
      // Malformed JSON from a 2xx: transient, not cached, answered retryable.
      return { definitive: false, email: null, emailVerified: false };
    }

    const userinfoSub = typeof body?.sub === 'string' ? body.sub : null;
    if (!userinfoSub || userinfoSub !== tokenSub) {
      // The endpoint answered but for a DIFFERENT identity: a definitive
      // refusal for this bearer (cached, answered with 403) — it is not
      // "the user has no email" and it is not a transient blip.
      remember({ email: null, emailVerified: false });
      return { definitive: true, email: null, emailVerified: false };
    }

    const email = typeof body?.email === 'string' && body.email.trim() ? body.email.trim() : null;
    const emailVerified = body?.email_verified === true;
    remember({ email, emailVerified });
    return { definitive: true, email, emailVerified };
  }

  /**
   * Resolve (or JIT-provision) the Email-Ops User for a verified Keycloak
   * identity. Resolution order (SUITE-IDENTITY §D1):
   *   1. by keycloakId (== uchub sub) — the canonical key.
   *   2. by email — LINKS an existing *unlinked* local row to this sub. It does
   *      NOT silently rebind a row that already carries a different sub (that is
   *      an account-identity conflict, not a link — see below).
   *   3. neither — JIT-create, GATED by the access list.
   */
  /**
   * EOREM-2: the identity link gives the person a new membership key, so it
   * runs in one transaction with the User row held exclusively (no removal,
   * sign-in or accept of this person runs meanwhile) and applies a removal on
   * record under either key to the rows under the other. A removed local
   * account stays removed after it is linked: every create reads every key.
   */
  private linkKeycloakId(userId: string, keycloakId: string): Promise<User> {
    return this.prisma.$transaction(async (tx) => {
      const keys = await lockPersonKeys(tx, userId, 'EXCLUSIVE');
      const user = await tx.user.update({ where: { id: userId }, data: { keycloakId } });
      await carryRemovals(tx, [...keys, keycloakId]);
      // A rebind retires the old subject: future key lookups cannot see it.
      // Move every source key (local id AND old subject), including tombstones,
      // before committing the link. A destination collision aborts this entire
      // transaction; merging
      // two independently assigned memberships needs an operator decision.
      const sourceKeys = keys.filter((key) => key !== keycloakId);
      if (sourceKeys.length) {
        await tx.membership.updateMany({
          where: { userKey: { in: sourceKeys } },
          data: { userKey: keycloakId },
        });
      }
      return user;
    });
  }

  async validateKeycloakUser(
    keycloakId: string,
    profile: any,
    forwardedAccessToken?: string,
    options?: KeycloakValidationOptions,
  ): Promise<User> {
    const email: string | undefined = profile?.email;
    // OIDC `picture` is the primary source; Keycloak user-attribute mappers may
    // expose `avatar_url` or a nested attribute instead. Normalize at the auth
    // boundary so every login path persists the same safe value.
    const avatarUrl = avatarUrlFromClaims(profile);

    // 1. keycloakId / sub first (the canonical, unique key).
    let user = await this.prisma.user.findUnique({ where: { keycloakId } });

    // 2. email linking fallback — link an UNLINKED local row (keycloakId == null)
    //    to its first verified sub. We do NOT silently REBIND a row that already
    //    carries a DIFFERENT sub: an email resolving to a different Keycloak
    //    identity is a conflict (email reuse / offboarding / a forged email
    //    claim), and rebinding would hand the existing account — its id, stored
    //    Keycloak refresh token, and any id-keyed data — to the new sub. (Note it
    //    transfers workspace access too: the link transaction re-keys all
    //    memberships, preserving revocations.) Rebinding is gated behind
    //    EMAIL_OPS_ALLOW_KEYCLOAK_REBIND (default OFF = fail closed), for a
    //    Keycloak realm migration where users keep their email but get a new sub
    //    — conflicting destination memberships abort the link transaction.
    //    EO-AUTH-1: only an email the identity provider VERIFIED may link or
    //    rebind a row. The lookup itself is not gated, so an unverified claim on
    //    an already-linked email is still refused as an identity conflict. An
    //    unverified claim on an unlinked row falls through to the gates below,
    //    which refuse it exactly like an email nobody has ever used.
    if (!user && email) {
      const emailVerified = profile?.email_verified === true;
      const byEmail = await this.prisma.user.findUnique({ where: { email } });
      if (byEmail) {
        if (!byEmail.keycloakId) {
          if (emailVerified) {
            user = await this.linkKeycloakId(byEmail.id, keycloakId);
            this.logger.log(`Linked existing local user ${email} to Keycloak sub ${keycloakId}`);
          } else {
            this.logger.warn(
              `Not linking ${email} to Keycloak sub ${keycloakId}: email not verified`,
            );
          }
        } else if (emailVerified && AuthService.allowKeycloakRebind()) {
          user = await this.linkKeycloakId(byEmail.id, keycloakId);
          this.logger.warn(
            `Rebound ${email} from Keycloak sub ${byEmail.keycloakId} to ${keycloakId} ` +
              `(EMAIL_OPS_ALLOW_KEYCLOAK_REBIND enabled — migration window; memberships re-keyed)`,
          );
        } else {
          this.logger.warn(
            `Refusing to rebind ${email}: existing Keycloak sub ${byEmail.keycloakId} != token ` +
              `sub ${keycloakId}. Enable EMAIL_OPS_ALLOW_KEYCLOAK_REBIND only during a Keycloak migration.`,
          );
          throw new UnauthorizedException(
            'This email is already linked to a different identity. Contact your administrator.',
          );
        }
      }
    }

    // 3. Resolve the Ops-Center organization before the legacy JIT branches.
    //    Only the strategies can supply a human realm bearer; the checks here
    //    keep a directly-called PAT/federation-shaped path inert as well. The
    //    lookup is skipped when no verified email is present: a token cannot
    //    be admitted by an entitlement without one (see the verifiedEmail
    //    guard below), so the outbound call would be pure cost — and, being
    //    un-cached for a no-email human session, it would add one
    //    entitlements call PER LOGIN of an already-linked user, whose
    //    logins must stay outbound-call-free.
    let orgEntitlement: OrgEntitlement | null = null;
    const bearer = typeof forwardedAccessToken === 'string' ? forwardedAccessToken.trim() : '';
    const mayResolveOrgEntitlement =
      bearer !== '' &&
      !bearer.startsWith(PAT_PREFIX) &&
      !profile?.__federationActor &&
      !profile?.act &&
      !profile?.client_id &&
      !profile?.clientId &&
      profile?.email_verified === true &&
      typeof email === 'string' &&
      email.trim().length > 0;
    if (mayResolveOrgEntitlement && emailOpsEntitlementsEnabled()) {
      try {
        // requireFeature:false so a verified org WITHOUT the feature still
        // refreshes the stored entitlement row (AUD-EO-4); admission below
        // keeps using only an entitled snapshot, exactly as before.
        const snapshot = await resolveOrgEntitlement(bearer, {
          subject: keycloakId,
          exp: options?.tokenExp,
          cache: options?.cacheEntitlement === true,
          requireFeature: false,
        });
        // EO-NEW-IDENTITIES-SWITCH-1 (FINISHER-458 FINDINGS 2 F-1): the
        // AUD-EO-4 entitlementCache refresh is gated on an existing user row
        // or the closed-ring flag being OFF. With the flag ON and both
        // lookups missed this login ends either in the new-identity refusal
        // below or in the invitation branch, and `recordOrgEntitlements`
        // would run `workspace.updateMany` on any workspace mapped to this
        // org BEFORE the refusal - a refusal must write ZERO rows, so the
        // refresh does not run. An existing user's path is byte-for-byte
        // today's; the refusal itself stays at its site and throws the same
        // 403 before anything else is written.
        if (snapshot && this.provisioning && (user || !AuthService.newIdentitiesDisabled())) {
          try {
            await this.provisioning.recordOrgEntitlements(snapshot);
          } catch {
            this.logger.warn('Could not refresh the stored org entitlement row');
          }
        }
        orgEntitlement = snapshot?.entitled ? snapshot : null;
      } catch {
        // The client is deliberately fail-closed and non-throwing. Keep this
        // boundary defensive so a future client change cannot alter login.
        this.logger.warn('Email-Ops entitlement lookup failed; using legacy admission');
      }
    }

    if (orgEntitlement && this.provisioning && user?.isActive !== false) {
      const verifiedEmail =
        profile?.email_verified === true &&
        typeof email === 'string' &&
        (!user || email.trim().toLowerCase() === user.email.trim().toLowerCase());
      // `orgEntitlement` is only resolved for a verified-email bearer, so
      // this guard is belt-and-braces for direct callers.
      if (verifiedEmail) {
        let createdForEntitlement = false;
        if (!user) {
          // EO-NEW-IDENTITIES-SWITCH-1: closed ring - a brand-new entitled
          // identity is refused here, before anything is written.
          this.refuseNewIdentity('entitlement-first-login');
          const created = await this.createEntitledUser(keycloakId, profile, email!);
          user = created.user;
          createdForEntitlement = created.created;
        }
        try {
          await this.provisioning.ensureEntitledWorkspace({
            user,
            entitlement: orgEntitlement,
          });
        } catch {
          // Workspace materialization must not turn an endpoint/DB failure into
          // a new auth admission rule. The existing branches below continue.
          if (createdForEntitlement && user) {
            try {
              await this.prisma.user.delete({ where: { id: user.id } });
              user = null;
            } catch {
              // A provisional identity that cannot be rolled back is not safe
              // to return as an admitted user; fail closed rather than bypassing
              // the legacy access-list gate.
              this.logger.error('Could not roll back provisional entitled user');
              throw new UnauthorizedException('Unable to establish entitled workspace');
            }
          }
          this.logger.warn('Email-Ops entitled workspace provisioning failed; using legacy path');
        }
      }
    }

    // 4. An exact verified Keycloak email with a live invitation may establish
    // an identity only. Membership still requires explicit token acceptance;
    // this does not add an access-list rule or seed the bootstrap workspace.
    if (!user) {
      const access = resolveUserAccess(email);
      const invited =
        !access.allowed &&
        profile?.email_verified === true &&
        typeof email === 'string' &&
        !!email.trim() &&
        (await this.hasLiveInvitation(email, keycloakId));
      if (!access.allowed && !invited) {
        this.logger.warn(`Rejected SSO JIT for ${email || '(no email)'} — ${access.reason}`);
        if (typeof email === 'string' && email.trim()) {
          throw new NoWorkspaceAccessException();
        }
        throw new UnauthorizedException(
          'You are not authorized for Email-Ops. Contact your administrator.',
        );
      }
      // Require email_verified === true from a HUMAN session token (no
      // act/client_id/clientId) before JIT-creating a user via the legacy
      // access-list path. A federation token whose sub is email-shaped and on
      // EMAIL_OPS_ACCESS_LIST must not JIT a human User row without a verified
      // human email. (Reachable only with a non-empty email: the no-email
      // denial above keeps the main-line byte-for-byte.)
      if (profile?.email_verified !== true) {
        this.logger.warn(`Refusing JIT without a verified human email for ${email}`);
        throw new UnauthorizedException(
          'You are not authorized for Email-Ops. Contact your administrator.',
        );
      }
      // EO-NEW-IDENTITIES-SWITCH-1: closed ring - the access-list JIT create of
      // a brand-new identity is refused here, before anything is written. An
      // identity admitted by a LIVE invitation is untouched (invitation
      // admit/accept keeps working with the flag on).
      if (!invited) {
        this.refuseNewIdentity('sso-access-list-first-login');
      }
      // Username uniqueness: prefer preferred_username, else email; the unique
      // constraint guarantees we never silently collide.
      const username = profile?.preferred_username || profile?.username || email!;
      user = await this.prisma.user.create({
        data: {
          email: email!,
          username,
          firstName: profile?.given_name || profile?.firstName || '',
          lastName: profile?.family_name || profile?.lastName || '',
          avatarUrl,
          keycloakId,
        },
      });
      this.logger.log(
        `Created user from Keycloak SSO: ${email} (role-on-seed ${access.role}; ${access.reason})`,
      );
    }

    if (!user.isActive) {
      throw new UnauthorizedException('User account is inactive');
    }

    const identitySync = await this.identitySyncData(user, profile);
    user = await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date(), avatarUrl, ...identitySync },
    });
    return user;
  }

  /**
   * EO-BRIGADE-NOCLAIM-2: resolve a HUMAN token from a Brigade-trusted issuer
   * READ-ONLY, the Email-Ops shape of Project-Ops `resolveBrigadeFederationUser`
   * and Customer-Ops' equivalent. The token has already passed the mandatory
   * workspace-claim gate (EO-BRIGADE-NOCLAIM-1) and was NOT accepted as a
   * federation actor, so it is a person, and a person enters Email-Ops only
   * through a row that already exists AND is already linked to this subject:
   *
   *   1. by `keycloakId` == the token `sub` (the canonical key), else
   *   2. by the token's exact `email` claim, and ONLY when that row is already
   *      linked to the SAME `sub` - a double-check of the canonical lookup,
   *      never an email link.
   *
   * Nothing is written: no user create, no link, no rebind, no JIT, no
   * `lastLoginAt`, no avatar, no username sync. Brigade forces
   * `email_verified` false, so the old shared validateKeycloakUser path could
   * only ever reach an existing linked row here anyway - while still WRITING it
   * on every request and, with tenancy on, letting the allow-list seed pull the
   * person into the bootstrap workspace. No matching ACTIVE user is a 403
   * `no_workspace_access` with zero rows written, whatever EMAIL_OPS_ACCESS_LIST
   * or EMAIL_OPS_BOOTSTRAP_DOMAINS say; workspace access then comes only from
   * existing Membership rows (MembershipService never JIT-seeds this principal).
   */
  async resolveBrigadeFederationUser(payload: any): Promise<User> {
    const sub = trimmedClaim(payload?.sub);
    let user: User | null = sub
      ? await this.prisma.user.findUnique({ where: { keycloakId: sub } })
      : null;
    if (!user) {
      const email = trimmedClaim(payload?.email);
      if (email) {
        const byEmail = await this.prisma.user.findUnique({ where: { email } });
        if (byEmail && sub && byEmail.keycloakId === sub) user = byEmail;
      }
    }
    // EO-GATEWAY-MEMBER-JIT-1: a Brigade gateway PERSON token whose claimed
    // workspace is a provisioned Ops-Center mirror creates its own user row
    // (keycloakId = sub) and a plain MEMBER membership at the first accepted
    // call, but ONLY with EMAIL_OPS_GATEWAY_MEMBER_JIT_ENABLED on. The flag
    // gate and the token gate run FIRST and are cheap; with the flag off this
    // method is byte-for-byte today's read-only resolution.
    if (AuthService.gatewayMemberJitEnabled() && AuthService.isBrigadeGatewayPersonToken(payload)) {
      user = await this.provisionGatewayMember(payload, user);
    }
    if (!user) {
      this.logger.warn(
        `Rejected Brigade human token: no existing ACTIVE user resolves for sub '${sub ?? '(none)'}' (read-only resolution writes nothing)`,
      );
      throw new NoWorkspaceAccessException();
    }
    if (!user.isActive) {
      throw new UnauthorizedException('User account is inactive');
    }
    return user;
  }

  /**
   * EO-GATEWAY-MEMBER-JIT-1 flag. DEFAULT OFF, so production behaviour is
   * unchanged until the operator turns it on. Read per call, like
   * `allowKeycloakRebind`.
   */
  private static gatewayMemberJitEnabled(): boolean {
    const raw = process.env.EMAIL_OPS_GATEWAY_MEMBER_JIT_ENABLED;
    return raw === 'true' || raw === '1';
  }

  /**
   * EO-GATEWAY-MEMBER-JIT-1 rule (1): a Brigade gateway PERSON token, the way
   * this app already decides today. Reached only from the Brigade-trusted-
   * issuer branch of `validateJwtPayload` (verified signature + trusted
   * issuer) and only after the federation-actor branch declined the token,
   * so what remains to check here is: `act.client_id` is exactly `brigade`,
   * the token is NOT an agent actor (no `act.sub` starting `agent:`), and the
   * `sub` is non-empty and not an email. Anything else keeps the read-only
   * resolution exactly as it was.
   */
  static isBrigadeGatewayPersonToken(payload: any): boolean {
    const sub = trimmedClaim(payload?.sub);
    if (!sub || sub.includes('@')) return false;
    if (trimmedClaim(payload?.act?.client_id) !== 'brigade') return false;
    const actorSub = trimmedClaim(payload?.act?.sub);
    return !(actorSub && actorSub.startsWith('agent:'));
  }

  /**
   * EO-GATEWAY-MEMBER-JIT-1 condition (2): the workspace named by the verified
   * token's workspace claim, ONLY when this app's own control-plane
   * provisioning record says it belongs to an Ops-Center org: the
   * `Workspace.opsCenterOrgId` column that
   * `provisioning/workspace-provisioning.service.ts` `createOrGet` writes
   * (workspace id = the Ops-Center org id). A workspace with no such link
   * (one created inside the app) is never joined this way: null.
   *
   * CLFT-1217A-383 item 4: the membership write must rest on THIS app's own
   * comparison, not only on Brigade's word. Once the workspace is found, the
   * token's `ops_center_org_id` claim (the org Brigade's membership answer
   * was for, lane BR-GATEWAY-ORG-CLAIM-1) must be a non-empty canonical UUID
   * whose lower-cased form equals the lower-cased `opsCenterOrgId` of the
   * provisioning record. No claim, an unparsable claim, no `opsCenterOrgId`
   * on the record, or a different org: JIT does not apply - null, with one
   * WARNING carrying a reason code only (no person ids, no email, no token).
   */
  private async gatewayProvisionedWorkspace(payload: any): Promise<string | null> {
    const workspaceId = AuthService.workspaceClaimOf(payload);
    if (!workspaceId) return null;
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true, opsCenterOrgId: true },
    });
    if (!workspace) return null;
    const orgClaim = trimmedClaim(payload?.ops_center_org_id);
    if (!workspace.opsCenterOrgId) {
      this.logger.warn(
        'Brigade gateway member JIT not applied: code=gateway_member_org_claim_missing (nothing written)',
      );
      return null;
    }
    if (!orgClaim || !UUID_CLAIM_RE.test(orgClaim)) {
      this.logger.warn(
        'Brigade gateway member JIT not applied: code=gateway_member_org_claim_missing (nothing written)',
      );
      return null;
    }
    if (orgClaim.toLowerCase() !== workspace.opsCenterOrgId.toLowerCase()) {
      this.logger.warn(
        'Brigade gateway member JIT not applied: code=gateway_member_org_claim_mismatch (nothing written)',
      );
      return null;
    }
    return workspace.id;
  }

  /**
   * EO-GATEWAY-MEMBER-JIT-1: create the user row + plain MEMBER membership a
   * Brigade gateway PERSON token needs, at its first accepted call. Called
   * ONLY when the flag is on and `isBrigadeGatewayPersonToken` holds; the
   * provisioned-workspace link (condition 2) is re-checked here. Rules:
   *
   *  - (a) resolve the user by `keycloakId` == `sub` ONLY - never by email.
   *    A new row takes keycloakId = sub, the email claim as display, a name
   *    claim if present else the email's local part, and isActive.
   *  - (b) an existing row on the same email (empty or different keycloakId)
   *    refuses the whole creation: never link, never write, WARNING with a
   *    reason code only (no email, no token).
   *  - (c) a membership row under either of the person's keys, in ANY state,
   *    stands exactly as written (never reactivated, never re-roled, never
   *    duplicated); a non-ACTIVE one keeps today's refusal. A created row is
   *    always the plain MEMBER role.
   *  - (d) user + membership in ONE transaction; any failure rolls back both
   *    and refuses as today. A unique violation means a concurrent first call
   *    won: read it again, ONCE, and write nothing new.
   *  - (e) one INFO line per creation: app user id + workspace id only.
   *
   * Returns the user to accept, `null` for today's "no user" refusal, or the
   * unchanged `existingUser` when JIT does not apply (no provisioned-workspace
   * link, inactive account, failed write). Throws `NoWorkspaceAccessException`
   * only for the non-ACTIVE membership refusal (the same 403 shape the
   * workspace guard answers for that workspace).
   */
  private async provisionGatewayMember(
    payload: any,
    existingUser: User | null,
  ): Promise<User | null> {
    const sub = trimmedClaim(payload?.sub);
    if (!sub) return existingUser;
    const workspaceId = await this.gatewayProvisionedWorkspace(payload);
    if (!workspaceId) return existingUser;
    if (existingUser && !existingUser.isActive) return existingUser;

    const email = trimmedClaim(payload?.email);
    if (!existingUser) {
      // EO-NEW-IDENTITIES-SWITCH-1: closed ring - the gateway JIT create of a
      // brand-new identity is refused here, before the transaction opens, so
      // no user row and no membership row are written. The refusal is the
      // same 403 no_workspace_access the read-only resolution already gives.
      this.refuseNewIdentity('brigade-gateway-member-jit');
      if (!email) return null;
      // Rule (b): never link, merge or create ACROSS an existing row on the
      // same email; the row is left exactly as it is and nothing is written.
      const emailConflict = await this.prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
        select: { id: true },
      });
      if (emailConflict) {
        this.logger.warn(
          'Rejected Brigade gateway member JIT: code=gateway_member_email_conflict (no rows written)',
        );
        return null;
      }
    }

    const emailLocalPart = email ? email.split('@')[0] : '';
    try {
      const outcome = await this.prisma.$transaction(async (tx) => {
        let appUser = existingUser;
        let created = false;
        if (!appUser) {
          appUser = await tx.user.create({
            data: {
              email: email!.trim(),
              username: trimmedClaim(payload?.preferred_username) ?? email!.trim(),
              firstName:
                trimmedClaim(payload?.given_name) ?? trimmedClaim(payload?.name) ?? emailLocalPart,
              lastName: trimmedClaim(payload?.family_name) ?? '',
              keycloakId: sub,
              isActive: true,
            },
          });
          created = true;
        }
        const personKeys = [...new Set([sub, appUser.id])];
        const rows = await tx.membership.findMany({
          where: { workspaceId, userKey: { in: personKeys } },
          select: { userKey: true, status: true },
        });
        if (rows.length > 0 && !rows.some((row) => row.status === MembershipStatus.ACTIVE)) {
          // Rule (c): a removal or a pause on record is not this call's to
          // lift. Throw INSIDE the transaction so a user row created above is
          // rolled back with it: nothing at all is written.
          throw new NoWorkspaceAccessException();
        }
        if (rows.length === 0) {
          const hasActiveMembership = await tx.membership.findFirst({
            where: { userKey: { in: personKeys }, status: MembershipStatus.ACTIVE },
            select: { workspaceId: true },
          });
          await tx.membership.create({
            data: {
              userKey: sub,
              workspaceId,
              role: WorkspaceRole.MEMBER,
              isDefault: !hasActiveMembership,
            },
          });
          created = true;
        }
        return { user: appUser, created };
      });
      if (outcome.created) {
        this.logger.log(
          `gateway member provisioned user=${outcome.user.id} workspace=${workspaceId}`,
        );
      }
      return outcome.user;
    } catch (error) {
      if (error instanceof NoWorkspaceAccessException) {
        this.logger.warn(
          'Rejected Brigade gateway member JIT: code=gateway_member_membership_not_active (nothing written)',
        );
        throw error;
      }
      if (AuthService.isUniqueViolation(error)) {
        // Rule (d): someone else created it first. Read it again, once, and
        // write nothing new.
        const winner = await this.prisma.user.findUnique({ where: { keycloakId: sub } });
        if (winner) {
          const row = await this.prisma.membership.findUnique({
            where: { userKey_workspaceId: { userKey: sub, workspaceId } },
            select: { status: true },
          });
          if (row && row.status !== MembershipStatus.ACTIVE) {
            this.logger.warn(
              'Rejected Brigade gateway member JIT: code=gateway_member_membership_not_active (nothing written)',
            );
            throw new NoWorkspaceAccessException();
          }
          return winner;
        }
        this.logger.warn(
          'Rejected Brigade gateway member JIT: code=gateway_member_email_conflict (no rows written)',
        );
        return null;
      }
      // Rule (d): any other failure rolled the whole transaction back; refuse
      // as today with zero rows written by us.
      this.logger.warn(
        'Rejected Brigade gateway member JIT: code=gateway_member_write_failed (rolled back, nothing written)',
      );
      return existingUser;
    }
  }

  /** Prisma unique-constraint violation (the constraint JIT relies on). */
  private static isUniqueViolation(error: unknown): boolean {
    return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
  }

  /**
   * EOREM-3: does a PENDING invitation admit this identity? An invitation
   * into a workspace the subject was removed from counts only when it was
   * created AFTER the removal (the rule the accept enforces in SQL); one
   * issued before it is dead and admits nobody. Every pending invitation is
   * checked: a dead one never hides a live one into another workspace.
   */
  private async hasLiveInvitation(email: string, keycloakId: string): Promise<boolean> {
    const where = {
      email: email.trim().toLowerCase(),
      status: InvitationStatus.PENDING,
      workspace: { status: 'active' },
      expiresAt: { gt: new Date() },
    };
    // The common case (no invitation at all) stays the one query it was.
    const any = await this.prisma.systemClient.invitation.findFirst({
      where,
      select: { id: true },
    });
    if (!any) return false;
    const pending = await this.prisma.systemClient.invitation.findMany({
      where,
      select: { workspaceId: true, createdAt: true },
    });
    const rows = await this.prisma.membership.findMany({
      where: { userKey: keycloakId, workspaceId: { in: pending.map((i) => i.workspaceId) } },
      select: { workspaceId: true, status: true, revokedAt: true },
    });
    const byWorkspace = new Map(rows.map((row) => [row.workspaceId, row]));
    return pending.some((i) => !invitationIsStale(byWorkspace.get(i.workspaceId), i.createdAt));
  }

  /**
   * Prepare the email/username refresh for the existing login write. Identity
   * remains keyed by `keycloakId`; these claims never participate in resolving
   * the user. Unique email/username rows are checked before adding each field so
   * a stale row cannot be clobbered by a changed claim.
   */
  private async identitySyncData(
    user: User,
    profile: any,
  ): Promise<{ email?: string; username?: string }> {
    const data: { email?: string; username?: string } = {};
    const conflictingUserIds = new Set<string>();
    const conflictingFields = new Set<'email' | 'username'>();
    // EO-AUTH-1: the stored email decides access-list seeding and invitation
    // acceptance, so only a claim the provider marked verified (boolean true) may
    // replace it. Absent, null, false or the string "true" keep the stored email:
    // the browser strategy forwards the claim as the provider sent it.
    const email = profile?.email_verified === true ? trimmedClaim(profile?.email) : null;
    const username = trimmedClaim(profile?.preferred_username || profile?.username);

    if (email && normalizedEmail(email) !== normalizedEmail(user.email)) {
      const conflict = await this.prisma.user.findFirst({
        where: {
          id: { not: user.id },
          email: { equals: email, mode: 'insensitive' },
        },
        select: { id: true },
      });
      if (conflict) {
        conflictingUserIds.add(conflict.id);
        conflictingFields.add('email');
      } else {
        data.email = email;
      }
    }

    if (username && username !== user.username.trim()) {
      const conflict = await this.prisma.user.findFirst({
        where: {
          id: { not: user.id },
          username,
        },
        select: { id: true },
      });
      if (conflict) {
        conflictingUserIds.add(conflict.id);
        conflictingFields.add('username');
      } else {
        data.username = username;
      }
    }

    if (conflictingUserIds.size > 0) {
      this.logger.warn(
        JSON.stringify({
          event: 'auth.identity_sync_collision',
          userId: user.id,
          conflictingUserIds: [...conflictingUserIds].sort(),
          fields: [...conflictingFields].sort(),
        }),
      );
    }

    return data;
  }

  /** Create the local identity admitted by an Ops-Center entitlement. */
  private async createEntitledUser(
    keycloakId: string,
    profile: any,
    email: string,
  ): Promise<{ user: User; created: boolean }> {
    try {
      return {
        user: await this.prisma.user.create({
          data: {
            email: email.trim(),
            username: profile?.preferred_username || profile?.username || email.trim(),
            firstName: profile?.given_name || profile?.firstName || '',
            lastName: profile?.family_name || profile?.lastName || '',
            avatarUrl: avatarUrlFromClaims(profile),
            keycloakId,
          },
        }),
        created: true,
      };
    } catch (error) {
      // A second first-login request may win the unique keycloakId/email race.
      const existing = await this.prisma.user.findUnique({ where: { keycloakId } });
      if (existing && existing.email.trim().toLowerCase() === email.trim().toLowerCase()) {
        return { user: existing, created: false };
      }
      throw error;
    }
  }

  /** Mint a local HS256 session token for a resolved user (post OIDC callback). */
  async generateTokenForUser(user: User, providerIssuer?: string) {
    const payload: JwtPayload = {
      sub: user.id,
      ...(user.keycloakId ? { uc_uid: user.keycloakId } : {}),
      ...(providerIssuer && user.keycloakId
        ? { login_iss: providerIssuer, login_sub: user.keycloakId }
        : {}),
      email: user.email,
      role: 'MEMBER',
      username: user.username,
    };
    return {
      access_token: this.jwtService.sign(payload),
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        avatarUrl: user.avatarUrl ?? null,
        firstName: user.firstName,
        lastName: user.lastName,
      },
    };
  }

  /**
   * Store the user's Keycloak refresh token encrypted at rest. This is a
   * degrade-clean side-effect: if the token is empty or the encryption key is
   * unset, the call is a no-op.
   *
   * EO-REFRESH-RECONNECT-1: a stored refresh token means the owner's sign-in
   * just re-established the Keycloak session, so any needs-reconnect state the
   * inbound sweep stamped on this user's external mailboxes is stale: clear it
   * (fenced per row) so the next sweep polls them again. Degrade-clean: a
   * failure here never fails the sign-in — the state is simply re-cleared on
   * the next sign-in.
   */
  async storeKcRefreshToken(user: User, refreshToken?: string | null): Promise<void> {
    const token = refreshToken?.trim();
    if (!token || !isEncryptionConfigured()) {
      return;
    }

    let encrypted: string;
    try {
      encrypted = encrypt({ refresh_token: token });
    } catch {
      return;
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        kcRefreshTokenEnc: encrypted,
        kcRefreshUpdatedAt: new Date(),
      },
    });

    try {
      await this.clearNeedsReconnectForUser(user);
    } catch (err) {
      this.logger.warn(
        `needs-reconnect clear after sign-in failed for user ${user.id}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * EO-REFRESH-RECONNECT-1: clear needsReconnectAt/needsReconnectReason on
   * every external (gmail/microsoft) mailbox owned by this user (ownerKey is a
   * soft reference stamped as either the uchub sub or the local User.id, so
   * both flavors match). Cross-workspace enumeration uses the sanctioned
   * systemClient (BYPASSRLS — no workspace GUC exists at sign-in time); every
   * per-row mutation stays fenced through withWorkspace.
   */
  private async clearNeedsReconnectForUser(user: User): Promise<void> {
    const ownerKeys = [user.keycloakId, user.id].filter(
      (key): key is string => typeof key === 'string' && key.trim().length > 0,
    );
    const stale = await this.prisma.systemClient.mailboxAccount.findMany({
      where: {
        provider: { in: ['gmail', 'microsoft'] },
        needsReconnectAt: { not: null },
        ownerKey: { in: ownerKeys },
      },
      select: { id: true, workspaceId: true },
    });
    for (const mailbox of stale) {
      await this.prisma.withWorkspace(mailbox.workspaceId, user.keycloakId, (tx) =>
        tx.mailboxAccount.updateMany({
          where: { id: mailbox.id, needsReconnectAt: { not: null } },
          data: { needsReconnectAt: null, needsReconnectReason: null },
        }),
      );
    }
  }

  /** A rotation may replace only the exact credential read before the provider call. */
  async rotateKcRefreshToken(
    userId: string,
    observedCiphertext: string,
    observedAt: Date | null,
    refreshToken: string,
  ): Promise<boolean> {
    if (!refreshToken.trim() || !isEncryptionConfigured()) return false;
    const encrypted = encrypt({ refresh_token: refreshToken.trim() });
    const nextAt = new Date(Math.max(Date.now(), (observedAt?.getTime() ?? 0) + 1));
    const result = await this.prisma.user.updateMany({
      where: { id: userId, kcRefreshTokenEnc: observedCiphertext, kcRefreshUpdatedAt: observedAt },
      data: { kcRefreshTokenEnc: encrypted, kcRefreshUpdatedAt: nextAt },
    });
    return result.count === 1;
  }

  async readKcRefreshState(userId: string): Promise<User | null> {
    return this.prisma.user.findUnique({ where: { id: userId } });
  }

  /** Only a browser session minted after the Keycloak callback can enter this path. */
  async calendarSessionUser(token: string, issuer: string): Promise<User | null> {
    // EO-ERRMASK-FIX-1d: null stays reserved for the REAL negative (bad
    // signature / claim mismatch / no such user). A DATABASE failure in the
    // lookup is not "no session": it answers a retryable 503 (fail-CLOSED, no
    // user resolves, but the caller stops blaming the session, the client
    // retries, and monitoring sees 5xx).
    let payload: JwtPayload & { act?: unknown };
    try {
      payload = this.jwtService.verify<JwtPayload & { act?: unknown }>(token, {
        algorithms: ['HS256'],
      });
    } catch {
      return null;
    }
    if (
      payload.act !== undefined ||
      payload.login_iss !== issuer ||
      !payload.login_sub ||
      payload.login_sub !== payload.uc_uid ||
      !payload.sub ||
      payload.sub.startsWith('agent:')
    )
      return null;
    let user: User | null;
    try {
      user = await this.prisma.user.findUnique({ where: { id: payload.sub } });
    } catch (err) {
      this.logger.warn(
        `calendarSessionUser lookup failed (${(err as Error)?.name ?? 'unknown'}) - not a session verdict`,
      );
      if (isDatabaseUnavailableError(err)) {
        throw new ServiceUnavailableException(
          'Sign-in storage is temporarily unavailable. Retry shortly.',
        );
      }
      throw err;
    }
    return user?.isActive && user.keycloakId === payload.login_sub ? user : null;
  }

  private static bootstrapAdminConfig(): BootstrapAdminConfig | null {
    const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
    const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
    if (!email && !password) return null;
    if (!email || !password) {
      throw new Error('BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD must be set together');
    }
    return {
      email,
      password,
      workspaceId: process.env.DEFAULT_WORKSPACE_ID?.trim() || DEFAULT_WORKSPACE_FALLBACK,
      workspaceSlug: process.env.BOOTSTRAP_WORKSPACE_SLUG?.trim() || 'email-ops-selfhost',
      workspaceName: process.env.BOOTSTRAP_WORKSPACE_NAME?.trim() || 'Email-Ops',
    };
  }

  /**
   * Disambiguate a verified JWT payload by its `iss` claim and resolve the
   * Email-Ops User (SUITE-IDENTITY §D6):
   *   - Keycloak realm token (`iss` has `/realms/`) → reuse the access-list-gated
   *     validateKeycloakUser path. No path auto-provisions outside the gate.
   *   - Brigade federation token (`iss` in BRIGADE_TRUSTED_ISSUERS) → a claimed
   *     federation ACTOR resolves to the synthetic principal; any other Brigade
   *     token is a HUMAN token and resolves an existing user READ-ONLY
   *     (resolveBrigadeFederationUser, EO-BRIGADE-NOCLAIM-2). It never runs the
   *     shared validateKeycloakUser path: no link, no JIT, no login write.
   *   - Locally-signed session token (no/foreign `iss`) → resolve by local id.
   */
  async validateJwtPayload(payload: any, forwardedAccessToken?: string): Promise<User> {
    // Normalize the issuer (trim + strip trailing slash) BEFORE matching, using
    // the same helper the JWT strategy uses to build its JWKS/issuer sets — so a
    // trailing-slash config can't make a verified Brigade token fall through to
    // the local-session branch (issuer-normalization divergence, defense in depth).
    const issuer = AuthService.normalizeIssuer(payload?.iss);
    const isKeycloakRealmToken = !!issuer && issuer.includes('/realms/');
    const isBrigadeFederationToken =
      !!issuer && AuthService.brigadeTrustedIssuers().includes(issuer);

    // EO-BRIGADE-NOCLAIM-1: a Brigade token that names NO workspace is refused
    // outright: before any user lookup, user creation or workspace resolution,
    // on every route, whatever EMAIL_OPS_TENANCY_ENABLED says. With the flag
    // off a no-claim token used to land in DEFAULT_WORKSPACE_ID with no
    // membership check; safety must not rest on a flag.
    if (isBrigadeFederationToken && !AuthService.workspaceClaimOf(payload)) {
      this.logger.warn('Rejected Brigade token: no workspace claim (workspace_id/tenant_id)');
      throw new BrigadeTokenMissingWorkspaceException();
    }

    if (isKeycloakRealmToken || isBrigadeFederationToken) {
      // Brigade's transitional sub may be an email; that keeps such a token out
      // of the SERVICE-actor branch below (it carries a human identity) and into
      // the read-only human resolution (EO-BRIGADE-NOCLAIM-2).
      const subLooksLikeEmail = typeof payload.sub === 'string' && payload.sub.includes('@');

      // Federation-actor branch: a cross-app SERVICE caller carries an RFC-8693
      // `act.client_id` and no human identity → resolve to a synthetic, allow-listed
      // federation principal instead of running it through the human access-list gate
      // (which would reject it). Mirrors the Project-Ops federation pattern.
      const actorClientId =
        payload?.act && typeof payload.act.client_id === 'string'
          ? payload.act.client_id.trim()
          : null;
      const hasHumanIdentity = !!payload?.email || subLooksLikeEmail;
      if (actorClientId && !hasHumanIdentity) {
        if (AuthService.federationActors().includes(actorClientId)) {
          this.logger.log(`Federation actor authorized: ${actorClientId}`);
          return AuthService.buildFederationPrincipal(actorClientId);
        }
        this.logger.warn(
          `Rejected federation actor '${actorClientId}' — not in EMAIL_OPS_FEDERATION_ACTORS`,
        );
      }

      // EO-BRIGADE-NOCLAIM-2: a Brigade-issuer token that reaches this point is
      // NOT an accepted federation actor, so it is a HUMAN token: resolve it
      // READ-ONLY against an existing linked user (mirrors Project-Ops
      // resolveBrigadeFederationUser and Customer-Ops). It never runs the shared
      // validateKeycloakUser path again; the code below is Keycloak-realm-only.
      if (isBrigadeFederationToken) {
        return this.resolveBrigadeFederationUser(payload);
      }

      const isHumanSession =
        isKeycloakRealmToken &&
        !isBrigadeFederationToken &&
        !payload.act &&
        !payload.client_id &&
        !payload.clientId;

      const bearerPresent =
        typeof forwardedAccessToken === 'string' &&
        forwardedAccessToken.trim().length > 0 &&
        !forwardedAccessToken.trim().startsWith(PAT_PREFIX);

      // For a human realm session token without an email claim, fetch the
      // Keycloak userinfo endpoint to obtain the verified email. The issuer is
      // already verified by the JWT strategy's JWKS check, so this is safe. The
      // sub is FIRST checked against the stored keycloakId: an already-linked
      // sub never needs the endpoint, so existing logins keep their zero-
      // outbound-call behavior (and a Keycloak blip cannot lock them out).
      let email: string | undefined =
        typeof payload.email === 'string' && payload.email.trim()
          ? payload.email
          : subLooksLikeEmail
            ? (payload.sub as string)
            : undefined;
      let emailVerified: boolean | undefined;
      // A definitive userinfo verdict (matching sub, endpoint 401/403, or sub
      // mismatch) whose email is missing or unverified, on an UNLINKED sub:
      // the token is verified but "has no verified email" — a permanent
      // denial for this identity, answered with 403 (never a 401
      // invalid_token that makes a web connector re-run sign-in in a loop).
      let noVerifiedEmail = false;
      // A transient userinfo failure (network, timeout, 5xx, bad JSON): NOT
      // a denial at all. It must never become a cached 403 "no account"
      // answer; it is answered below with a retryable 5xx instead.
      let userinfoTransient = false;

      if (isHumanSession && typeof payload.email !== 'string') {
        if (!subLooksLikeEmail) {
          // Canonical key lookup — the same stored key the linking fallback uses.
          const linked = await this.prisma.user.findUnique({ where: { keycloakId: payload.sub } });
          noVerifiedEmail = !linked;
          if (!linked && bearerPresent) {
            const fetched = await this.fetchUserinfo(
              issuer!,
              payload.sub,
              forwardedAccessToken!,
              typeof payload.exp === 'number' ? payload.exp : undefined,
            );
            if (fetched.definitive) {
              // Only a VERIFIED userinfo email is used — neither for the
              // linking fallback nor for JIT — so an unverified email cannot
              // bind an unlinked local row to this sub or seed a new row.
              // A definitive verdict with no verified email keeps `email`
              // undefined (above) and sets noVerifiedEmail.
              if (fetched.emailVerified && fetched.email) {
                email = fetched.email;
              }
              emailVerified = fetched.emailVerified;
            } else {
              userinfoTransient = true;
            }
          }
        }
      } else if (typeof payload.email === 'string' && payload.email.trim()) {
        emailVerified =
          isHumanSession && !isBrigadeFederationToken && payload.email_verified === true;
      }

      const profile = {
        email,
        // Only the verified human realm claim can unlock invitation JIT.
        // Federation/service callers retain their existing allow-list behavior.
        // When the email came from userinfo, it IS the userinfo's verified flag.
        email_verified: emailVerified,
        preferred_username: payload.preferred_username,
        given_name: payload.given_name,
        family_name: payload.family_name,
        picture: payload.picture,
        avatar_url: payload.avatar_url,
        attributes: payload.attributes,
      };
      // A transient userinfo failure is NOT a verdict about the user: answer
      // it retryable (503) — never a 403 no_workspace_access (a "no account"
      // answer for up to the cache TTL) and never a 401 invalid_token (a
      // sign-in loop for a web connector). The failure was not cached, so the
      // next request re-tries the endpoint.
      if (userinfoTransient) {
        throw new ServiceUnavailableException(
          'Identity verification is temporarily unavailable. Retry shortly.',
        );
      }
      // A VERIFIED human realm token whose definitive userinfo verdict carries
      // no verified email, for a sub with NO local user: 403
      // (NoWorkspaceAccessException) — never the 401 invalid_token that makes
      // a web connector re-run sign-in in a loop. `email` is undefined in
      // exactly this case (a resolved email above means a verified one), so
      // the guard cannot pre-empt the admission paths. The email-claim paths
      // are untouched: this only fires when the token itself carries no email.
      if (noVerifiedEmail && bearerPresent && email === undefined) {
        throw new NoWorkspaceAccessException();
      }
      // Entitlement verdicts are cached per bearer digest when the email is
      // already verified (a resolved email implies a verified identity here:
      // the token claim, or the userinfo verdict above). An unverified
      // no-email human session resolves nothing via the entitlement path —
      // see mayResolveOrgEntitlement — so it must not mint a per-request,
      // un-cached outbound entitlements call.
      const humanRealmToken =
        isKeycloakRealmToken &&
        !isBrigadeFederationToken &&
        profile.email_verified === true &&
        typeof email === 'string' &&
        email.trim().length > 0 &&
        !payload.act &&
        !payload.client_id &&
        !payload.clientId &&
        bearerPresent;
      // Always forward the bearer to validateKeycloakUser so it can distinguish
      // a verified token with no access (403 NoWorkspaceAccessException) from
      // an unverifiable token (401 UnauthorizedException). The humanRealmToken
      // flag only controls entitlement caching, not the 403 vs 401 boundary.
      return this.validateKeycloakUser(payload.sub, profile, forwardedAccessToken, {
        cacheEntitlement: humanRealmToken,
        tokenExp: payload.exp,
      });
    }

    // Locally-signed session token.
    const user = await this.prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || !user.isActive) {
      throw new UnauthorizedException('User not found or inactive');
    }
    return user;
  }

  /**
   * Parse BRIGADE_TRUSTED_ISSUERS (comma-separated). Defaults to the
   * customer-facing prod broker. Set to "" to disable the federation branch.
   * Read each call so test/runtime env changes take effect without a restart.
   */
  private static brigadeTrustedIssuers(): readonly string[] {
    const raw = process.env.BRIGADE_TRUSTED_ISSUERS;
    if (raw === undefined || raw === null) {
      return ['https://brigade.unicorncommander.ai'];
    }
    return raw
      .split(',')
      .map((s) => AuthService.normalizeIssuer(s))
      .filter((s): s is string => !!s);
  }

  /**
   * Canonicalize an issuer string: trim, strip trailing slash(es), return null
   * for a non-string/empty value. Shared by AuthService (the federation-token
   * branch) AND JwtStrategy (the JWKS-client map + the per-request audience
   * gate) so issuer matching is identical on the signature side and the
   * resolution side — a trailing slash on either the config or the token can't
   * route a verified federation token to the wrong branch.
   */
  static normalizeIssuer(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim().replace(/\/+$/, '');
    return trimmed || null;
  }

  /**
   * EO-BRIGADE-NOCLAIM-1: the workspace a verified token claims: `workspace_id`
   * else `tenant_id`, trimmed; null when the token names no workspace. Read from
   * the cryptographically-verified payload only, never an HTTP header.
   */
  static workspaceClaimOf(payload: any): string | null {
    return trimmedClaim(payload?.workspace_id) ?? trimmedClaim(payload?.tenant_id);
  }

  /** Realm users have a verified email; service/machine tokens do not. */
  static isHumanRealmToken(payload: any): boolean {
    return (
      typeof payload?.email === 'string' &&
      payload.email.trim() !== '' &&
      payload?.email_verified === true &&
      !payload?.act &&
      !payload?.client_id &&
      !payload?.clientId
    );
  }

  /**
   * Whether to REBIND an existing user row's keycloakId when a verified token
   * presents the same email but a different sub. Default OFF (secure: an
   * email→different-sub collision is an identity conflict, not a silent
   * takeover). Enable ONLY during a Keycloak realm migration where users keep
   * their email but receive a new sub — and re-key memberships in the same
   * migration, since they bind to keycloakId. Read per-call so an operator can
   * flip it without a code change.
   */
  private static allowKeycloakRebind(): boolean {
    const raw = process.env.EMAIL_OPS_ALLOW_KEYCLOAK_REBIND;
    return raw === 'true' || raw === '1';
  }

  /**
   * EO-NEW-IDENTITIES-SWITCH-1 flag. DEFAULT OFF (unset means off; only the
   * exact string "true" turns it on). For a CLOSED RING (dogfood) only: never
   * set on production. Read per call, like `allowKeycloakRebind`.
   */
  private static newIdentitiesDisabled(): boolean {
    return process.env.EMAIL_OPS_NEW_IDENTITIES_DISABLED === 'true';
  }

  /**
   * EO-NEW-IDENTITIES-SWITCH-1: the ONE refusal every first-login create site
   * calls before it would write a brand-new identity row (both lookups missed:
   * no row for the token's subject AND no row for its email). With
   * `EMAIL_OPS_NEW_IDENTITIES_DISABLED` on, the call is refused with the same
   * 403 the app already returns for a signed-in person with no access
   * (`no_workspace_access`) and ZERO rows are written. With the flag off this
   * is a no-op and every site behaves exactly as before. Identities that
   * already exist - subject match, verified-email link, invitation admit,
   * service-credential provisioning, admin/operator create - never reach it.
   */
  private refuseNewIdentity(site: string): void {
    if (!AuthService.newIdentitiesDisabled()) return;
    this.logger.warn(
      `Rejected new-identity create (site=${site}): EMAIL_OPS_NEW_IDENTITIES_DISABLED is on (no rows written)`,
    );
    throw new NoWorkspaceAccessException();
  }

  /**
   * A synthetic, non-DB principal for a cross-app federation actor. Mirrors the
   * suite pattern (Project-Ops): a service caller authenticates as
   * `federation:<actor>` and is authorized downstream by the Brigade-vouched
   * workspace claim, never the human access-list. `email`/`role` are absent — the
   * cast satisfies the read type (Email-Ops `User` has no role column).
   */
  static buildFederationPrincipal(actorClientId: string): User {
    const now = new Date();
    return {
      id: `federation:${actorClientId}`,
      email: null,
      username: `federation:${actorClientId}`,
      firstName: '',
      lastName: '',
      keycloakId: null,
      isActive: true,
      lastLoginAt: null,
      createdAt: now,
      updatedAt: now,
      __isFederationActor: true,
      __federationActor: actorClientId,
    } as unknown as User;
  }

  /**
   * Parse EMAIL_OPS_FEDERATION_ACTORS (comma-separated allow-list of actor
   * client-ids permitted to federate, e.g. `customer-ops`). Unset/empty ⇒ no
   * federation actors (safe default). Read each call (like brigadeTrustedIssuers).
   */
  private static federationActors(): readonly string[] {
    const raw = process.env.EMAIL_OPS_FEDERATION_ACTORS;
    if (!raw) return [];
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
}
