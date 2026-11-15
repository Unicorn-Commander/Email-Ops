import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, Prisma, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CalendarBridgeClient, CalendarBridgeError } from '../calendar/calendar-bridge.client';
import { tenancyEnabled } from '../common/workspace/feature-flags';
import { KeycloakBrokerService } from '../auth/keycloak-broker.service';

/** What one removal revokes, by credential kind. Counts only, never secrets. */
export interface RevocationPlan {
  /** Per-user broker session: removal affects access from every workspace. */
  refresh_token: number;
  /** Calendar device keys this person created in this workspace (bound). */
  calendar_device_keys: number;
  /** Remembered approval sessions of this person in this workspace (bound). */
  approval_sessions: number;
  /**
   * Personal access tokens (not bound to one workspace). Revoked only when no
   * other active membership remains, or when this app does not enforce
   * membership; otherwise the membership check refuses them here at request time.
   */
  personal_access_tokens: number;
}

export interface MemberRemovalResult {
  /**
   * False when the subject had no membership row here. Their credentials in
   * this workspace are still revoked when the person exists; `revoked` counts them.
   */
  removed: boolean;
  revoked: RevocationPlan & { revocation_pending: number };
}

export interface MemberRemovalOptions {
  /**
   * Refuse to remove the last active OWNER. The app's own member screen sets
   * this; the control plane owns membership and is not second-guessed.
   */
  protectLastOwner?: boolean;
}

const NOTHING: RevocationPlan = {
  refresh_token: 0,
  calendar_device_keys: 0,
  approval_sessions: 0,
  personal_access_tokens: 0,
};

/**
 * THE member-removal function. Both the control plane's
 * DELETE /provisioning/workspaces/:id/members/:subject and the app's own
 * DELETE /workspaces/:id/members/:userKey call `remove`, so the rule is the same:
 *
 * - credentials bound to this workspace (calendar device keys the person
 *   created here, approval sessions the person remembered here) are revoked
 *   with the membership;
 * - credentials not bound to one workspace (personal access tokens) are revoked
 *   only with the person's last active membership, or always when tenancy is
 *   off (this app then does not enforce membership at request time);
 * - the per-user Keycloak refresh token is cleared on every removal, ending
 *   calendar/broker access from every workspace until the next sign-in;
 * - revocation is a `revokedAt` stamp, so a credential never comes back when
 *   the person is added again.
 *
 * Device keys live at Davis, so Davis confirms each revoke before the single
 * database transaction stamps the rows and deletes the membership. If Davis
 * cannot confirm one, this database is unchanged but keys revoked earlier in
 * the same attempt stay revoked at Davis: the removal did not finish, and a
 * retry completes it (a second revoke of the same key is confirmed, see
 * `revokeAtDavis`).
 */
