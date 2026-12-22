import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AgentActionKind,
  MailboxOwnerKind,
  MembershipStatus,
  Prisma,
  WorkspaceRole,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CalendarBridgeClient, CalendarBridgeError } from '../calendar/calendar-bridge.client';
import { removalDeactivatesMailboxes, tenancyEnabled } from '../common/workspace/feature-flags';
import {
  eventAtIsTooFarAhead,
  lockMemberRows,
  lockPersonKeys,
  RevokedSource,
  revokePendingInvitationsOf,
  writeRevoked,
  writeRevokedUnderKeys,
} from '../common/workspace/membership-revocation';
import { recordControlPlaneAudit } from './control-plane-audit';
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
   * Personal access tokens. A token bound to THIS workspace is always revoked.
   * Every other token of the person (a legacy token bound to none, or one bound
   * elsewhere) is revoked only when no other active membership remains, or
   * when this app does not enforce membership.
   */
  personal_access_tokens: number;
}

export interface MemberRemovalResult {
  /**
   * True when a live (ACTIVE or SUSPENDED) membership was revoked. False when
   * the subject had no row here or was already REVOKED: the row is written or
   * re-stamped all the same, and the person's credentials in this workspace
   * are still revoked; `revoked` counts them.
   */
  removed: boolean;
  revoked: RevocationPlan & { revocation_pending: number };
}

export interface MemberRemovalOptions {
  /**
   * Refuse to remove the last active OWNER with a 400. The app's own member
   * screen sets this.
   */
  protectLastOwner?: boolean;
  /**
   * The same protection as `protectLastOwner`, but the refusal is a 409 whose
   * body carries code LAST_ADMIN (C11: an orphaned workspace answers 409, not
   * 400). The control-plane DELETE member hook sets this.
   */
  lastOwnerConflict409?: boolean;
  /**
   * When the control plane decided the removal. The row is stamped with the
   * LATER of this and the database clock: never earlier than now, so a late
   * or replayed DELETE cannot move the fence back.
   */
  eventAt?: Date | null;
  /**
   * EO-REMOVAL-DEACTIVATE-1: the acting principal's uc uid, named in the
   * mailbox-deactivation audit row the removal writes when
   * EO_REMOVAL_DEACTIVATES_MAILBOXES is on. Callers with a logged-in user
   * pass it; the control-plane DELETE route has none and the audit then
   * names the removal lane itself (`member-removal`).
   */
  actorUcUid?: string | null;
  /**
   * EO-MEMBER-ADD-1: set ONLY by the control plane's member DELETE route. The
   * row is marked CONTROL_PLANE (sticky, see `writeRevoked`) and one audit row
   * is written with the result. Every other caller leaves it off and its
   * removal is marked WORKSPACE.
   */
  controlPlane?: boolean;
}

const NOTHING: RevocationPlan = {
  refresh_token: 0,
  calendar_device_keys: 0,
  approval_sessions: 0,
  personal_access_tokens: 0,
};

class LastOwnerRefusal extends Error {}

