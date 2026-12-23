import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { MembershipStatus, Prisma, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  eventAtIsTooFarAhead,
  insertActiveMembership,
  lockMemberRows,
  lockPersonKeys,
  removedUnderAnyKey,
  reviveAt,
} from '../common/workspace/membership-revocation';
import { roleToWire, statusToWire } from '../workspaces/workspaces.types';
import { recordControlPlaneAudit } from './control-plane-audit';

/** The answer of the control plane's member add (the shape Customer-Ops gives). */
export interface MemberAddView {
  workspace_id: string;
  subject: string;
  role: string;
  status: string;
}

function conflict(code: string, message: string): ConflictException {
  return new ConflictException({ statusCode: 409, error: 'Conflict', code, message });
}

/**
 * EO-MEMBER-ADD-1: the control plane's member ADD
 * (POST /provisioning/workspaces/:id/members).
 *
 * - A person with no row gets an ACTIVE row with the requested role.
 * - A REVOKED row (under this key or any other key of the person) opens only
 *   when it is marked CONTROL_PLANE AND the existing eventAt rule holds (the
 *   row's `revokedAt` is before `eventAt`): both are in the ONE revive
 *   predicate inside the UPDATE (`reviveAt` with `controlPlane`). It opens
 *   with the role of the request, never the old one.
 * - A row marked WORKSPACE or NULL, or any removal by the workspace under any
 *   key, answers 409 `workspace_removed` and writes nothing. The answer says
 *   nothing about who removed the person. This check is answered BEFORE the
 *   pause: a removal by the workspace outranks a pause, the same way
 *   `carryRemovals` ends a merged row WORKSPACE whenever a removal is in play.
 * - Then the existing eventAt rule: a stale eventAt answers 409
 *   `stale_membership_event` (as the in-app re-add answers), and it outranks
 *   the pause too. The check is the ONE fence the write itself carries
 *   (`removedUnderAnyKey` at the request's moment, control-plane marks): it is
 *   consulted here only to say the code before deciding, nothing is written.
 * - A row that is not REVOKED is answered as it is; its role is NOT changed
 *   (the answer carries the row's role so the caller can compare). Repeating
 *   the call is therefore safe: the second answer equals the first.
 * - Only when nothing above holds, a SUSPENDED row under ANY key of the person
 *   is the workspace's pause (EO-MEMBER-ADD-2): nothing is written beside it.
 *   The answer is the one a pause under the asked key gives today: 200 with
 *   status `suspended` and the paused row's role, never the role of the
 *   request. An own REVOKED row marked CONTROL_PLANE does NOT open beside a
 *   pause: the pause is the workspace's word and it stands, and nobody removed
 *   this person here (a control-plane removal alone was openable; the pause is
 *   the later workspace decision). The audit row (`workspace_paused`) says it
 *   was refused and why.
 * - It creates no mailbox, no grant, no token and sends no mail. What stays
 *   dead after a return stays dead: nothing here touches personal tokens,
 *   device keys, approval sessions, invitations or stored sign-in tokens, and
 *   `reviveAt` deletes the row's retained grants.
 *
 * Lock order is the removal's: the workspace row, then the User row (SHARE:
 * a removal holds it EXCLUSIVE, so an in-app removal and this add never
 * interleave), then the person's membership rows. Whichever commits last wins:
 * a removal after the add revokes the row; an add after the removal finds the
 * WORKSPACE mark and is refused. One audit row is written in the same
 * transaction, also for a refusal. A database error propagates (5xx).
 */
@Injectable()
export class MemberAddService {
  constructor(private readonly prisma: PrismaService) {}

