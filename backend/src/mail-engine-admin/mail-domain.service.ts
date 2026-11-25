import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { AgentActionKind, MailDomain, Prisma, WorkspaceRole } from '@prisma/client';
import { randomBytes } from 'crypto';
import { promises as dns } from 'node:dns';
import { domainToASCII } from 'url';
import { BUSINESS_TIME_ZONE } from '../common/business-time';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';

export const MAIL_DOMAIN_DNS_RESOLVER = Symbol('MAIL_DOMAIN_DNS_RESOLVER');

export interface MailDomainDnsResolver {
  resolveTxt(hostname: string): Promise<string[][]>;
}

export interface MailDomainVerificationChallenge {
  recordName: string;
  recordType: 'TXT';
  recordValue: string;
}

export interface MailDomainVerificationView {
  id: string;
  domain: string;
  verified: boolean;
  verificationRequestedAt: string | null;
  verifiedAt: string | null;
  lastVerificationCheckAt: string | null;
  lastVerificationError: string | null;
  recordName: string | null;
  recordType: 'TXT' | null;
  recordValue: string | null;
}

/** AUD-EO-6: an unverified domain claim stops blocking other workspaces after this. */
export const DEFAULT_UNVERIFIED_DOMAIN_TTL_HOURS = 72;
const verificationDnsResolver: MailDomainDnsResolver = {
  resolveTxt: (hostname) => dns.resolveTxt(hostname),
};