/**
 * THE member-removal function. Both the control plane's
 * DELETE /provisioning/workspaces/:id/members/:subject and the app's own
 * DELETE /workspaces/:id/members/:userKey call `remove`, so the rule is the same:
 *
 * - the membership row is KEPT and becomes REVOKED, stamped with the moment
 *   from the database clock (EOREM-1). It is never deleted: the row is what
 *   stops the next sign-in, an older invitation or a delayed control-plane
 *   call from bringing the person back. A subject with no row here gets a
 *   REVOKED row at the lowest role for the same reason, and removing an
 *   already REVOKED person moves the moment forward. A person may be known
 *   by two keys (the Keycloak subject and the local User.id): the row under
 *   EVERY key of that User is revoked, so no legacy row stays on the roster
 *   or in the owner count;
 * - the person's mailbox and agent grants in this workspace are deleted (they
 *   used to go with the row through the foreign key cascade);
 * - every PENDING invitation of this workspace addressed to the person is
 *   revoked in the same transaction, the email compared lowercase (EOREM-4);
 * - credentials bound to this workspace (calendar device keys the person
 *   created here, approval sessions the person remembered here, personal
 *   access tokens minted for this workspace) are revoked with the membership;
 * - the person's other personal access tokens are revoked only with their
 *   last active membership, or always when tenancy is off (this app then does
 *   not enforce membership at request time);
 * - the per-user Keycloak refresh token is cleared on every removal, ending
 *   calendar/broker access from every workspace until the next sign-in;
 * - with `EO_REMOVAL_DEACTIVATES_MAILBOXES` ON (default OFF, today's behavior
 *   is leaving mailboxes active and polled): the mailboxes this person OWNS
 *   in this workspace are deactivated with the disconnect write and an audit
 *   row names the actor and the count;
 * - revocation is a `revokedAt` stamp, so a credential never comes back when
 *   the person is added again.
 *
 * Device keys live at Davis, so Davis confirms each revoke before the single
 * database transaction stamps the rows and revokes the membership. If Davis
 * cannot confirm one, this database is unchanged but keys revoked earlier in
 * the same attempt stay revoked at Davis: the removal did not finish, and a
 * retry completes it (a second revoke of the same key is confirmed, see
 * `revokeAtDavis`).
 *
 * Lock order (the same as the invitation accept, so the two never deadlock):
 * invitations, then the workspace row, then the User row, then the
 * active-owner rows, then the person's membership rows.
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
   * confirmed. `member` says whether a live (not REVOKED) membership exists
   * here; the counts are the same with or without one (see `remove`).
   */
  async plan(workspaceId: string, subject: string): Promise<RevocationPlan & { member: boolean }> {
    const membership = await this.prisma.membership.findUnique({
      where: { userKey_workspaceId: { userKey: subject, workspaceId } },
    });
    const member = membership !== null && membership.status !== MembershipStatus.REVOKED;
    const userIds = (await this.people(subject)).map((user) => user.id);
    if (userIds.length === 0) return { member, ...NOTHING };
    return this.prisma.withWorkspace(workspaceId, null, async (tx) => {
      const now = new Date();
      const [keys, sessions, revokesPats, refreshTokens] = await Promise.all([
        tx.calendarDeviceKey.count({ where: this.boundKeyWhere(workspaceId, userIds, now) }),
        tx.approvalSession.count({ where: this.boundSessionWhere(workspaceId, userIds) }),
        this.revokesUnbound(tx, workspaceId, await this.keysOf(subject)),
        tx.user.count({ where: { id: { in: userIds }, kcRefreshTokenEnc: { not: null } } }),
      ]);
      const pats = await tx.personalAccessToken.count({
        where: this.patWhere(workspaceId, userIds, revokesPats),
      });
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
    // No early return without a membership row, and none for a subject this
    // app has never seen: the person's credentials in this workspace are
    // revoked either way, and the REVOKED row is written either way (it is
    // what refuses their next sign-in or an older invitation).
    // An `eventAt` more than five seconds ahead of the DATABASE clock is
    // refused whole, before anything is revoked anywhere (Davis included).
    if (options.eventAt && (await eventAtIsTooFarAhead(this.prisma, options.eventAt))) {
      await this.auditRefusal(workspaceId, subject, options, 'event_at_refused');
      throw new BadRequestException('eventAt is more than 5 seconds in the future.');
    }
    // The last-owner refusal happens BEFORE the Davis revoke: a refused
    // removal must not revoke anything anywhere. The same check runs locked
    // inside the transaction below and stays authoritative; this read-only
    // pass only keeps a doomed removal from reaching Davis.
    try {
      await this.refuseIfLastOwner(workspaceId, subject, options);
    } catch (error) {
      if (error instanceof ConflictException || error instanceof BadRequestException) {
        await this.auditRefusal(workspaceId, subject, options, 'last_admin');
      }
      throw error;
    }
    const people = await this.people(subject);
    const userIds = people.map((user) => user.id);
    const confirmedAtDavis = await this.revokeDeviceKeysAtDavis(workspaceId, userIds);

    const captured: { id: string; encrypted: string }[] = [];
    const pendingClears: string[] = [];
    const runRemoval = async (): Promise<MemberRemovalResult> =>
      this.prisma.withWorkspace(workspaceId, null, async (tx) => {
        // EOREM-4: invitations FIRST (the accept locks its invitation, then the
        // membership), in this transaction, on every removal. A throw below
        // (last owner, a changed device key) rolls this back with the rest.
        await revokePendingInvitationsOf(tx, workspaceId, subject);
        // The workspace row BEFORE the User row: an entitled sign-in holds it
        // (its workspace upsert) while it waits for the User row, and the
        // REVOKED row written below needs it (the foreign key).
        await tx.$queryRaw`SELECT 1 FROM "workspaces" WHERE "id" = ${workspaceId} FOR KEY SHARE`;
        // The User row, exclusively: no sign-in, accept or re-add of this person
        // and no identity link (which would give them a new key) can run until
        // this commits. Their keys are read under that lock.
        const personKeys = await lockPersonKeys(tx, subject, 'EXCLUSIVE');
        if (options.protectLastOwner || options.lastOwnerConflict409) {
          await tx.$executeRaw`
          SELECT 1 FROM "memberships"
          WHERE "workspaceId" = ${workspaceId} AND "role"::text = 'OWNER' AND "status"::text = 'ACTIVE'
          FOR UPDATE`;
        }
        // The person's rows under every key, FOR UPDATE: from here no status
        // change and no invitation issued BY this person can slip in before the
        // stamp below, which is therefore read after every lock is held.
        const locked = await lockMemberRows(tx, workspaceId, personKeys);
        // Second pass, now that the rows are held: an invitation committed since
        // the first pass (for example by an issuing transaction this removal
        // just waited behind). It skips, never waits for, one an accept holds.
        await revokePendingInvitationsOf(tx, workspaceId, subject, { skipLocked: true });
        const wasMember = locked.some((row) => row.status !== MembershipStatus.REVOKED);
        if (options.protectLastOwner || options.lastOwnerConflict409) {
          const owners = await this.countUsableOwners(tx, workspaceId, personKeys);
          if (owners.subject > 0 && owners.total <= owners.subject) {
            throw new LastOwnerRefusal();
          }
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

        // EOREM-6: a token minted for THIS workspace always goes with the
        // membership (it must not start working again if the person is added
        // back); the person's other tokens follow the last-membership rule.
        const revokesPats = await this.revokesUnbound(tx, workspaceId, personKeys);
        const pats = await tx.personalAccessToken.updateMany({
          where: this.patWhere(workspaceId, userIds, revokesPats),
          data: { revokedAt },
        });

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

        // EOREM-1: the row stays, REVOKED, stamped by the database clock in this
        // one statement (after the locks above). Never a delete.
        const source: RevokedSource = options.controlPlane ? 'CONTROL_PLANE' : 'WORKSPACE';
        await writeRevoked(tx, workspaceId, subject, options.eventAt ?? null, source);
        await writeRevokedUnderKeys(
          tx,
          workspaceId,
          subject,
          personKeys.filter((key) => key !== subject),
          source,
        );
        // The grants hung off the row through ON DELETE CASCADE; the row no
        // longer goes, so they are deleted here. A re-added member starts with
        // no grant nobody chose.
        await tx.mailboxGrant.deleteMany({
          where: { workspaceId, memberKey: { in: personKeys } },
        });
        await tx.agentGrant.deleteMany({ where: { workspaceId, memberKey: { in: personKeys } } });

        // EO-REMOVAL-DEACTIVATE-1 (default-OFF flag): with the flag on the
        // removed person's OWNED mailboxes in THIS workspace stop being
        // polled. Same write `deactivateOwnedMailboxes` makes, same ownership
        // rule; history kept; never `disconnectProvider` (it would unlink the
        // broker identity, which is per-person, not per-workspace).
        await this.deactivateOwnedMailboxes(
          tx,
          workspaceId,
          subject,
          personKeys,
          options.actorUcUid ?? null,
        );

        // The audit row is part of this transaction: no removal without it.
        if (options.controlPlane) {
          await recordControlPlaneAudit(tx, {
            workspaceId,
            action: 'REMOVE',
            result: wasMember ? 'removed' : 'already_removed',
            subject,
          });
        }

        return {
          removed: wasMember,
          revoked: {
            calendar_device_keys: keys.count,
            approval_sessions: sessions.count,
            personal_access_tokens: pats.count,
            refresh_token: cleared > 0 ? 1 : 0,
            revocation_pending: pendingClears.length > 0 ? 1 : 0,
          },
        };
      });

    let result: MemberRemovalResult;
    try {
      result = await runRemoval();
    } catch (error) {
      if (error instanceof LastOwnerRefusal) {
        await this.stampDavisConfirmedKeysAfterRefusal(workspaceId, confirmedAtDavis);
        await this.auditRefusal(workspaceId, subject, options, 'last_admin');
        throw this.lastOwnerError(options);
      }
      throw error;
    }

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

  /**
   * A control-plane removal that was refused (nothing removed) still leaves its
   * one audit row, written alone. A database error here propagates: the caller
   * gets a 5xx, never the refusal it would have got.
   */
  private async auditRefusal(
    workspaceId: string,
    subject: string,
    options: MemberRemovalOptions,
    result: string,
  ): Promise<void> {
    if (!options.controlPlane) return;
    await this.prisma.withWorkspace(workspaceId, null, (tx) =>
      recordControlPlaneAudit(tx, { workspaceId, action: 'REMOVE', result, subject }),
    );
  }

  /** Feature-flag reads go through ConfigService when present, else the env. */
  private envValue(key: string): string | undefined {
    return this.config?.get<string>(key) ?? process.env[key];
  }

  /**
   * EO-REMOVAL-DEACTIVATE-1 (flag `EO_REMOVAL_DEACTIVATES_MAILBOXES`, default
   * OFF): inside the removal transaction, deactivate the mailboxes the removed
   * person OWNS in this workspace so they stop being polled.
   *
   * Ownership is decided exactly as `deactivateOwnedMailboxes` in
   * connected-accounts.service.ts decides it: "Rows are matched by owner key,
   * so another user's link in the same workspace is not updated and nothing
   * is deleted" — the row must carry `ownerKind: HUMAN` and an `ownerKey` in
   * the person's keys (User.id or User.keycloakId, every key the person is
   * known by). A SHARED or AGENT-owned mailbox never matches, and no mailbox
   * outside THIS workspace is touched (the write is scoped by `workspaceId`).
   *
   * The write is the same one disconnect makes: `active: false`,
   * `inboundCursor: null` (`isDefault: false` when the row was the default;
   * no replacement default is promoted — that would write another member's
   * row). No row is deleted: history stays. An audit row names the actor and
   * the deactivated count, written in the same transaction.
   */
  private async deactivateOwnedMailboxes(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    subject: string,
    ownerKeys: string[],
    actor: string | null,
  ): Promise<number> {
    if (!removalDeactivatesMailboxes((key) => this.envValue(key))) return 0;
    const owned = await tx.mailboxAccount.findMany({
      where: {
        workspaceId,
        ownerKind: MailboxOwnerKind.HUMAN,
        ownerKey: { in: ownerKeys },
      },
      select: { id: true, active: true, isDefault: true },
    });
    let count = 0;
    for (const row of owned) {
      if (!row.active) continue;
      await tx.mailboxAccount.update({
        where: { id: row.id },
        data: row.isDefault
          ? { active: false, isDefault: false, inboundCursor: null }
          : { active: false, inboundCursor: null },
      });
      count += 1;
    }
    if (count > 0) {
      const actorName = actor || 'member-removal';
      await tx.agentActionEvent.create({
        data: {
          workspaceId,
          kind: AgentActionKind.MAILBOX_UPDATED,
          actorUcUid: actorName,
          detail: JSON.stringify({
            action: 'member_removal_deactivate',
            actor: actorName,
            subject,
            mailboxes_deactivated: count,
          }),
        },
      });
    }
    return count;
  }

  /** Keep credential-bearing objects out of the logging scope entirely. */
  private logRevocationPending(userId: string, status: number | null): void {
    this.logger.warn(`Keycloak revocation pending: user=${userId} status=${status ?? 0}`);
  }

  /**
   * Read-only last-owner check, before any external side effect. Mirrors the
   * locked condition inside `remove`: the subject holds at least one usable
   * active OWNER row, and every usable active OWNER row in the workspace is
   * theirs. An OWNER membership is usable only when its `userKey` matches an
   * active User row by User.keycloakId or User.id.
   */
  private async refuseIfLastOwner(
    workspaceId: string,
    subject: string,
    options: MemberRemovalOptions,
  ): Promise<void> {
    if (!(options.protectLastOwner || options.lastOwnerConflict409)) return;
    const keys = await this.keysOf(subject);
    const owners = await this.prisma.withWorkspace(workspaceId, null, async (tx) =>
      this.countUsableOwners(tx, workspaceId, keys),
    );
    if (owners.subject === 0 || owners.total > owners.subject) return;
    throw this.lastOwnerError(options);
  }

  /**
   * Counts active OWNER memberships in the workspace whose `userKey` resolves
   * to an active User row. `subject` counts the rows belonging to `subjectKeys`,
   * i.e. the rows a removal would take with it.
   */
  private async countUsableOwners(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    subjectKeys: string[],
  ): Promise<{ total: number; subject: number }> {
    const ownerRows = await tx.membership.findMany({
      where: { workspaceId, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
      select: { userKey: true },
    });
    if (ownerRows.length === 0) return { total: 0, subject: 0 };

    const ownerKeys = [...new Set(ownerRows.map((row) => row.userKey))];
    const usableUsers = await tx.user.findMany({
      where: {
        isActive: true,
        OR: [{ id: { in: ownerKeys } }, { keycloakId: { in: ownerKeys } }],
      },
      select: { id: true, keycloakId: true },
    });
    const usableKeys = new Set(
      usableUsers.flatMap((user) => [user.id, user.keycloakId ?? '']).filter(Boolean),
    );
    const subject = new Set(subjectKeys);

    let total = 0;
    let subjectCount = 0;
    for (const row of ownerRows) {
      if (!usableKeys.has(row.userKey)) continue;
      total += 1;
      if (subject.has(row.userKey)) subjectCount += 1;
    }
    return { total, subject: subjectCount };
  }

  private lastOwnerError(options: MemberRemovalOptions): ConflictException | BadRequestException {
    if (options.lastOwnerConflict409) {
      return new ConflictException({
        statusCode: 409,
        code: 'LAST_ADMIN',
        message: 'An organization must keep at least one active owner.',
      });
    }
    return new BadRequestException('An organization must keep at least one active owner.');
  }

  /**
   * The Davis key revoke happened before the transaction that refused the
   * removal. After that transaction rolls back, stamp the same rows Davis has
   * already revoked so the database does not keep offering a dead key.
   *
   * Never throws: a failed stamp must not turn the refusal into a 500. It is
   * logged (workspace, key count and error kind only; never the error message,
   * which can carry query parameters) and the caller still answers the
   * refusal. The keys are then revoked at Davis but unstamped here, the same
   * state any other rollback after the Davis revoke leaves (see the class doc).
   */
  private async stampDavisConfirmedKeysAfterRefusal(
    workspaceId: string,
    keyIds: string[],
  ): Promise<void> {
    if (keyIds.length === 0) return;
    try {
      await this.prisma.withWorkspace(workspaceId, null, async (tx) => {
        await tx.calendarDeviceKey.updateMany({
          where: { id: { in: keyIds }, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      });
    } catch (error) {
      const kind = error instanceof Error ? error.name : typeof error;
      const code = (error as { code?: unknown } | null)?.code;
      const safeCode =
        typeof code === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(code) ? code : 'none';
      this.logger.warn(
        `Davis-revoked key stamp failed after a last-owner refusal: workspace=${workspaceId} ` +
          `keys=${keyIds.length} error=${kind} code=${safeCode}`,
      );
    }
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
    personKeys: string[],
  ): Promise<boolean> {
    if (!tenancyEnabled((key) => this.config?.get<string>(key) ?? process.env[key])) return true;
    const others = await tx.membership.count({
      where: {
        userKey: { in: personKeys },
        workspaceId: { not: workspaceId },
        status: MembershipStatus.ACTIVE,
      },
    });
    return others === 0;
  }

  /** Every key the person behind `subject` is known by (unlocked: for the plan). */
  private async keysOf(subject: string): Promise<string[]> {
    const people = await this.people(subject);
    return [...new Set([subject, ...people.flatMap((u) => [u.id, u.keycloakId ?? ''])])].filter(
      Boolean,
    );
  }

  /** Membership.userKey is User.keycloakId, or User.id for a local account. */
  private async people(subject: string): Promise<{ id: string; keycloakId: string | null }[]> {
    return this.prisma.user.findMany({
      where: { OR: [{ keycloakId: subject }, { id: subject }] },
      select: { id: true, keycloakId: true },
    });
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

  /** `every`: all the person's live tokens; otherwise only those bound here. */
  private patWhere(
    workspaceId: string,
    userIds: string[],
    every: boolean,
  ): Prisma.PersonalAccessTokenWhereInput {
    return { userId: { in: userIds }, revokedAt: null, ...(every ? {} : { workspaceId }) };
  }
}