  async add(
    workspaceId: string,
    subject: string,
    role: WorkspaceRole,
    eventAt: Date,
  ): Promise<MemberAddView> {
    if (await eventAtIsTooFarAhead(this.prisma, eventAt)) {
      await this.prisma.withWorkspace(workspaceId, null, (tx) =>
        recordControlPlaneAudit(tx, {
          workspaceId,
          action: 'ADD',
          result: 'event_at_refused',
          subject,
        }),
      );
      throw new BadRequestException('eventAt is more than 5 seconds in the future.');
    }
    const decidedAt = eventAt.toISOString();

    const outcome = await this.prisma.withWorkspace(workspaceId, null, async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "workspaces" WHERE "id" = ${workspaceId} FOR KEY SHARE`;
      const keys = await lockPersonKeys(tx, subject, 'SHARE');
      const before = await lockMemberRows(tx, workspaceId, keys);
      const own = before.find((row) => row.userKey === subject);

      let result: string;
      let pausedRole: WorkspaceRole | undefined;
      const paused = before.find((row) => row.status === MembershipStatus.SUSPENDED);
      // A removal by the workspace outranks a pause, as `carryRemovals` does
      // it: the mark is read FIRST, over every key of the person.
      const removedByWorkspace = before.some(
        (row) =>
          row.status === MembershipStatus.REVOKED && row.revokedSource !== 'CONTROL_PLANE',
      );
      if (own && own.status !== MembershipStatus.REVOKED) {
        result = 'unchanged';
      } else if (removedByWorkspace) {
        result = 'workspace_removed';
      } else if (
        before.some((row) => row.status === MembershipStatus.REVOKED) &&
        (await this.closedAtOrAfter(tx, workspaceId, keys, decidedAt))
      ) {
        // The stale eventAt is answered next, before the pause, by the ONE
        // fence the write itself carries (`removedUnderAnyKey` at the
        // request's moment, control-plane marks). Nothing is written here.
        result = 'stale_membership_event';
      } else if (paused) {
        // EO-MEMBER-ADD-2: a pause is the workspace's decision. A SUSPENDED
        // row under ANY key of the person refuses this add; nothing is
        // written. (No new SUSPENDED row can appear after this read: the add
        // holds the person's rows FOR UPDATE, and every writer that makes a
        // row SUSPENDED UPDATES such a row, so it waits for this lock; a
        // create writes ACTIVE only.)
        result = 'workspace_paused';
        pausedRole = paused.role;
      } else {
        // The first workspace of a person is their default, as at sign-in.
        const hasActive = await tx.membership.findFirst({
          where: { userKey: { in: keys }, status: MembershipStatus.ACTIVE },
          select: { workspaceId: true },
        });
        const opened = own
          ? await reviveAt(tx, {
              workspaceId,
              userKey: subject,
              decidedAt,
              keys,
              role,
              controlPlane: true,
              ...(hasActive ? {} : { isDefault: true }),
            })
          : await insertActiveMembership(tx, {
              workspaceId,
              userKey: subject,
              role,
              isDefault: !hasActive,
              keys,
              controlPlaneAt: decidedAt,
            });
        if (opened) {
          result = own ? 'opened' : 'created';
        } else {
          // Nothing was written. The rows are still locked: say why.
          const after = await lockMemberRows(tx, workspaceId, keys);
          const now = after.find((row) => row.userKey === subject);
          if (now && now.status !== MembershipStatus.REVOKED) {
            result = 'unchanged';
          } else if (
            after.some(
              (row) =>
                row.status === MembershipStatus.REVOKED && row.revokedSource !== 'CONTROL_PLANE',
            )
          ) {
            result = 'workspace_removed';
          } else {
            result = 'stale_membership_event';
          }
        }
      }

      await recordControlPlaneAudit(tx, { workspaceId, action: 'ADD', result, subject });
      const row =
        result === 'workspace_paused'
          ? null
          : await tx.membership.findUnique({
              where: { userKey_workspaceId: { userKey: subject, workspaceId } },
              select: { role: true, status: true },
            });
      return { result, row, pausedRole };
    });

    if (outcome.result === 'workspace_paused') {
      // Nothing was written: the answer of a pause under the asked key, with
      // the paused row's role, never the role of the request.
      return {
        workspace_id: workspaceId,
        subject,
        role: roleToWire(outcome.pausedRole as WorkspaceRole),
        status: statusToWire(MembershipStatus.SUSPENDED),
      };
    }
    if (outcome.result === 'workspace_removed') {
      throw conflict('workspace_removed', 'This person was removed here and cannot be added.');
    }
    if (outcome.result === 'stale_membership_event') {
      throw conflict(
        'stale_membership_event',
        'This person was removed at or after this request (or at an unrecorded moment).',
      );
    }
    if (!outcome.row) {
      // Cannot happen: every other result left a row under the subject's key.
      throw new Error('member add finished without a membership row');
    }
    return {
      workspace_id: workspaceId,
      subject,
      role: roleToWire(outcome.row.role),
      status: statusToWire(outcome.row.status),
    };
  }

  /**
   * True when every chance the request still has is closed by the moment rule
   * alone: some REVOKED row of the person in this workspace, under any key,
   * carries an unknown moment or one that is not strictly before `decidedAt`.
   * This is the ONE fence the write itself carries (the same
   * `removedUnderAnyKey` inside `reviveAt` and `insertActiveMembership`), so
   * a stale `eventAt` can name itself before a pause is consulted, without
   * the predicate ever drifting from the write's. Read-only: nothing is
   * written; the person's rows are held, so the answer cannot move. Only
   * rows marked CONTROL_PLANE can reach this (the WORKSPACE and NULL marks
   * were answered as `workspace_removed` before it).
   */
  private async closedAtOrAfter(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    keys: string[],
    decidedAt: string,
  ): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ closed: boolean }[]>(
      Prisma.sql`SELECT ${removedUnderAnyKey(
        Prisma.sql`${workspaceId}`,
        keys,
        Prisma.sql`date_trunc('milliseconds', ${decidedAt}::timestamp)`,
        { controlPlane: true },
      )} AS "closed"`,
    );
    return row?.closed === true;
  }
}
