/**
 * MailboxAccountsService — the net-new SoR CRUD over MailboxAccount.
 *
 * The canonical write path for human / agent / shared mailboxes (the approval
 * queue replays an approved request through these same methods). Workspace-scoped
 * via withWorkspace; governance actions audited. A created mailbox is REGISTERED
 * (the SoR row); a real engine account is minted later (provisionState →
 * PROVISIONED) when the engine is live — honest while the engine is dormant.
 */

import {
  BadRequestException,
  ConflictException,
  BadGatewayException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { domainToASCII } from 'url';
import {
  AgentActionKind,
  MailboxAccount,
  MailboxOwnerKind,
  MailboxProvisionState,
  MembershipStatus,
  Prisma,
  WorkspaceRole,
} from '@prisma/client';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { roleAtLeast } from '../common/workspace/role-rank';
import { grantToCreator } from '../common/mailbox/member-grants';
import {
  assertMailboxVisible,
  isWorkspaceAdmin,
  mayManageMailbox,
  MailboxOutOfScopeException,
  resolveMailboxScope,
} from '../common/mailbox/mailbox-scope';
import { MailEngineAdminPort } from '../mail-engine-admin/mail-engine-admin.port';
import {
  DeviceConfigService,
  DeviceConnectionSettings,
  ManualClientSettings,
} from './device-config.service';
import {
  CreateMailboxInput,
  MailboxView,
  UpdateMailboxInput,
  UpdateMailboxOptions,
} from './mailbox-accounts.types';
import { ProvisioningPolicyService } from '../provisioning/provisioning-policy.service';
import { assertUnderWorkspaceCap } from '../common/workspace-cap-guard';
import { adoptEngineAccountEnabled } from '../common/workspace/feature-flags';

/**
 * The one outcome of a policy-gated mailbox create, shared by EVERY door (the REST
 * controller and the MCP provisionMailbox tool) so the cap + gates live in exactly
 * one place: a created mailbox, or a filed approval request (no mailbox row yet).
 */
export type CreateMailboxOutcome =
  | { status: 'created'; mailbox: MailboxView }
  | { status: 'pending_approval'; request: unknown };

/** How long a second adopter of the SAME address waits for the first before a 503. */
const ADOPT_LOCK_TIMEOUT_MS = 5000;
/** Up to three sequential engine calls (10s client timeout each) plus the writes. */
const ADOPT_TX_TIMEOUT_MS = 45_000;
/** A "rotating" row younger than this is a request still running its engine calls. */
const ADOPT_INFLIGHT_MS = 120_000;
/** A held row may be resumed for this long after it was registered (database clock). */
const ADOPT_RESUME_WINDOW_MS = 24 * 60 * 60 * 1000;

/** A guarded write of an adoption run changed no row: another run owns it now. */
class AdoptLostError extends Error {}

@Injectable()
export class MailboxAccountsService {
  private readonly logger = new Logger(MailboxAccountsService.name);
  private readonly policy = new ProvisioningPolicyService(this.prisma);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: MailEngineAdminPort,
    private readonly deviceConfig: DeviceConfigService,
  ) {}

  /**
   * The ONE shared mailbox-create rule the REST POST and the MCP provision_mailbox
   * tool both run, in order: the kind gate (authorize throws 403 on a hard deny),
   * approval → file a PENDING request and create nothing, then the per-workspace
   * maxMailboxesPerWorkspace cap (409). Then the row is created. A door keeps its
   * own response shape by mapping the returned outcome.
   */
  async authorizeAndCreateMailbox(
    workspaceId: string,
    ucUid: string | null,
    callerRole: WorkspaceRole,
    action: 'agentMailbox.create' | 'humanMailbox.create',
    input: CreateMailboxInput,
    opts?: { isSelfOwnMailbox?: boolean },
  ): Promise<CreateMailboxOutcome> {
    input = { ...input, emailAddress: input.emailAddress.trim().toLowerCase() };
    await this.assertCreateOwnerKey(
      workspaceId,
      ucUid,
      callerRole,
      input.ownerKind,
      input.ownerKey ?? null,
    );
    const decision = await this.policy.authorize(workspaceId, ucUid, callerRole, action, {
      isSelfOwnMailbox: opts?.isSelfOwnMailbox,
    });
    if (decision === 'requires_approval') {
      const ownerKind = input.ownerKind ?? MailboxOwnerKind.SHARED;
      const request = await this.policy.fileRequest(workspaceId, ucUid, {
        kind: ownerKind === MailboxOwnerKind.AGENT ? 'AGENT_MAILBOX' : 'HUMAN_MAILBOX',
        action: 'create',
        payload: input,
        summary: `Create ${ownerKind.toLowerCase()} mailbox ${input.emailAddress}`,
      });
      return { status: 'pending_approval', request };
    }
    const policy = await this.policy.getEffectivePolicy(workspaceId, ucUid);
    const mailbox = await this.createMailbox(workspaceId, ucUid, input, {
      maxMailboxesPerWorkspace: policy.maxMailboxesPerWorkspace,
    });
    return { status: 'created', mailbox };
  }

  /**
   * EO-CONN-2b: a create may name an owner_key only when it is the caller or an
   * ACTIVE member of this workspace, and only an OWNER/ADMIN may name someone else.
   * Keys may be a keycloakId or a local User.id; both spellings are matched.
   * For an AGENT mailbox the key is an Agent.key of this workspace (naming it stays
   * OWNER/ADMIN). A null callerRole skips the naming rule: the approval replay runs
   * as the approver, so only the target is re-checked at approval time.
   */
  async assertCreateOwnerKey(
    workspaceId: string,
    ucUid: string | null,
    callerRole: WorkspaceRole | null,
    ownerKind: MailboxOwnerKind | null | undefined,
    ownerKey: string | null,
  ): Promise<void> {
    if (!ownerKey) return;
    this.assertCleanText('owner_key', ownerKey);
    await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      if (ownerKind === MailboxOwnerKind.AGENT) {
        if (callerRole && !roleAtLeast(callerRole, WorkspaceRole.ADMIN)) {
          throw new ForbiddenException(
            'Only a workspace admin or owner may name another owner_key.',
          );
        }
        const agent = await tx.agent.findFirst({
          where: { workspaceId, key: ownerKey },
          select: { id: true },
        });
        if (!agent) throw new BadRequestException('owner_key must be an agent of this workspace.');
        return;
      }
      const keysOf = async (key: string | null): Promise<Set<string>> => {
        const keys = new Set<string>(key ? [key] : []);
        if (!key) return keys;
        const u = await tx.user.findFirst({
          where: { OR: [{ keycloakId: key }, { id: key }] },
          select: { id: true, keycloakId: true },
        });
        if (u?.id) keys.add(u.id);
        if (u?.keycloakId) keys.add(u.keycloakId);
        return keys;
      };
      const target = await keysOf(ownerKey);
      if (callerRole) {
        const callerKeys = await keysOf(ucUid);
        const isCaller = [...target].some((k) => callerKeys.has(k));
        if (!isCaller && !roleAtLeast(callerRole, WorkspaceRole.ADMIN)) {
          throw new ForbiddenException(
            'Only a workspace admin or owner may name another owner_key.',
          );
        }
      }
      const member = await tx.membership.findFirst({
        where: { workspaceId, userKey: { in: [...target] }, status: MembershipStatus.ACTIVE },
        select: { userKey: true },
      });
      if (!member) {
        throw new BadRequestException('owner_key must be an active member of this workspace.');
      }
    });
  }

  /**
   * The mailboxes the caller may use (default first, then alphabetical).
   * EO171-R3-3: `manage` lists every mailbox ACCOUNT an OWNER/ADMIN may manage
   * (coworkers' HUMAN mailboxes included) for the settings page; it returns
   * metadata only and opens no mail reader.
   */
  async listMailboxes(
    workspaceId: string,
    ucUid: string | null,
    opts: { manage?: boolean } = {},
  ): Promise<MailboxView[]> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const everyAccount =
        !scope.governed || (opts.manage === true && !scope.patScoped && isWorkspaceAdmin(scope));
      const mailboxes = await tx.mailboxAccount.findMany({
        where: { workspaceId, ...(everyAccount ? {} : { id: { in: scope.ids } }) },
        orderBy: [{ isDefault: 'desc' }, { emailAddress: 'asc' }],
      });
      return this.toViews(tx, workspaceId, mailboxes);
    });
  }

  /** How many mailboxes the workspace has (for the policy cap). */
  async countMailboxes(workspaceId: string, ucUid: string | null): Promise<number> {
    return this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.mailboxAccount.count({ where: { workspaceId } }),
    );
  }

  /** Count only mailboxes hosted by the James/Stalwart lane for billing gates. */
  async countHostedMailboxes(workspaceId: string, ucUid: string | null): Promise<number> {
    return this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.mailboxAccount.count({
        where: { workspaceId, provider: { in: ['stalwart', 'james'] } },
      }),
    );
  }

  async getMailbox(
    workspaceId: string,
    ucUid: string | null,
    id: string,
  ): Promise<MailboxView | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const mb = await tx.mailboxAccount.findFirst({ where: { id, workspaceId } });
      if (scope.governed && mb && !scope.ids.includes(id)) {
        if (scope.patScoped) throw new MailboxOutOfScopeException();
        return null;
      }
      if (scope.governed && !mb) return null;
      return mb ? this.toViewOne(tx, mb) : null;
    });
  }

  /**
   * EO171-R4-1: the mailbox ACCOUNT the caller may manage (metadata only), a
   * coworker's HUMAN mailbox included for an OWNER/ADMIN. Used by the PATCH
   * route to reach the manage check; it opens no mail reader.
   */
  async getManagedMailbox(
    workspaceId: string,
    ucUid: string | null,
    id: string,
  ): Promise<MailboxView | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const mb = await tx.mailboxAccount.findFirst({ where: { id, workspaceId } });
      if (!mb) return null;
      if (!mayManageMailbox(scope, mb.id)) {
        if (scope.patScoped) throw new MailboxOutOfScopeException();
        return null;
      }
      return this.toViewOne(tx, mb);
    });
  }

  async getOwnConnectionSettings(
    workspaceId: string,
    ucUid: string | null,
    id: string,
  ): Promise<(DeviceConnectionSettings & { manual: ManualClientSettings[] }) | null> {
    const settings = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const mb = await tx.mailboxAccount.findFirst({ where: { id, workspaceId } });
      if (!mb) return null;
      await assertMailboxVisible(tx, workspaceId, ucUid, mb);
      this.assertOwnHumanMailbox(mb, ucUid);
      return this.deviceConfig.buildConnectionSettings(mb);
    });
    return settings
      ? { ...settings, manual: this.deviceConfig.buildManualSettings(settings) }
      : null;
  }

  async buildOwnAppleMobileconfig(
    workspaceId: string,
    ucUid: string | null,
    id: string,
  ): Promise<{ email: string; filename: string; xml: string } | null> {
    const settings = await this.getOwnConnectionSettings(workspaceId, ucUid, id);
    if (!settings) return null;
    const localpart = settings.email.split('@')[0]?.replace(/[^a-zA-Z0-9.-]/g, '-') || 'mailbox';
    return {
      email: settings.email,
      filename: `${localpart}-fabrikam-email.mobileconfig`,
      xml: this.deviceConfig.buildAppleMobileconfig(settings),
    };
  }

  async resetOwnAppPassword(
    workspaceId: string,
    ucUid: string | null,
    id: string,
  ): Promise<{ password: string } | null> {
    const password = this.generateAppPassword();
    const email = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const mb = await tx.mailboxAccount.findFirst({ where: { id, workspaceId } });
      if (!mb) return null;
      await assertMailboxVisible(tx, workspaceId, ucUid, mb);
      this.assertOwnHumanMailbox(mb, ucUid);
      return mb.emailAddress;
    });
    if (!email) return null;
    if (!this.admin.isConfigured()) {
      throw new ServiceUnavailableException('James WebAdmin is not configured.');
    }
    const result = await this.admin.setPassword(email, password);
    if (!result.provisioned) {
      throw new ServiceUnavailableException('Could not reset the mailbox password.');
    }
    await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      await this.recordAction(
        tx,
        workspaceId,
        AgentActionKind.MAILBOX_UPDATED,
        ucUid,
        `${email} app-password reset`,
      );
    });
    this.logger.log(`Mail app-password reset for ${email} by ${ucUid ?? 'unknown'}`);
    return { password };
  }

  /**
   * Create a mailbox. The SoR row is written first (REGISTERED), then — outside
   * the DB transaction — the real engine account is minted via the admin engine
   * and the row flips to PROVISIONED. Degrade-clean: with no engine wired (or for
   * external accounts) the row stays REGISTERED and this behaves exactly as
   * before. 409 on a duplicate address, or at the workspace cap (when given:
   * checked under a per-workspace lock in the same transaction as the insert,
   * and released before the engine call).
   */
  async createMailbox(
    workspaceId: string,
    ucUid: string | null,
    input: CreateMailboxInput,
    opts?: { maxMailboxesPerWorkspace?: number | null },
  ): Promise<MailboxView> {
    // EO-CONN-2b: the unique index is case-sensitive, so fold the address first.
    input = { ...input, emailAddress: input.emailAddress.trim().toLowerCase() };
    const domain = this.canonicalDomainOf(input.emailAddress);
    const created = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      await assertUnderWorkspaceCap(
        tx,
        'mailbox',
        workspaceId,
        opts?.maxMailboxesPerWorkspace,
        () => tx.mailboxAccount.count({ where: { workspaceId } }),
      );
      // AUD-EO-2: a sovereign mailbox lives on the SHARED engine, so the
      // address's domain must be bound to AND DNS-verified for this workspace
      // (RLS + the explicit workspaceId keep another tenant's binding invisible).
      const binding = await tx.mailDomain.findFirst({
        where: { workspaceId, domain, verified: true },
        select: { id: true },
      });
      if (!binding) {
        throw new ForbiddenException(
          `Mail domain "${domain}" is not bound and verified for this workspace; ` +
            'bind it and complete DNS verification before creating mailboxes on it.',
        );
      }
      // EO-CONN-2b: main stored addresses as typed, so a mixed-case twin may already
      // exist; the unique index is case-sensitive, so check case-insensitively.
      const twin = await tx.mailboxAccount.findFirst({
        where: { workspaceId, emailAddress: { equals: input.emailAddress, mode: 'insensitive' } },
        select: { id: true },
      });
      if (twin) {
        throw new ConflictException(
          `A mailbox "${input.emailAddress}" already exists in this workspace.`,
        );
      }
      const ownerKind = input.ownerKind ?? MailboxOwnerKind.SHARED;
      const existingDefault = await tx.mailboxAccount.findFirst({
        where: { workspaceId, isDefault: true },
        select: { id: true },
      });
      // A workspace gets one fallback identity as soon as its first mailbox is
      // registered. An explicit true also atomically hands the flag to the new
      // row; an explicit false preserves the current holder when one exists.
      const makeDefault = input.isDefault === true || !existingDefault;
      try {
        if (makeDefault) {
          await tx.mailboxAccount.updateMany({
            where: { workspaceId, isDefault: true },
            data: { isDefault: false },
          });
        }
        const row = await tx.mailboxAccount.create({
          data: {
            workspaceId,
            emailAddress: input.emailAddress,
            displayName: input.displayName ?? null,
            ownerKind,
            ownerKey: input.ownerKey ?? null,
            kind: ownerKind.toLowerCase(),
            postmarkLane: input.postmarkLane ?? false,
            isDefault: makeDefault,
            // provisionState defaults REGISTERED; active defaults true.
          },
        });
        // EO-VIS-1: the member who registers a SHARED/AGENT mailbox may use it.
        await grantToCreator(tx, workspaceId, ucUid, {
          mailboxAccountId: row.id,
          ownerKind: row.ownerKind,
        });
        await this.recordAction(
          tx,
          workspaceId,
          AgentActionKind.MAILBOX_CREATED,
          ucUid,
          row.emailAddress,
        );
        return { row, previousDefaultId: makeDefault ? (existingDefault?.id ?? null) : null };
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new ConflictException(
            `A mailbox "${input.emailAddress}" already exists in this workspace.`,
          );
        }
        throw err;
      }
    });

    return this.mintOnEngine(workspaceId, ucUid, created.row, created.previousDefaultId);
  }

  /** Lower-cased, IDNA-ascii domain of an address (matches MailDomain.domain). */
  private canonicalDomainOf(emailAddress: string): string {
    const at = emailAddress.lastIndexOf('@');
    const raw =
      at > 0
        ? emailAddress
            .slice(at + 1)
            .trim()
            .replace(/\.+$/, '')
            .toLowerCase()
        : '';
    const domain = raw ? domainToASCII(raw).toLowerCase() : '';
    if (!domain) throw new BadRequestException('email_address must be a valid email address.');
    return domain;
  }

  /**
   * Mint (or confirm) the real engine account for a freshly REGISTERED sovereign
   * mailbox and flip provisionState → PROVISIONED on success. A no-op (returns
   * the row unchanged, still REGISTERED) when the admin engine is dormant or the
   * mailbox is external (gmail / microsoft authenticate through their provider,
   * not the sovereign engine). NEVER throws — a provisioning failure leaves the
   * row REGISTERED and is logged, so the SoR write is never lost.
   *
   * The WebAdmin call runs OUTSIDE the SoR transaction (it is network I/O, not DB
   * work); the PROVISIONED flip is a tiny follow-up write.
   *
   * NOTE: ensureAccount mints the engine login with a generated password; the
   * intended auth path for these mailboxes is OIDC (James validates the Keycloak
   * token), so the password is a break-glass we can reset. Surfacing/rotating it
   * (or app-passwords for agents) is a follow-up, tracked separately.
   */
  private async mintOnEngine(
    workspaceId: string,
    ucUid: string | null,
    created: MailboxAccount,
    previousDefaultId: string | null = null,
  ): Promise<MailboxView> {
    const isExternal =
      !!created.provider && created.provider !== 'stalwart' && created.provider !== 'james';
    if (!this.admin.isConfigured() || isExternal) {
      return this.prisma.withWorkspace(workspaceId, ucUid, (tx) => this.toViewOne(tx, created));
    }

    const res = await this.admin.ensureAccount(created.emailAddress, { mustCreate: true });
    if (res.existed) {
      // AUD-EO-2: James already holds this login. A 409 is NOT success for a
      // fresh create: the account may be another workspace's live mailbox, so
      // the SoR row is withdrawn (and the prior default restored) instead of
      // being bound to it.
      await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
        await tx.mailboxAccount.deleteMany({ where: { id: created.id, workspaceId } });
        if (created.isDefault && previousDefaultId) {
          await tx.mailboxAccount.update({
            where: { id: previousDefaultId },
            data: { isDefault: true },
          });
        }
      });
      this.logger.warn(
        `Mailbox ${created.emailAddress} refused: engine account already exists (not adopted)`,
      );
      throw new ConflictException(
        `A mail account "${created.emailAddress}" already exists on the mail engine.`,
      );
    }
    if (!res.provisioned) {
      this.logger.warn(
        `Mailbox ${created.emailAddress} REGISTERED but engine provisioning failed: ${res.reason}`,
      );
      return this.prisma.withWorkspace(workspaceId, ucUid, (tx) => this.toViewOne(tx, created));
    }

    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const updated = await tx.mailboxAccount.update({
        where: { id: created.id },
        data: { provisionState: MailboxProvisionState.PROVISIONED },
      });
      await this.recordAction(
        tx,
        workspaceId,
        AgentActionKind.MAILBOX_UPDATED,
        ucUid,
        `${updated.emailAddress} (engine-provisioned)`,
      );
      return this.toViewOne(tx, updated);
    });
  }

  /**
   * Register a user's linked EXTERNAL account (gmail / microsoft) as a mailbox so
   * it appears in /mail and reads/sends through its provider. Self-service: the
   * caller owns it (ownerKind HUMAN, ownerKey = their uchub sub). Idempotent on
   * (workspace, address) — re-connecting just re-points it. No secret stored: the
   * Keycloak broker holds the token. postmarkLane=false (it sends via its own API).
   */
  async connectExternalMailbox(
    workspaceId: string,
    ucUid: string | null,
    input: { provider: 'gmail' | 'microsoft'; emailAddress: string; displayName?: string | null },
  ): Promise<MailboxView> {
    try {
      return await this.connectExternalMailboxTx(workspaceId, ucUid, input);
    } catch (err) {
      // EO-CONN-2d: the loser of a concurrent first connect hits the unique index.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // A double submit by the SAME user is not another owner's claim.
        const user = ucUid
          ? await this.prisma.user.findFirst({
              where: { OR: [{ keycloakId: ucUid }, { id: ucUid }] },
              select: { id: true, keycloakId: true },
            })
          : null;
        const ownKeys = [ucUid, user?.id, user?.keycloakId].filter((k): k is string => !!k);
        const winner = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
          tx.mailboxAccount.findFirst({
            where: {
              workspaceId,
              emailAddress: { equals: input.emailAddress, mode: 'insensitive' },
              ownerKind: MailboxOwnerKind.HUMAN,
              ownerKey: { in: ownKeys },
            },
            select: { id: true },
          }),
        );
        await this.recordConnectRefused(
          workspaceId,
          ucUid,
          input.provider,
          input.emailAddress,
          winner ? 'same_owner_race' : 'address_owned_by_another_mailbox',
        );
        throw new ConflictException(
          winner
            ? 'That account is already connected.'
            : 'That address is already registered to another owner.',
        );
      }
      throw err;
    }
  }

  private async connectExternalMailboxTx(
    workspaceId: string,
    ucUid: string | null,
    input: { provider: 'gmail' | 'microsoft'; emailAddress: string; displayName?: string | null },
  ): Promise<MailboxView> {
    // Stamp the CANONICAL owner key (the uchub sub / keycloakId). ucUid can arrive
    // as the keycloakId OR the local User.id depending on the auth path; resolve the
    // owning user by EITHER and persist the stable keycloakId, so the provider/broker
    // (which resolve a mailbox's owner by keycloakId) can always find them.
    const owner = ucUid
      ? await this.prisma.user.findFirst({ where: { OR: [{ keycloakId: ucUid }, { id: ucUid }] } })
      : null;
    const ownerKey = owner?.keycloakId ?? owner?.id ?? ucUid;
    const result = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const existingDefault = await tx.mailboxAccount.findFirst({
        where: { workspaceId, isDefault: true },
        select: { id: true },
      });
      const makeDefault = !existingDefault;
      if (makeDefault) {
        await tx.mailboxAccount.updateMany({
          where: { workspaceId, isDefault: true },
          data: { isDefault: false },
        });
      }
      // EO-CONN-1b: never take over an existing row. Only the row's own HUMAN owner
      // may re-connect it (idempotent); SHARED / AGENT / another member's row is a 409.
      const existing = await tx.mailboxAccount.findFirst({
        where: { workspaceId, emailAddress: { equals: input.emailAddress, mode: 'insensitive' } },
      });
      if (existing) {
        const ownKeys = new Set(
          [ucUid, owner?.id, owner?.keycloakId].filter((k): k is string => !!k),
        );
        const isOwn =
          existing.ownerKind === MailboxOwnerKind.HUMAN &&
          !!existing.ownerKey &&
          ownKeys.has(existing.ownerKey);
        if (!isOwn) return 'conflict' as const;
      }
      const mb = existing
        ? await tx.mailboxAccount.update({
            where: { id: existing.id },
            data: {
              provider: input.provider,
              kind: input.provider,
              active: true,
              ...(makeDefault ? { isDefault: true } : {}),
            },
          })
        : await tx.mailboxAccount.create({
            data: {
              workspaceId,
              emailAddress: input.emailAddress,
              displayName: input.displayName ?? null,
              provider: input.provider,
              ownerKind: MailboxOwnerKind.HUMAN,
              ownerKey,
              kind: input.provider,
              postmarkLane: false,
              isDefault: makeDefault,
            },
          });
      await this.recordAction(
        tx,
        workspaceId,
        AgentActionKind.MAILBOX_CREATED,
        ucUid,
        `${input.provider}:${mb.emailAddress}`,
      );
      return this.toViewOne(tx, mb);
    });
    if (result === 'conflict') {
      await this.recordConnectRefused(
        workspaceId,
        ucUid,
        input.provider,
        input.emailAddress,
        'address_owned_by_another_mailbox',
      );
      throw new ConflictException('That address is already registered to another owner.');
    }
    return result;
  }

  /**
   * EO-CONN-1c: audit a refused connect attempt (actor + target address + reason;
   * never a token). Own transaction so it survives the refusal. Uses the existing
   * MAILBOX_UPDATED kind (no enum migration on a live release) with a
   * `connect_refused` detail prefix.
   */
  async recordConnectRefused(
    workspaceId: string,
    ucUid: string | null,
    provider: string,
    address: string | null,
    reason: string,
  ): Promise<void> {
    await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      this.recordAction(
        tx,
        workspaceId,
        AgentActionKind.MAILBOX_UPDATED,
        ucUid,
        `connect_refused:${reason}:${provider}:${address ?? '(none)'}`,
      ),
    );
  }

  /** Patch a mailbox. Null → 404; explicit null clears a nullable field. */
  async updateMailbox(
    workspaceId: string,
    ucUid: string | null,
    id: string,
    patch: UpdateMailboxInput,
    opts: UpdateMailboxOptions = {},
  ): Promise<MailboxView | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const existing = await tx.mailboxAccount.findFirst({ where: { id, workspaceId } });
      if (!existing) return null;
      // EO171-R3-3: an OWNER/ADMIN manages (deactivates, reassigns) any
      // mailbox account of the workspace without reading its mail.
      if (!mayManageMailbox(scope, existing.id)) {
        if (scope.patScoped) throw new MailboxOutOfScopeException();
        return null;
      }

      // EO171-R4-2 / EO171-R5-1: the manage-only rule, judged against the
      // REQUESTER on an approval replay (not only the approver).
      patch = await this.guardManagePatch(tx, workspaceId, ucUid, scope, existing, patch, opts);

      // EO-ADOPT-ENGINE-ACCOUNT-1 (L3): a row held by a half-finished adoption
      // is finished by repeating the adopt call, never by switching it on here.
      if (existing.adoptHoldReason && (patch.active === true || patch.isDefault === true)) {
        throw new ConflictException(
          'This mailbox is held by an unfinished adoption. Repeat the adopt request to ' +
            'finish it, or delete the mailbox.',
        );
      }

      // Changing ownership is an administrative action even when the caller is
      // otherwise allowed to edit the mailbox through a policy path. Keep the
      // check here as well as in the REST controller so approval replay and any
      // future caller cannot turn owner_key into a member-level write.
      // EO-CONN-2a: a kind change counts as an ownership change.
      if (
        patch.ownerKey !== undefined ||
        (patch.ownerKind !== undefined && patch.ownerKind !== existing.ownerKind)
      ) {
        // EO-CONN-2 R2-4: the actor fails closed without an ACTIVE admin
        // membership. EO171-R5-1: on an approval replay the REQUESTER must
        // also still be an admin, so a request filed before a demotion does
        // not apply.
        await this.assertMayChangeOwnership(tx, workspaceId, ucUid);
        const requester = opts.requestedByUcUid?.trim() || null;
        if (requester && requester !== ucUid) {
          await this.assertMayChangeOwnership(tx, workspaceId, requester);
        }
      }

      const data: Prisma.MailboxAccountUncheckedUpdateInput = {};
      if (patch.displayName !== undefined) data.displayName = patch.displayName;
      if (patch.ownerKind !== undefined) {
        data.ownerKind = patch.ownerKind;
        data.kind = patch.ownerKind.toLowerCase();
      }
      if (patch.ownerKey !== undefined) data.ownerKey = patch.ownerKey;
      if (patch.postmarkLane !== undefined) data.postmarkLane = patch.postmarkLane;
      if (patch.active !== undefined) data.active = patch.active;
      if (patch.isDefault !== undefined) data.isDefault = patch.isDefault;
      if (Object.keys(data).length === 0) return this.toViewOne(tx, existing);

      if (
        patch.isDefault === true &&
        (patch.active === false || (!existing.active && patch.active !== true))
      ) {
        throw new BadRequestException('An inactive mailbox cannot be the workspace default.');
      }

      // Removing or parking the current default must promote another active
      // mailbox in the same transaction, so sends never fall into a default-less
      // workspace. A caller can still set a different mailbox directly.
      const needsReplacement =
        existing.isDefault &&
        (patch.isDefault === false || (patch.active === false && patch.isDefault !== true));
      const replacement = needsReplacement
        ? await tx.mailboxAccount.findFirst({
            where: { workspaceId, id: { not: existing.id }, active: true },
            orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
            select: { id: true },
          })
        : null;
      if (needsReplacement && !replacement) {
        throw new ConflictException(
          'The workspace must keep one active default mailbox; set another mailbox first.',
        );
      }
      if (replacement) data.isDefault = false;

      if (patch.isDefault === true || replacement) {
        await tx.mailboxAccount.updateMany({
          where: { workspaceId, isDefault: true },
          data: { isDefault: false },
        });
        if (replacement) {
          await tx.mailboxAccount.update({
            where: { id: replacement.id },
            data: { isDefault: true },
          });
        }
      }

      const updated = await tx.mailboxAccount.update({ where: { id: existing.id }, data });
      // EO171-R4-2: an ownership change records the OLD and NEW owner.
      const ownerChanged =
        existing.ownerKey !== updated.ownerKey || existing.ownerKind !== updated.ownerKind;
      await this.recordAction(
        tx,
        workspaceId,
        AgentActionKind.MAILBOX_UPDATED,
        ucUid,
        ownerChanged
          ? `${updated.emailAddress} owner ${existing.ownerKind}:${existing.ownerKey ?? '-'} -> ${updated.ownerKind}:${updated.ownerKey ?? '-'}`
          : updated.emailAddress,
      );
      return this.toViewOne(tx, updated);
    });
  }

  /**
   * Delete only an unreferenced registry row. Engine account teardown remains
   * an explicit control-plane action; deleting the SoR row must never orphan
   * messages, agent bindings, or approved send identities.
   */
  async deleteMailbox(
    workspaceId: string,
    ucUid: string | null,
    id: string,
  ): Promise<{ id: string; deleted: true } | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const mailbox = await tx.mailboxAccount.findFirst({ where: { id, workspaceId } });
      if (!mailbox || !mayManageMailbox(scope, mailbox.id)) return null;

      const messages = await tx.emailMessage.findMany({
        where: { workspaceId, mailboxAccountId: mailbox.id },
        select: { threadId: true },
      });
      const blockers: Record<string, number> = {};
      if (messages.length) blockers.messages = messages.length;
      const threadCount = new Set(
        messages
          .map((message) => message.threadId)
          .filter((threadId): threadId is string => !!threadId),
      ).size;
      if (threadCount) blockers.threads = threadCount;

      const agentCount = await tx.agent.count({
        where: {
          workspaceId,
          OR: [
            { mailboxAccountId: mailbox.id },
            { mailboxes: { some: { mailboxAccountId: mailbox.id } } },
          ],
        },
      });
      if (agentCount) blockers.agents = agentCount;

      const kitCount = await tx.agentSendKit.count({
        where: {
          workspaceId,
          fromAddress: { equals: mailbox.emailAddress, mode: 'insensitive' },
        },
      });
      if (kitCount) blockers.kits = kitCount;

      // This relation is RESTRICT rather than CASCADE in Prisma, so expose it
      // as a blocker before attempting the delete instead of returning a 500.
      const standingApprovalCount = await tx.standingApproval.count({
        where: { workspaceId, mailboxId: mailbox.id },
      });
      if (standingApprovalCount) blockers.standing_approvals = standingApprovalCount;

      if (Object.keys(blockers).length) {
        throw new ConflictException({
          message: 'Mailbox cannot be deleted while it is still referenced.',
          blockers,
        });
      }

      // EO-ADOPT-ENGINE-ACCOUNT-1 (L3): a held (half-adopted) row may name a
      // delegation grant on the engine. Take the grant back FIRST; when that
      // cannot be done the row stays, so a grant always has a row that names it.
      if (mailbox.adoptHoldReason) {
        // Same advisory lock as adoption transaction A, then the claim is read
        // again under it: a run that is working (claim younger than two minutes,
        // database clock, UTC both sides) means 409, never a delete under it.
        try {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${ADOPT_LOCK_TIMEOUT_MS}ms'`);
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`eo-adopt:${mailbox.emailAddress.toLowerCase()}`}, 0))`;
        } catch (err) {
          if (!/lock timeout|55P03/i.test(String((err as Error)?.message ?? err))) throw err;
          throw new ServiceUnavailableException(
            'Another adoption of this address is in progress. Try again.',
          );
        }
        const [claim] = await tx.$queryRaw<{ claim_s: number | null }[]>`
          SELECT EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC') - "adoptClaimedAt"))::float8 AS claim_s
            FROM "mailbox_accounts" WHERE "id" = ${mailbox.id}`;
        if (!claim) return null;
        if (claim.claim_s !== null && claim.claim_s * 1000 < ADOPT_INFLIGHT_MS) {
          throw new ConflictException('This adoption is still running. Try again in two minutes.');
        }
        const principal = this.admin.jmapPrincipal();
        if (principal) {
          let revoked = false;
          try {
            revoked =
              this.admin.isConfigured() &&
              (await this.admin.revokeJmapDelegation(mailbox.emailAddress, principal)).provisioned;
          } catch {
            revoked = false;
          }
          if (!revoked) {
            throw new ServiceUnavailableException(
              'The mail engine access for this mailbox could not be taken back, so the ' +
                'mailbox was not deleted. Try again later.',
            );
          }
        }
      }

      await tx.mailboxAccount.delete({ where: { id: mailbox.id } });
      return { id: mailbox.id, deleted: true as const };
    });
  }

  // ── view mapping ──────────────────────────────────────────────────────

  private async toViews(
    tx: WorkspaceTxClient,
    workspaceId: string,
    mailboxes: MailboxAccount[],
  ): Promise<MailboxView[]> {
    if (mailboxes.length === 0) return [];
    const grouped = await tx.agentMailbox.groupBy({
      by: ['mailboxAccountId'],
      where: { workspaceId, mailboxAccountId: { in: mailboxes.map((m) => m.id) } },
      _count: { _all: true },
    });
    const countById = new Map(grouped.map((g) => [g.mailboxAccountId, g._count._all]));
    return mailboxes.map((m) => this.toView(m, countById.get(m.id) ?? 0));
  }

  /** An ACTIVE OWNER/ADMIN; no membership (or no actor) fails closed (EO-CONN-2 R2-4). */
  private async assertMayChangeOwnership(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ucUid: string | null,
  ): Promise<void> {
    if (!ucUid) {
      throw new ForbiddenException('Only a workspace admin or owner may change mailbox ownership.');
    }
    const keys = new Set<string>([ucUid]);
    const actor = await tx.user.findFirst({
      where: { OR: [{ keycloakId: ucUid }, { id: ucUid }] },
      select: { id: true, keycloakId: true },
    });
    if (actor?.id) keys.add(actor.id);
    if (actor?.keycloakId) keys.add(actor.keycloakId);
    const canonicalKey = actor?.keycloakId ?? null;
    // Dual-row tiebreak (legacy User.id row + keycloakId row): the keycloakId
    // row is canonical and is tried first; the first row found decides alone,
    // so the admin check never rides on an arbitrary row.
    const ordered = [...new Set([canonicalKey ?? ucUid, ucUid, ...keys])];
    let membership: { role: WorkspaceRole; status: MembershipStatus } | null = null;
    for (const userKey of ordered) {
      membership = await tx.membership.findUnique({
        where: { userKey_workspaceId: { userKey, workspaceId } },
        select: { role: true, status: true },
      });
      if (membership) break;
    }
    if (
      !membership ||
      membership.status !== MembershipStatus.ACTIVE ||
      !roleAtLeast(membership.role, WorkspaceRole.ADMIN)
    ) {
      throw new ForbiddenException('Only a workspace admin or owner may change mailbox ownership.');
    }
  }

  /**
   * EO-ADOPT-ENGINE-ACCOUNT-1 (L2): the OWNER-only door for adopting an
   * EXISTING mail-engine login. Its sibling `assertMayChangeOwnership` above
   * admits an ACTIVE ADMIN or OWNER of this workspace (and no one else);
   * adoption is a change of custody, so it admits ONLY an ACTIVE member whose
   * role in THIS workspace is OWNER, read from the database (the canonical
   * keycloakId membership row first, then the other known keys — the
   * sibling's dual-row tiebreak), never from a token claim.
   *
   * Refused with the app's usual 403: an API-key or service caller (no user
   * key — no database read at all), an ADMIN or MEMBER, a suspended or
   * removed owner, an owner of ANOTHER workspace (the lookup is fenced to
   * this workspaceId), and a platform admin who holds no membership here.
   * A REAL refusal is the 403 above. A database FAILURE is not a refusal: it
   * answers 503 (fails closed, nothing proceeds), logs ONE line carrying the
   * error class and the workspace id only, and carries no detail in the answer.
   * The adoption door (adoptEngineAccount) runs it.
   */
  async assertWorkspaceOwner(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ucUid: string | null,
  ): Promise<void> {
    const refused = () =>
      new ForbiddenException('Only an active workspace owner may adopt a mail engine account.');
    if (!ucUid) throw refused();
    let membership: { role: WorkspaceRole; status: MembershipStatus } | null = null;
    try {
      const actor = await tx.user.findFirst({
        where: { OR: [{ keycloakId: ucUid }, { id: ucUid }] },
        select: { id: true, keycloakId: true },
      });
      const keys = new Set<string>([ucUid]);
      if (actor?.id) keys.add(actor.id);
      if (actor?.keycloakId) keys.add(actor.keycloakId);
      // Dual-row tiebreak (legacy User.id row + keycloakId row): the keycloakId
      // row is canonical and is tried first, so the owner check never rides on
      // an arbitrary row (the sibling's rule, kept in lockstep).
      const ordered = [...new Set([actor?.keycloakId ?? ucUid, ...keys])];
      membership = null;
      for (const userKey of ordered) {
        membership = await tx.membership.findUnique({
          where: { userKey_workspaceId: { userKey, workspaceId } },
          select: { role: true, status: true },
        });
        if (membership) break;
      }
    } catch (err) {
      throw this.adoptDbUnavailable(err, workspaceId);
    }
    if (
      !membership ||
      membership.status !== MembershipStatus.ACTIVE ||
      membership.role !== WorkspaceRole.OWNER
    ) {
      throw refused();
    }
  }

  /** One line, error class + workspace id only; the answer is a bare 503. */
  private adoptDbUnavailable(err: unknown, workspaceId: string): ServiceUnavailableException {
    const cls = err instanceof Error ? err.constructor.name : typeof err;
    this.logger.warn(`adopt: database unavailable (${cls}) workspace=${workspaceId}`);
    return new ServiceUnavailableException('The service is unavailable. Nothing was changed.');
  }

  /**
   * EO-ADOPT-ENGINE-ACCOUNT-1 (L3): adopt an EXISTING engine login after the
   * owner proves control of it. Order: switch, owner check, then
   *   A. ONE short transaction: lock the address, refuse if this install
   *      already holds a row for it (any workspace, active or not), PROVE
   *      possession (JMAP session as that login) and COMMIT the row REGISTERED,
   *      inactive, with hold reason "rotating". The proof is made inside the
   *      transaction that writes the row, so a proof made earlier, elsewhere,
   *      or for another workspace or address buys nothing.
   *   B. OUTSIDE any transaction: setPassword (our own fresh value), then the
   *      delegation grant.
   *   C. A second short transaction: PROVISIONED, active, audit "done".
   * A failure after the rotation can therefore never lose the password: the
   * committed row says this workspace proved control, and a repeat of the same
   * call from this workspace RESUMES (it may set the password again; it needs no
   * second proof, the old credential being dead). Another workspace, or a row
   * that is not REGISTERED/inactive/held, is refused with the neutral 409.
   *
   * Never calls ensureAccount (it would PUT a password, and its 409 stays).
   *
   * Lock note: the advisory lock is held only in transaction A, across ONE
   * engine call (the JMAP check), bounded by that client's own timeout. No lock
   * or transaction is held across setPassword or the grant.
   *
   * The credential, our password and the engine's answers never reach a log, an
   * error or an audit row.
   */
  async adoptEngineAccount(
    workspaceId: string,
    ucUid: string | null,
    input: { emailAddress: string; credential: string; inboundCursor?: string | null },
  ): Promise<MailboxView> {
    // The switch again, before ANY work (the route guard already answers 404).
    if (!adoptEngineAccountEnabled()) throw new NotFoundException();
    const address = input.emailAddress.trim().toLowerCase();
    this.assertValidAddress(address);
    const domain = this.canonicalDomainOf(address);
    const cursor = input.inboundCursor?.trim() || null;

    // 1. OWNER check (own transaction; a database failure is a 503, not a 403).
    try {
      await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
        this.assertWorkspaceOwner(tx, workspaceId, ucUid),
      );
    } catch (err) {
      if (err instanceof ForbiddenException) {
        // A real refusal leaves one audit row (the route's throttle bounds them).
        await this.recordAdoptRefusal(workspaceId, ucUid, address, 'not_owner');
      }
      if (err instanceof HttpException) throw err;
      throw this.adoptDbUnavailable(err, workspaceId);
    }
    if (!this.admin.isConfigured()) {
      throw new ServiceUnavailableException(
        'The mail engine is not available. Nothing was changed.',
      );
    }

    // 2. Audit: started (committed on its own, so a later rollback keeps it).
    try {
      await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
        this.recordAction(
          tx,
          workspaceId,
          AgentActionKind.PROVISION_REQUESTED,
          ucUid,
          `adopt-engine-account started address=${address}`,
        ),
      );
    } catch (err) {
      throw this.adoptDbUnavailable(err, workspaceId);
    }

    // 3. Transaction A: lock, held check, proof, REGISTERED row (committed).
    let claim: { rowId: string; runId: string; rotatedConfirmed: boolean };
    try {
      const policy = await this.policy.getEffectivePolicy(workspaceId, ucUid);
      claim = await this.prisma.withWorkspace(
        workspaceId,
        ucUid,
        (tx) =>
          this.adoptRegisterInTx(
            tx,
            workspaceId,
            ucUid,
            address,
            domain,
            input.credential,
            cursor,
            {
              cap: policy.maxMailboxesPerWorkspace,
            },
          ),
        { maxWait: 10_000, timeout: ADOPT_TX_TIMEOUT_MS },
      );
    } catch (err) {
      let thrown: unknown = err;
      let code = (err as { adoptCode?: string } | null)?.adoptCode ?? 'refused';
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        thrown = this.adoptNeutralConflict();
        code = 'address_held';
      } else if (!(err instanceof HttpException)) {
        thrown = this.adoptDbUnavailable(err, workspaceId);
        code = 'database_unavailable';
      }
      await this.recordAdoptRefusal(workspaceId, ucUid, address, code);
      throw thrown;
    }

    // 4. The engine calls, outside any transaction.
    return this.adoptFinish(
      workspaceId,
      ucUid,
      address,
      claim.rowId,
      claim.runId,
      claim.rotatedConfirmed,
    );
  }

  private async adoptFinish(
    workspaceId: string,
    ucUid: string | null,
    address: string,
    rowId: string,
    runId: string,
    rotatedConfirmed: boolean,
  ): Promise<MailboxView> {
    const own = { rowId, runId };
    // Re-check the claim directly before the password changes. One window stays
    // (design doc): a newer run may take over between this read and setPassword.
    const still = await this.adoptStillOwns(workspaceId, ucUid, own);
    if (still === 'lost') throw await this.adoptSuperseded(workspaceId, ucUid, address);
    if (still === 'unknown') {
      throw new ServiceUnavailableException('The service is unavailable. Nothing was changed.');
    }
    // ROTATE: our own fresh password; the value the person typed is dead.
    let rotated: { provisioned: boolean } | null = null;
    try {
      rotated = await this.admin.setPassword(address, randomBytes(32).toString('base64url'));
    } catch {
      rotated = null;
    }
    if (!rotated?.provisioned) {
      const owned = await this.adoptGuardedWrite(workspaceId, ucUid, own, {
        adoptHoldReason: 'rotate_unconfirmed',
        release: true,
      });
      if (owned === 'lost') throw await this.adoptSuperseded(workspaceId, ucUid, address);
      await this.recordAdoptRefusal(workspaceId, ucUid, address, 'rotate_failed');
      throw this.adoptRefuse(
        'rotate_failed',
        new ServiceUnavailableException({
          statusCode: 503,
          error: 'Service Unavailable',
          code: 'adopt_rotation_unconfirmed',
          state: 'REGISTERED',
          message:
            'The mail engine did not confirm the password change. The old credential may or ' +
            'may not still work. The mailbox is registered but NOT active. ' +
            (rotatedConfirmed
              ? 'An earlier run of this adoption did change the password: repeat the same ' +
                'request from an owner of this workspace within 24 hours; no credential is needed.'
              : 'To resume, repeat the same request from this workspace with the credential ' +
                'the source showed; if that is no longer accepted,' +
                MailboxAccountsService.ADOPT_START_OVER.replace(/^ D/, ' d')),
        }),
      );
    }

    // From here the password HAS changed. Record that FACT in its own column, by
    // a write guarded by the run id; nothing else ever sets or clears it.
    const rec = await this.adoptGuardedWrite(workspaceId, ucUid, own, {
      adoptHoldReason: 'rotated',
      rotated: true,
    });
    if (rec === 'lost') throw await this.adoptSuperseded(workspaceId, ucUid, address);
    if (rec === 'unknown') {
      // The gap that stays by nature: the password changed, the row still says
      // "not rotated" and the old credential is dead. Only a start-over helps.
      await this.recordAdoptRefusal(
        workspaceId,
        ucUid,
        address,
        'rotated_then_failed',
        'rotation_unrecorded',
      );
      throw this.adoptRefuse(
        'rotated_then_failed',
        new BadGatewayException({
          statusCode: 502,
          error: 'Bad Gateway',
          code: 'adopt_rotated_unrecorded',
          state: 'REGISTERED',
          reason: 'rotation_unrecorded',
          message:
            'The login was proven and its password WAS changed, to a new one that nobody holds, ' +
            'this install included, but the record of that change could not be saved. The ' +
            'one-time credential no longer works, so a repeat cannot succeed.' +
            MailboxAccountsService.ADOPT_START_OVER,
        }),
      );
    }
    // Every failure from here on is rotated_then_failed.
    const principal = this.admin.jmapPrincipal();
    let holdReason: string | null = null;
    let granted = false;
    if (!principal) holdReason = 'no_suite_principal';
    else {
      let g: { provisioned: boolean } | null = null;
      try {
        g = await this.admin.grantJmapDelegation(address, principal);
      } catch {
        g = null;
      }
      if (g?.provisioned) granted = true;
      else holdReason = 'delegation_grant_failed';
    }
    if (holdReason) {
      const owned = await this.adoptGuardedWrite(workspaceId, ucUid, own, {
        adoptHoldReason: holdReason,
        release: true,
      });
      if (owned === 'lost') throw await this.adoptSuperseded(workspaceId, ucUid, address);
      await this.recordAdoptRefusal(workspaceId, ucUid, address, 'rotated_then_failed', holdReason);
      throw this.adoptRotatedThenFailed(holdReason);
    }

    // Transaction C: PROVISIONED, guarded by id, REGISTERED and this run id.
    try {
      return await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
        const existingDefault = await tx.mailboxAccount.findFirst({
          where: { workspaceId, isDefault: true },
          select: { id: true },
        });
        const changed = await tx.mailboxAccount.updateMany({
          where: {
            id: rowId,
            provisionState: MailboxProvisionState.REGISTERED,
            adoptRunId: runId,
          },
          data: {
            provisionState: MailboxProvisionState.PROVISIONED,
            active: true,
            adoptHoldReason: null,
            adoptRunId: null,
            adoptClaimedAt: null,
            isDefault: !existingDefault,
          },
        });
        if (changed.count !== 1) throw new AdoptLostError();
        const done = await tx.mailboxAccount.findUniqueOrThrow({ where: { id: rowId } });
        await this.recordAction(
          tx,
          workspaceId,
          AgentActionKind.PROVISION_APPLIED,
          ucUid,
          `adopt-engine-account done address=${address}`,
        );
        return this.toViewOne(tx, done);
      });
    } catch (err) {
      // This run lost the row: it stops, writes nothing more and revokes nothing.
      if (err instanceof AdoptLostError) {
        throw await this.adoptLost(workspaceId, ucUid, address, granted);
      }
      // The row stays REGISTERED (the transaction rolled back to the committed
      // claim). First prove, by a guarded write, that this run still owns it;
      // only then take the grant back, so the engine holds no grant the row
      // does not name. When the revoke fails the row says the grant exists.
      const owned = await this.adoptGuardedWrite(workspaceId, ucUid, own, {
        adoptHoldReason: 'provision_update_failed',
      });
      if (owned === 'lost') throw await this.adoptLost(workspaceId, ucUid, address, granted);
      let finalReason = 'provision_update_failed';
      if (owned === 'owned' && granted && principal) {
        let revoked = false;
        try {
          revoked = (await this.admin.revokeJmapDelegation(address, principal)).provisioned;
        } catch {
          revoked = false;
        }
        if (!revoked) finalReason = 'delegation_granted';
        else granted = false;
      } else if (owned === 'unknown' && granted) {
        finalReason = 'delegation_granted';
      }
      const end = await this.adoptGuardedWrite(workspaceId, ucUid, own, {
        adoptHoldReason: finalReason,
        release: true,
      });
      if (end === 'lost') throw await this.adoptLost(workspaceId, ucUid, address, granted);
      await this.recordAdoptRefusal(
        workspaceId,
        ucUid,
        address,
        'rotated_then_failed',
        'provision_update_failed',
      );
      throw this.adoptRotatedThenFailed('provision_update_failed');
    }
  }

  private adoptRotatedThenFailed(reason: string): BadGatewayException {
    return this.adoptRefuse(
      'rotated_then_failed',
      new BadGatewayException({
        statusCode: 502,
        error: 'Bad Gateway',
        code: 'adopt_rotated_then_failed',
        state: 'REGISTERED',
        reason,
        message:
          'The login was proven and its password WAS changed, to a new one that nobody holds, ' +
          'this install included. The mailbox is reached through our delegated access; for a ' +
          'phone or mail program the owner makes an app password. A later step failed, so the ' +
          'mailbox is registered but NOT active. Repeat the same request from an owner of this ' +
          'workspace within 24 hours to finish; the credential you entered is not needed again.',
      }),
    );
  }

  /**
   * A run that lost the row. Under the address lock it looks whether ANY row for
   * the address still exists. None (the row was deleted under it): nobody else
   * can own the grant, so it takes its own grant back. Some row: that row's run
   * owns the grant now, so it revokes nothing. The lock is held across ONE
   * engine call (the client's own timeout) so a new adoption cannot grant in
   * between. Then the usual 409.
   */
  private async adoptLost(
    workspaceId: string,
    ucUid: string | null,
    address: string,
    granted: boolean,
  ): Promise<ConflictException> {
    const principal = this.admin.jmapPrincipal();
    if (granted && principal) {
      let orphan = false;
      try {
        await this.prisma.systemClient.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${ADOPT_LOCK_TIMEOUT_MS}ms'`);
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`eo-adopt:${address}`}, 0))`;
            const left = await tx.mailboxAccount.count({
              where: { emailAddress: { equals: address, mode: 'insensitive' } },
            });
            if (left > 0) return;
            // Read the ANSWER: three tries in all, then it is an orphan grant.
            let ok = false;
            for (let i = 0; i < 3 && !ok; i++) {
              try {
                ok = (await this.admin.revokeJmapDelegation(address, principal)).provisioned;
              } catch {
                ok = false;
              }
            }
            orphan = !ok;
          },
          { timeout: 45_000, maxWait: 5_000 },
        );
      } catch (err) {
        // Name what failed: the database (class only), never the engine's words.
        const cls = err instanceof Error ? err.constructor.name : typeof err;
        this.logger.warn(
          `adopt: database step of the lost run failed (${cls}) workspace=${workspaceId}`,
        );
      }
      if (orphan) {
        this.logger.error(
          `adopt: orphan grant, revoke failed after 3 tries ${MailboxAccountsService.addrDigest(address)} workspace=${workspaceId}`,
        );
        await this.recordAdoptRefusal(workspaceId, ucUid, address, 'orphan_grant_revoke_failed');
      }
    }
    return this.adoptSuperseded(workspaceId, ucUid, address);
  }

  /** The 409 of a run that lost the row to a newer run. Audited; nothing else is written. */
  private async adoptSuperseded(
    workspaceId: string,
    ucUid: string | null,
    address: string,
  ): Promise<ConflictException> {
    await this.recordAdoptRefusal(workspaceId, ucUid, address, 'run_superseded');
    return this.adoptRefuse(
      'run_superseded',
      new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'adopt_run_superseded',
        message:
          'A newer request took over this adoption, so this one stopped and wrote nothing ' +
          'more. Check the mailbox list; repeat the request only if it is still not active.',
      }),
    );
  }

  /**
   * One write of THIS run: matches only id + REGISTERED + this run id, so a run
   * that lost the row changes nothing. 'owned' = one row changed; 'lost' = zero
   * rows (another run owns it now); 'unknown' = the database failed (logged,
   * ownership could not be proven). `release` also ends the claim.
   */
  private async adoptGuardedWrite(
    workspaceId: string,
    ucUid: string | null,
    own: { rowId: string; runId: string },
    change: { adoptHoldReason: string; release?: boolean; rotated?: boolean },
  ): Promise<'owned' | 'lost' | 'unknown'> {
    try {
      const res = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
        tx.mailboxAccount.updateMany({
          where: {
            id: own.rowId,
            provisionState: MailboxProvisionState.REGISTERED,
            adoptRunId: own.runId,
          },
          data: {
            adoptHoldReason: change.adoptHoldReason,
            ...(change.rotated ? { adoptRotatedAt: new Date() } : {}),
            ...(change.release ? { adoptRunId: null, adoptClaimedAt: null } : {}),
          },
        }),
      );
      return res.count === 1 ? 'owned' : 'lost';
    } catch (err) {
      this.adoptDbUnavailable(err, workspaceId);
      return 'unknown';
    }
  }

  /** Read-only: does this run still own the claim? ('unknown' = database failed, logged). */
  private async adoptStillOwns(
    workspaceId: string,
    ucUid: string | null,
    own: { rowId: string; runId: string },
  ): Promise<'owned' | 'lost' | 'unknown'> {
    try {
      const n = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
        tx.mailboxAccount.count({
          where: {
            id: own.rowId,
            provisionState: MailboxProvisionState.REGISTERED,
            adoptRunId: own.runId,
          },
        }),
      );
      return n === 1 ? 'owned' : 'lost';
    } catch (err) {
      this.adoptDbUnavailable(err, workspaceId);
      return 'unknown';
    }
  }

  /** Same digest as the engine client's log lines: matches a line to a mailbox, names nobody. */
  private static addrDigest(address: string): string {
    return `addr#${createHash('sha256').update(address.trim().toLowerCase()).digest('hex').slice(0, 10)}`;
  }

  private adoptNeutralConflict(): ConflictException {
    return Object.assign(new ConflictException('That address cannot be adopted here.'), {
      adoptCode: 'address_held',
    });
  }

  private adoptRefuse<E extends HttpException>(code: string, e: E): E {
    return Object.assign(e, { adoptCode: code });
  }

  private async recordAdoptRefusal(
    workspaceId: string,
    ucUid: string | null,
    address: string,
    code: string,
    detail?: string,
  ): Promise<void> {
    try {
      await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
        this.recordAction(
          tx,
          workspaceId,
          AgentActionKind.PROVISION_FAILED,
          ucUid,
          `adopt-engine-account refused reason=${code}${detail ? ` detail=${detail}` : ''} address=${address}`,
        ),
      );
    } catch (err) {
      this.adoptDbUnavailable(err, workspaceId);
    }
  }

  // Starts with a space: every use appends it right after text that does not
  // end in a space, so the join always has exactly one space.
  private static readonly ADOPT_START_OVER =
    ' Delete this mailbox, release it again on the source, then adopt again with the new ' +
    'one-time credential.';

  private async adoptRegisterInTx(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ucUid: string | null,
    address: string,
    domain: string,
    credential: string,
    cursor: string | null,
    opts: { cap: number | null | undefined },
  ): Promise<{ rowId: string; runId: string; rotatedConfirmed: boolean }> {
    // Lock: one adoption per address at a time, across every workspace.
    try {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${ADOPT_LOCK_TIMEOUT_MS}ms'`);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`eo-adopt:${address}`}, 0))`;
    } catch (err) {
      if (!/lock timeout|55P03/i.test(String((err as Error)?.message ?? err))) throw err;
      throw this.adoptRefuse(
        'lock_timeout',
        new ServiceUnavailableException(
          'Another adoption of this address is in progress. Try again.',
        ),
      );
    }

    // Refuse when this install already holds a row for the address: any
    // workspace, active or not, one neutral answer (system client: RLS would
    // hide another workspace's row from the tenant client). The ONE exception
    // is this workspace's own half-finished adoption: the only row of that
    // address, REGISTERED, inactive, with a known hold code (RESUME).
    const rows = await this.prisma.systemClient.mailboxAccount.findMany({
      where: { emailAddress: { equals: address, mode: 'insensitive' } },
      select: {
        id: true,
        workspaceId: true,
        provisionState: true,
        active: true,
        adoptHoldReason: true,
        adoptRotatedAt: true,
      },
    });
    // The suite's own principal is never adoptable (the grant would name itself).
    const principalNow = this.admin.jmapPrincipal();
    if (principalNow && principalNow.trim().toLowerCase() === address.toLowerCase()) {
      throw this.adoptNeutralConflict();
    }
    const held = rows.length === 1 ? rows[0] : null;
    // A held row is any REGISTERED, inactive row of THIS workspace that carries a
    // hold description. The code is a text for people; it decides nothing.
    const resumable =
      !!held &&
      held.workspaceId === workspaceId &&
      held.provisionState === MailboxProvisionState.REGISTERED &&
      !held.active &&
      !!held.adoptHoldReason;
    if (rows.length > 0 && !resumable) throw this.adoptNeutralConflict();

    let needsProof = true;
    if (resumable && held) {
      // The DATABASE clock judges both the age of the row and of the claim. The
      // columns are TIMESTAMP(3) WITHOUT a zone. "createdAt" is filled by Prisma's
      // @default(now()), which the Prisma engine writes in UTC; "adoptClaimedAt" is
      // written below as now() AT TIME ZONE 'UTC'. So the difference is taken in
      // UTC on both sides: bare now() would be turned into the SESSION zone and be
      // off by its offset.
      const [age] = await this.prisma.systemClient.$queryRaw<
        { row_s: number; claim_s: number | null }[]
      >`SELECT EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC') - "createdAt"))::float8 AS row_s,
               EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC') - "adoptClaimedAt"))::float8 AS claim_s
          FROM "mailbox_accounts" WHERE "id" = ${held.id}`;
      if (!age) throw this.adoptNeutralConflict();
      if (age.claim_s !== null && age.claim_s * 1000 < ADOPT_INFLIGHT_MS) {
        throw this.adoptRefuse(
          'adopt_in_progress',
          new ConflictException('This adoption is still running. Try again in two minutes.'),
        );
      }
      if (age.row_s * 1000 > ADOPT_RESUME_WINDOW_MS) {
        throw this.adoptRefuse(
          'held_expired',
          new ConflictException(
            `That address cannot be adopted here.${MailboxAccountsService.ADOPT_START_OVER}`,
          ),
        );
      }
      // The ONE fact that decides: did a confirmed setPassword ever happen?
      needsProof = held.adoptRotatedAt === null;
    }

    const binding = await tx.mailDomain.findFirst({
      where: { workspaceId, domain, verified: true },
      select: { id: true },
    });
    if (!binding) {
      throw this.adoptRefuse(
        'domain_not_bound',
        new ForbiddenException(
          `Mail domain "${domain}" is not bound and verified for this workspace.`,
        ),
      );
    }

    if (!held) {
      try {
        await assertUnderWorkspaceCap(tx, 'mailbox', workspaceId, opts.cap, () =>
          tx.mailboxAccount.count({ where: { workspaceId } }),
        );
      } catch (err) {
        throw this.adoptRefuse('workspace_cap', err as HttpException);
      }
    }

    // PROVE possession as that login (a fresh row, or a held row whose
    // rotation is unconfirmed). Nothing is written or changed before this.
    if (needsProof) {
      const proof = await this.admin.verifyLogin(address, credential);
      if (proof === 'invalid') {
        throw this.adoptRefuse(
          'bad_credential',
          new ForbiddenException(
            `That credential was not accepted for this address.${held ? MailboxAccountsService.ADOPT_START_OVER : ''}`,
          ),
        );
      }
      if (proof === 'unavailable') {
        throw this.adoptRefuse(
          'engine_unavailable',
          new ServiceUnavailableException(
            'The mail engine could not be reached. Nothing was changed.',
          ),
        );
      }
    }

    const runId = randomUUID();
    let rowId: string;
    if (held) {
      rowId = held.id;
    } else {
      // REGISTER (committed with this transaction, BEFORE any password changes):
      // inactive, so never polled; the hold reason says the rotation is next.
      const owner = ucUid
        ? await tx.user.findFirst({
            where: { OR: [{ keycloakId: ucUid }, { id: ucUid }] },
            select: { id: true, keycloakId: true },
          })
        : null;
      const row = await tx.mailboxAccount.create({
        data: {
          workspaceId,
          emailAddress: address,
          ownerKind: MailboxOwnerKind.HUMAN,
          ownerKey: owner?.keycloakId ?? owner?.id ?? ucUid,
          kind: 'human',
          postmarkLane: false,
          isDefault: false,
          active: false,
          inboundCursor: cursor,
          provisionState: MailboxProvisionState.REGISTERED,
          adoptHoldReason: 'rotating',
        },
      });
      rowId = row.id;
    }
    // CLAIM (first run and resume alike), the database clock, still under the lock.
    const claimed = await tx.$executeRaw`
      UPDATE "mailbox_accounts"
         SET "adoptHoldReason" = 'rotating', "adoptRunId" = ${runId},
             "adoptClaimedAt" = (now() AT TIME ZONE 'UTC')
       WHERE "id" = ${rowId} AND "provisionState" = 'REGISTERED' AND "active" = false`;
    if (claimed !== 1) {
      throw this.adoptRefuse(
        'run_superseded',
        new ConflictException('This adoption could not be claimed. Try again.'),
      );
    }
    return { rowId, runId, rotatedConfirmed: !!held && held.adoptRotatedAt !== null };
  }

  /** Every key a user is known by: the given key, User.id and keycloakId. */
  private async userKeysOf(tx: WorkspaceTxClient, key: string): Promise<Set<string>> {
    const keys = new Set<string>([key]);
    const user = await tx.user.findFirst({
      where: { OR: [{ keycloakId: key }, { id: key }] },
      select: { id: true, keycloakId: true },
    });
    if (user?.id) keys.add(user.id);
    if (user?.keycloakId) keys.add(user.keycloakId);
    return keys;
  }

  /**
   * EO171-R4-2 / EO171-R5-1 / EO171-R5-4: the manage-only rule. A mailbox the
   * ACTOR manages but does not use (an OWNER/ADMIN on a coworker's HUMAN
   * mailbox) takes only `active` and `ownerKey`; the new owner must be an
   * ACTIVE member of the workspace (trimmed, matched exactly like the scope
   * match) and never one of the actor's own keys; no ownerKind change.
   *
   * On an approval replay the actor is the REQUESTER: the rule is judged on
   * the requester's use of the mailbox, and "own keys" covers both the
   * requester and the approver, so neither takes the mailbox over. Returns the
   * patch with `ownerKey` normalised.
   */
  private async guardManagePatch(
    tx: WorkspaceTxClient,
    workspaceId: string,
    ucUid: string | null,
    callerScope: Awaited<ReturnType<typeof resolveMailboxScope>>,
    existing: MailboxAccount,
    patch: UpdateMailboxInput,
    opts: UpdateMailboxOptions,
  ): Promise<UpdateMailboxInput> {
    const requester = opts.requestedByUcUid?.trim() || null;
    const viaApproval = !!requester && requester !== ucUid;
    let judged = callerScope;
    if (viaApproval) {
      const requesterScope = await resolveMailboxScope(tx, workspaceId, requester);
      if (requesterScope.governed) {
        // A requester who may no longer manage the mailbox (demoted, removed
        // from the workspace) gets nothing applied on their behalf.
        if (!mayManageMailbox(requesterScope, existing.id)) {
          throw new ForbiddenException('The requester may no longer manage this mailbox.');
        }
        judged = requesterScope;
      }
    }
    const manageOnly = judged.governed && !judged.ids.includes(existing.id);
    if (!manageOnly) return patch;

    const allowed = new Set(['active', 'ownerKey']);
    const refused = (Object.keys(patch) as Array<keyof UpdateMailboxInput>).filter(
      (field) => patch[field] !== undefined && !allowed.has(field),
    );
    if (refused.length) {
      throw new ForbiddenException(
        `On a mailbox you manage but do not use, only active and owner_key may change (refused: ${refused.join(', ')}).`,
      );
    }
    if (patch.ownerKey === undefined) return patch;

    const ownerKey = typeof patch.ownerKey === 'string' ? patch.ownerKey.trim() : '';
    if (!ownerKey) {
      throw new BadRequestException(
        'owner_key must name an ACTIVE member of this workspace on a mailbox you manage.',
      );
    }
    const targetKeys = await this.userKeysOf(tx, ownerKey);
    const member = await tx.membership.findFirst({
      where: { workspaceId, status: MembershipStatus.ACTIVE, userKey: { in: [...targetKeys] } },
      select: { userKey: true },
    });
    if (!member) {
      throw new BadRequestException(
        'owner_key must name an ACTIVE member of this workspace on a mailbox you manage.',
      );
    }
    const own = new Set<string>(callerScope.memberKeys ?? []);
    for (const actorKey of [ucUid, requester]) {
      if (!actorKey) continue;
      for (const key of await this.userKeysOf(tx, actorKey)) own.add(key);
    }
    if ([...targetKeys].some((key) => own.has(key))) {
      throw new ForbiddenException('You may not reassign a mailbox you manage to yourself.');
    }
    return { ...patch, ownerKey };
  }

  /**
   * EO171-R5-1 / EO171-R5-3: run the manage-only rule at FILING time (an
   * approval-gated edit is refused before a request exists) and describe the
   * patch for the approver ("owner_key -> Greta Example <greta@example.com>").
   */
  async prepareMailboxPatch(
    workspaceId: string,
    ucUid: string | null,
    id: string,
    patch: UpdateMailboxInput,
  ): Promise<{ patch: UpdateMailboxInput; summary: string } | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const scope = await resolveMailboxScope(tx, workspaceId, ucUid);
      const existing = await tx.mailboxAccount.findFirst({ where: { id, workspaceId } });
      if (!existing) return null;
      if (!mayManageMailbox(scope, existing.id)) {
        if (scope.patScoped) throw new MailboxOutOfScopeException();
        return null;
      }
      const checked = await this.guardManagePatch(
        tx,
        workspaceId,
        ucUid,
        scope,
        existing,
        patch,
        {},
      );
      const parts: string[] = [];
      if (checked.displayName !== undefined)
        parts.push(`display_name -> ${checked.displayName ?? '(none)'}`);
      if (checked.ownerKind !== undefined) parts.push(`owner_kind -> ${checked.ownerKind}`);
      if (checked.ownerKey !== undefined) {
        parts.push(`owner_key -> ${await this.describeOwner(tx, checked.ownerKey)}`);
      }
      if (checked.postmarkLane !== undefined)
        parts.push(`postmark_lane -> ${checked.postmarkLane}`);
      if (checked.active !== undefined) parts.push(`active -> ${checked.active}`);
      if (checked.isDefault !== undefined) parts.push(`is_default -> ${checked.isDefault}`);
      const summary = `Update mailbox ${existing.emailAddress}${parts.length ? `: ${parts.join('; ')}` : ''}`;
      return { patch: checked, summary };
    });
  }

  /** "Greta Example <greta@example.com>" for a member key, else the key itself. */
  private async describeOwner(tx: WorkspaceTxClient, key: string | null): Promise<string> {
    if (!key) return '(none)';
    const user = await tx.user.findFirst({
      where: { OR: [{ keycloakId: key }, { id: key }] },
      select: { email: true, firstName: true, lastName: true },
    });
    if (!user) return key;
    const name = `${user.firstName} ${user.lastName}`.trim();
    return name ? `${name} <${user.email}>` : user.email;
  }

  private async toViewOne(tx: WorkspaceTxClient, mailbox: MailboxAccount): Promise<MailboxView> {
    const agentCount = await tx.agentMailbox.count({
      where: { workspaceId: mailbox.workspaceId, mailboxAccountId: mailbox.id },
    });
    return this.toView(mailbox, agentCount);
  }

  private toView(m: MailboxAccount, agentCount: number): MailboxView {
    return {
      id: m.id,
      email_address: m.emailAddress,
      display_name: m.displayName,
      owner_kind: m.ownerKind,
      owner_key: m.ownerKey,
      kind: m.kind,
      provider: m.provider,
      provision_state: m.provisionState,
      is_default: m.isDefault,
      postmark_lane: m.postmarkLane,
      active: m.active,
      agent_count: agentCount,
      created_at: m.createdAt?.toISOString() ?? null,
      updated_at: m.updatedAt?.toISOString() ?? null,
    };
  }

  private assertOwnHumanMailbox(mb: MailboxAccount, ucUid: string | null): void {
    if (!ucUid || mb.ownerKind !== MailboxOwnerKind.HUMAN || mb.ownerKey !== ucUid) {
      throw new ForbiddenException('Mailbox is not owned by the current user.');
    }
    const provider = (mb.provider ?? 'stalwart').toLowerCase();
    if (provider !== 'stalwart' && provider !== 'james') {
      throw new BadRequestException('Device setup is only available for hosted mailboxes.');
    }
  }

  private generateAppPassword(): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    const bytes = randomBytes(24);
    const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]);
    return `${chars.slice(0, 6).join('')}-${chars.slice(6, 12).join('')}-${chars.slice(12, 18).join('')}-${chars.slice(18, 24).join('')}`;
  }

  private async recordAction(
    tx: WorkspaceTxClient,
    workspaceId: string,
    kind: AgentActionKind,
    actorUcUid: string | null,
    detail: string | null,
  ): Promise<void> {
    await tx.agentActionEvent.create({ data: { workspaceId, kind, actorUcUid, detail } });
  }

  /** Guard: a mailbox address must be valid-ish (cheap; the engine validates for real). */
  assertValidAddress(emailAddress: string): void {
    this.assertCleanText('email_address', emailAddress);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddress)) {
      throw new BadRequestException('email_address must be a valid email address.');
    }
  }

  /**
   * EO-CONN-2: reject control characters and lone surrogates (Postgres refuses NUL
   * and invalid UTF-8 in text, which used to surface as a 500) before any DB write
   * or audit. The one validator every owner/address input shares.
   */
  assertCleanText(field: string, value: string | null | undefined): void {
    const bad =
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    if (value && bad.test(value)) {
      throw new BadRequestException(`${field} contains invalid characters.`);
    }
  }
}