@Injectable()
export class MemberRemovalService {
  private readonly logger = new Logger(MemberRemovalService.name);
  private readonly bridge: CalendarBridgeClient;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() bridge?: CalendarBridgeClient,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly broker?: KeycloakBrokerService,
  ) {
    this.bridge = bridge ?? new CalendarBridgeClient(config ?? new ConfigService());
  }

  /**
   * What `remove` would revoke now. Read-only: shown before a removal is
   * confirmed. `member` says whether a membership row exists here; the counts
   * are the same with or without one (see `remove`).
   */
  async plan(workspaceId: string, subject: string): Promise<RevocationPlan & { member: boolean }> {
    const membership = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey: subject, workspaceId } },
    });
    const member = membership !== null;
    const userIds = await this.userIds(subject);
    if (userIds.length === 0) return { member, ...NOTHING };
    return this.prisma.withWorkspace(workspaceId, null, async (tx) => {
      const now = new Date();
      const [keys, sessions, revokesPats, refreshTokens] = await Promise.all([
        tx.calendarDeviceKey.count({ where: this.boundKeyWhere(workspaceId, userIds, now) }),
        tx.approvalSession.count({ where: this.boundSessionWhere(workspaceId, userIds) }),
        this.revokesUnbound(tx, workspaceId, subject),
        tx.user.count({ where: { id: { in: userIds }, kcRefreshTokenEnc: { not: null } } }),
      ]);
      const pats = revokesPats
        ? await tx.personalAccessToken.count({ where: this.patWhere(userIds) })
        : 0;
      return {
        member,
        calendar_device_keys: keys,
        approval_sessions: sessions,
        personal_access_tokens: pats,
        refresh_token: refreshTokens > 0 ? 1 : 0,
      };
    });
  }

  async remove(
    workspaceId: string,
    subject: string,
    options: MemberRemovalOptions = {},
  ): Promise<MemberRemovalResult> {
    // No early return without a membership row: the row may be absent because
    // this node does not enforce membership, or because an earlier attempt
    // deleted it and then failed. The person's credentials in this workspace
    // are revoked either way; only the delete and the last-owner check need it.
    const userIds = await this.userIds(subject);
    const confirmedAtDavis = await this.revokeDeviceKeysAtDavis(workspaceId, userIds);

    const captured: { id: string; encrypted: string }[] = [];
    const pendingClears: string[] = [];
    const result = await this.prisma.withWorkspace(workspaceId, null, async (tx) => {
      if (options.protectLastOwner) {
        await tx.$executeRaw`
          SELECT 1 FROM "memberships"
          WHERE "workspaceId" = ${workspaceId} AND "role"::text = 'OWNER' AND "status"::text = 'ACTIVE'
          FOR UPDATE`;
      }
      const fresh = await tx.membership.findUnique({
        where: { userKey_workspaceId: { userKey: subject, workspaceId } },
      });
      if (!fresh && userIds.length === 0) {
        return { removed: false, revoked: { ...NOTHING, revocation_pending: 0 } };
      }
      if (
        fresh &&
        options.protectLastOwner &&
        fresh.role === WorkspaceRole.OWNER &&
        fresh.status === MembershipStatus.ACTIVE &&
        (await tx.membership.count({
          where: { workspaceId, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
        })) <= 1
      ) {
        throw new BadRequestException('An organization must keep at least one active owner.');
      }

      const revokedAt = new Date();
      const keys = confirmedAtDavis.length
        ? await tx.calendarDeviceKey.updateMany({
            where: { workspaceId, id: { in: confirmedAtDavis }, revokedAt: null },
            data: { revokedAt },
          })
        : { count: 0 };
      // A key created between the Davis call and this transaction was not
      // revoked at Davis; roll back rather than report a removal that leaks it.
      const leftover = await tx.calendarDeviceKey.count({
        where: this.boundKeyWhere(workspaceId, userIds, revokedAt),
      });
      if (leftover > 0) {
        throw new ServiceUnavailableException(
          'A calendar device key changed during removal. Retry the removal.',
        );
      }

      const sessions = await tx.approvalSession.updateMany({
        where: this.boundSessionWhere(workspaceId, userIds),
        data: { revokedAt },
      });

      const revokesPats = await this.revokesUnbound(tx, workspaceId, subject);
      const pats = revokesPats
        ? await tx.personalAccessToken.updateMany({
            where: this.patWhere(userIds),
            data: { revokedAt },
          })
        : { count: 0 };

      const users = await tx.user.findMany({
        where: { id: { in: userIds }, kcRefreshTokenEnc: { not: null } },
        select: { id: true, kcRefreshTokenEnc: true, kcRefreshUpdatedAt: true },
      });
      let cleared = 0;
      for (const user of users) {
        let current: (typeof users)[number] | null = user;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (!current || current.kcRefreshTokenEnc === null) break;
          const updated = await tx.user.updateMany({
            where: {
              id: current.id,
              kcRefreshTokenEnc: current.kcRefreshTokenEnc,
              kcRefreshUpdatedAt: current.kcRefreshUpdatedAt,
            },
            data: {
              kcRefreshTokenEnc: null,
              kcRefreshUpdatedAt: new Date(
                Math.max(Date.now(), (current.kcRefreshUpdatedAt?.getTime() ?? 0) + 1),
              ),
            },
          });
          if (updated.count === 1) {
            captured.push({ id: current.id, encrypted: current.kcRefreshTokenEnc });
            cleared += 1;
            break;
          }
          // A refresh rotated the token. Retry once with the current value,
          // and never revoke a token whose conditional clear did not succeed.
          if (attempt === 0) {
            current = await tx.user.findUnique({
              where: { id: user.id },
              select: { id: true, kcRefreshTokenEnc: true, kcRefreshUpdatedAt: true },
            });
          } else {
            pendingClears.push(user.id);
          }
        }
      }

      if (fresh) {
        await tx.membership.delete({
          where: { userKey_workspaceId: { userKey: subject, workspaceId } },
        });
      }

      return {
        removed: fresh !== null,
        revoked: {
          calendar_device_keys: keys.count,
          approval_sessions: sessions.count,
          personal_access_tokens: pats.count,
          refresh_token: cleared > 0 ? 1 : 0,
          revocation_pending: pendingClears.length > 0 ? 1 : 0,
        },
      };
    });

    // The transaction has committed. A realm failure must not undo removal.
    for (const userId of pendingClears) this.logRevocationPending(userId, null);
    for (const token of captured) {
      const revoked = await this.broker?.revokeRefreshToken(token.encrypted).catch(() => ({
        ok: false,
        status: null,
      }));
      if (!revoked?.ok) {
        result.revoked.revocation_pending = 1;
        this.logRevocationPending(token.id, revoked?.status ?? null);
      }
    }
    return result;
  }

  /** Keep credential-bearing objects out of the logging scope entirely. */
  private logRevocationPending(userId: string, status: number | null): void {
    this.logger.warn(`Keycloak revocation pending: user=${userId} status=${status ?? 0}`);
  }

  /** Davis is authoritative for device keys: confirm every revoke first. */
  private async revokeDeviceKeysAtDavis(workspaceId: string, userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    const keys = await this.prisma.withWorkspace(workspaceId, null, (tx) =>
      tx.calendarDeviceKey.findMany({
        where: this.boundKeyWhere(workspaceId, userIds, new Date()),
        select: { id: true, davisAppId: true },
      }),
    );
    for (const key of keys) {
      if (!(await this.revokeAtDavis(key.davisAppId))) {
        throw new BadGatewayException(
          'The calendar device-key revoke could not be confirmed, so the removal did not finish. ' +
            'It is safe to retry.',
        );
      }
    }
    return keys.map((key) => key.id);
  }

  /**
   * True when the key no longer authenticates at Davis. The bridge
   * (infrastructure/calendar/davis/bridge, `revoke`) answers a second DELETE of
   * a key it already revoked with 200 {app_id, confirmed: true}, and 404 when
   * Davis no longer lists a bridge-managed key with that id at all. Either way
   * the key is gone, so a retry after a partial attempt is never stuck.
   */
  private async revokeAtDavis(appId: string): Promise<boolean> {
    try {
      await this.bridge.revokeKey(appId);
      return true;
    } catch (error) {
      return error instanceof CalendarBridgeError && error.status === 404;
    }
  }

  /** The person's other active memberships decide whether unbound tokens go. */
  private async revokesUnbound(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    subject: string,
  ): Promise<boolean> {
    if (!tenancyEnabled((key) => this.config?.get<string>(key) ?? process.env[key])) return true;
    const others = await tx.membership.count({
      where: {
        userKey: subject,
        workspaceId: { not: workspaceId },
        status: MembershipStatus.ACTIVE,
      },
    });
    return others === 0;
  }

  /** Membership.userKey is User.keycloakId, or User.id for a local account. */
  private async userIds(subject: string): Promise<string[]> {
    const users = await this.prisma.user.findMany({
      where: { OR: [{ keycloakId: subject }, { id: subject }] },
      select: { id: true },
    });
    return users.map((user) => user.id);
  }

  private boundKeyWhere(
    workspaceId: string,
    userIds: string[],
    now: Date,
  ): Prisma.CalendarDeviceKeyWhereInput {
    return { workspaceId, createdById: { in: userIds }, revokedAt: null, expiresAt: { gt: now } };
  }

  private boundSessionWhere(
    workspaceId: string,
    userIds: string[],
  ): Prisma.ApprovalSessionWhereInput {
    return { workspaceId, userId: { in: userIds }, revokedAt: null };
  }

  private patWhere(userIds: string[]): Prisma.PersonalAccessTokenWhereInput {
    return { userId: { in: userIds }, revokedAt: null };
  }
}