@Injectable()
export class MailDomainService {
  private readonly logger = new Logger(MailDomainService.name);
  private verificationSweepRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(MAIL_DOMAIN_DNS_RESOLVER)
    private readonly resolver: MailDomainDnsResolver = verificationDnsResolver,
  ) {}

  /**
   * Claim a canonical domain for a workspace. The insert is globally unique;
   * on a uniqueness failure, the follow-up lookup remains workspace-scoped so
   * the competing tenant's row is never read or disclosed.
   *
   * AUD-EO-6: an UNVERIFIED claim held by another workspace for longer than
   * the unverified-claim TTL (no TXT proof, no mailbox on it) is released and
   * the insert retried once, so a squatter cannot block the real owner. A
   * verified claim, or a fresh unverified one, still refuses with 409.
   */
  async bindDomain(
    workspaceId: string,
    ucUid: string | null,
    domain: string,
    now = new Date(),
  ): Promise<MailDomain> {
    const canonical = this.canonicalDomain(domain);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
          tx.mailDomain.create({ data: { workspaceId, domain: canonical } }),
        );
      } catch (error) {
        if (!this.isDomainUniqueConflict(error)) throw error;
      }

      const owned = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
        tx.mailDomain.findFirst({ where: { workspaceId, domain: canonical } }),
      );
      if (owned) return owned;
      if (attempt > 0 || !(await this.releaseStaleUnverifiedClaim(workspaceId, canonical, now))) {
        break;
      }
    }

    throw new ConflictException(
      `Mail domain "${canonical}" is already bound to another workspace.`,
    );
  }

  /** Hours an unverified claim may block other workspaces (AUD-EO-6). */
  unverifiedClaimTtlHours(): number {
    const raw = Number(process.env.EMAIL_OPS_UNVERIFIED_DOMAIN_TTL_HOURS);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_UNVERIFIED_DOMAIN_TTL_HOURS;
  }

  /**
   * Delete ANOTHER workspace's claim on `canonical` only when it is still
   * unverified, older than the TTL, and no mailbox of that workspace uses the
   * domain. The delete is conditional on those columns, so a claim verified
   * in between is never removed. Returns true when a row was released.
   */
  private async releaseStaleUnverifiedClaim(
    requesterWorkspaceId: string,
    canonical: string,
    now: Date,
  ): Promise<boolean> {
    const system = this.prisma.systemClient;
    const cutoff = new Date(now.getTime() - this.unverifiedClaimTtlHours() * 3_600_000);
    const stale = await system.mailDomain.findFirst({
      where: {
        domain: canonical,
        verified: false,
        createdAt: { lt: cutoff },
        workspaceId: { not: requesterWorkspaceId },
      },
      select: { id: true, workspaceId: true },
    });
    if (!stale) return false;
    const mailboxes = await system.mailboxAccount.count({
      where: {
        workspaceId: stale.workspaceId,
        emailAddress: { endsWith: `@${canonical}`, mode: 'insensitive' },
      },
    });
    if (mailboxes > 0) return false;
    const released = await system.mailDomain.deleteMany({
      where: { id: stale.id, verified: false, createdAt: { lt: cutoff } },
    });
    if (released.count > 0) {
      this.logger.warn(
        `Released stale unverified claim on ${canonical} (workspace ${stale.workspaceId})`,
      );
    }
    return released.count > 0;
  }

  /** List only this workspace's domain bindings. */
  async listDomains(workspaceId: string, ucUid: string | null): Promise<MailDomain[]> {
    return this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.mailDomain.findMany({
        where: { workspaceId },
        orderBy: { domain: 'asc' },
      }),
    );
  }

  /** List the workspace's domains with the public verification state. */
  async listDomainVerification(
    workspaceId: string,
    ucUid: string | null,
  ): Promise<MailDomainVerificationView[]> {
    const rows = await this.listDomains(workspaceId, ucUid);
    return rows.map((row) => this.verificationView(row));
  }

  /** Fetch one domain without disclosing a row from another workspace. */
  async getDomain(workspaceId: string, ucUid: string | null, id: string): Promise<MailDomain> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const row = await tx.mailDomain.findFirst({ where: { id, workspaceId } });
      if (!row) throw new NotFoundException('Mail domain not found in this workspace.');
      return row;
    });
  }

  /** Fetch the public verification projection for one workspace domain. */
  async getDomainVerification(
    workspaceId: string,
    ucUid: string | null,
    id: string,
  ): Promise<MailDomainVerificationView> {
    return this.verificationView(await this.getDomain(workspaceId, ucUid, id));
  }

  /** Start or rotate the DNS challenge. Only ADMIN and OWNER may mutate it. */
  async requestVerification(
    workspaceId: string,
    ucUid: string | null,
    role: WorkspaceRole,
    id: string,
  ): Promise<MailDomainVerificationChallenge> {
    this.assertVerificationRole(role);
    const token = randomBytes(32).toString('hex');
    const now = new Date();

    const row = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const existing = await tx.mailDomain.findFirst({ where: { id, workspaceId } });
      if (!existing) throw new NotFoundException('Mail domain not found in this workspace.');
      const updated = await tx.mailDomain.update({
        where: { id: existing.id },
        data: {
          verificationToken: token,
          verificationRequestedAt: now,
          lastVerificationError: null,
        },
      });
      await tx.agentActionEvent.create({
        data: {
          workspaceId,
          kind: AgentActionKind.MAIL_DOMAIN_VERIFICATION_REQUESTED,
          actorUcUid: ucUid,
          detail: `TXT verification challenge requested for ${updated.domain}`,
        },
      });
      return updated;
    });

    const challenge = this.challengeFor(row);
    if (!challenge) throw new Error('Mail domain verification challenge was not persisted.');
    return challenge;
  }

  /** Resolve the DNS challenge and update the durable verification state. */
  async checkVerification(
    workspaceId: string,
    ucUid: string | null,
    role: WorkspaceRole,
    id: string,
    now = new Date(),
  ): Promise<MailDomainVerificationView> {
    this.assertVerificationRole(role);
    return this.checkVerificationRecord(workspaceId, ucUid, id, now);
  }

  /** Daily system sweep. A failed re-check records an error but never un-verifies. */
  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT, { timeZone: BUSINESS_TIME_ZONE })
  async scheduledVerificationSweep(): Promise<void> {
    if (this.verificationSweepRunning) return;
    this.verificationSweepRunning = true;
    try {
      const checked = await this.runVerificationSweep();
      if (checked > 0) this.logger.log(`mail-domain verification sweep: checked=${checked}`);
    } catch (error) {
      this.logger.warn(`mail-domain verification sweep failed: ${this.rawError(error)}`);
    } finally {
      this.verificationSweepRunning = false;
    }
  }

  /** One deterministic sweep pass, exposed for scheduler tests. */
  async runVerificationSweep(now = new Date()): Promise<number> {
    const rows = await this.prisma.systemClient.mailDomain.findMany({
      where: { verified: true },
      select: { id: true, workspaceId: true },
      take: 500,
    });
    let checked = 0;
    for (const row of rows) {
      try {
        await this.checkVerificationRecord(row.workspaceId, 'mail-domain-scheduler', row.id, now);
        checked += 1;
      } catch (error) {
        this.logger.warn(
          `mail-domain verification re-check failed for domain=${row.id}: ${this.rawError(error)}`,
        );
      }
    }
    return checked;
  }

  /** Fail closed unless the domain is visibly bound inside this workspace. */
  async assertWorkspaceOwnsDomain(
    workspaceId: string,
    ucUid: string | null,
    domain: string,
  ): Promise<MailDomain> {
    const canonical = this.canonicalDomain(domain);
    const owned = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.mailDomain.findFirst({ where: { workspaceId, domain: canonical } }),
    );
    if (!owned) {
      throw new ForbiddenException(`Mail domain "${canonical}" is not bound to this workspace.`);
    }
    return owned;
  }

  /** Fail before engine teardown when a mailbox still claims this domain. */
  async assertDomainUnused(
    workspaceId: string,
    ucUid: string | null,
    id: string,
  ): Promise<MailDomain> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const row = await tx.mailDomain.findFirst({ where: { id, workspaceId } });
      if (!row) throw new NotFoundException('Mail domain not found in this workspace.');
      const mailboxCount = await this.mailboxCountForDomain(tx, workspaceId, row.domain);
      if (mailboxCount) {
        throw new ConflictException({
          message: 'Mail domain cannot be removed while mailbox accounts use it.',
          blockers: { mailboxes: mailboxCount },
        });
      }
      return row;
    });
  }

  /** Delete the claim after the engine has confirmed the domain was removed. */
  async deleteDomainClaim(
    workspaceId: string,
    ucUid: string | null,
    id: string,
  ): Promise<MailDomain> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const row = await tx.mailDomain.findFirst({ where: { id, workspaceId } });
      if (!row) throw new NotFoundException('Mail domain not found in this workspace.');
      const mailboxCount = await this.mailboxCountForDomain(tx, workspaceId, row.domain);
      if (mailboxCount) {
        throw new ConflictException({
          message: 'Mail domain cannot be removed while mailbox accounts use it.',
          blockers: { mailboxes: mailboxCount },
        });
      }
      return tx.mailDomain.delete({ where: { id: row.id } });
    });
  }

  /** Extract and canonicalize the domain portion of a mailbox address. */
  domainOf(address: string): string {
    const value = address.trim();
    const at = value.lastIndexOf('@');
    if (at <= 0 || at === value.length - 1) {
      throw new BadRequestException(`Invalid mailbox address "${address}".`);
    }
    return this.canonicalDomain(value.slice(at + 1));
  }

  /** DNS-equivalent spellings must resolve to one binding key. */
  canonicalDomain(domain: string): string {
    const input = domain.trim().replace(/\.+$/, '').toLowerCase();
    const canonical = domainToASCII(input).toLowerCase();
    const labels = canonical.split('.');
    const validLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    if (!canonical || canonical.length > 253 || labels.some((label) => !validLabel.test(label))) {
      throw new BadRequestException(`Invalid mail domain "${domain}".`);
    }
    return canonical;
  }

  /** Convert a Prisma row to the REST/MCP verification view without exposing the raw token. */
  verificationView(row: MailDomain): MailDomainVerificationView {
    const challenge = this.challengeFor(row);
    return {
      id: row.id,
      domain: row.domain,
      verified: row.verified,
      verificationRequestedAt: row.verificationRequestedAt?.toISOString() ?? null,
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      lastVerificationCheckAt: row.lastVerificationCheckAt?.toISOString() ?? null,
      lastVerificationError: row.lastVerificationError ?? null,
      recordName: challenge?.recordName ?? null,
      recordType: challenge?.recordType ?? null,
      recordValue: challenge?.recordValue ?? null,
    };
  }

  private async checkVerificationRecord(
    workspaceId: string,
    ucUid: string | null,
    id: string,
    now: Date,
  ): Promise<MailDomainVerificationView> {
    const row = await this.getDomain(workspaceId, ucUid, id);
    const recordName = this.recordName(row.domain);
    let matched = false;
    let error: string | null = null;

    if (!row.verificationToken) {
      error = 'No verification challenge has been requested.';
    } else {
      try {
        const records = await this.resolver.resolveTxt(recordName);
        const expected = `emailops-verify=${row.verificationToken}`;
        matched = records.some((record) => record.join('') === expected);
        if (!matched) {
          error = `TXT record ${recordName} did not contain the expected verification value.`;
        }
      } catch (dnsError) {
        // The stored (and API-visible) value is the fixed text; the log keeps
        // the resolver's own message for operators.
        this.logger.warn(
          `mail-domain TXT lookup failed for ${recordName}: ${this.rawError(dnsError)}`,
        );
        error = this.safeError(dnsError);
      }
    }

    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const updated = await tx.mailDomain.update({
        where: { id: row.id },
        data: {
          // A failed manual or scheduled re-check never revokes an existing
          // verification. A human must decide whether to change that state.
          verified: matched ? true : row.verified,
          verifiedAt: matched ? (row.verifiedAt ?? now) : row.verifiedAt,
          lastVerificationCheckAt: now,
          lastVerificationError: error,
        },
      });
      await tx.agentActionEvent.create({
        data: {
          workspaceId,
          kind: matched
            ? AgentActionKind.MAIL_DOMAIN_VERIFIED
            : AgentActionKind.MAIL_DOMAIN_VERIFICATION_FAILED,
          actorUcUid: ucUid,
          detail: matched
            ? `TXT verification matched for ${updated.domain}`
            : `TXT verification failed for ${updated.domain}: ${error}`,
        },
      });
      return this.verificationView(updated);
    });
  }

  private challengeFor(
    row: Pick<MailDomain, 'domain' | 'verificationToken'>,
  ): MailDomainVerificationChallenge | null {
    if (!row.verificationToken) return null;
    return {
      recordName: this.recordName(row.domain),
      recordType: 'TXT',
      recordValue: `emailops-verify=${row.verificationToken}`,
    };
  }

  private recordName(domain: string): string {
    return `_emailops-verify.${domain}`;
  }

  private async mailboxCountForDomain(
    tx: WorkspaceTxClient,
    workspaceId: string,
    domain: string,
  ): Promise<number> {
    return tx.mailboxAccount.count({
      where: {
        workspaceId,
        emailAddress: { endsWith: `@${domain}`, mode: 'insensitive' },
      },
    });
  }

  private assertVerificationRole(role: WorkspaceRole): void {
    if (role !== WorkspaceRole.ADMIN && role !== WorkspaceRole.OWNER) {
      throw new ForbiddenException(
        'Mail domain verification requires workspace ADMIN or OWNER role.',
      );
    }
  }

  /** The full error text, for the log only (never stored or returned). */
  private rawError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private safeError(error: unknown): string {
    // A resolver error may carry the internal resolver's diagnostic (server
    // name, retry path). Truncation is not sanitization: collapse every DNS
    // failure to the fixed category text; the full error stays in the log at
    // the call site. The value is otherwise unused by the callers.
    void error;
    return 'DNS lookup failed.';
  }

  private isDomainUniqueConflict(error: unknown): boolean {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
      return false;
    }
    const target = error.meta?.target;
    return !Array.isArray(target) || target.includes('domain');
  }
}
