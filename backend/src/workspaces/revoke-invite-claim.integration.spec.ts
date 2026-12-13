/**
 * EO-STATUS-GUARD-1 (S7) on REAL Postgres: WorkspacesService.revokeInvite
 * revokes only an invite that is STILL PENDING.
 *
 *   - a revoke racing a concurrent accept must NOT clobber the ACCEPTED
 *     status. The accept claims PENDING → ACCEPTED (acceptedByKey/acceptedAt);
 *     the revoke's claim (updateMany on status PENDING) then matches 0 rows and
 *     leaves the accepted invite intact. The unguarded bare update would flip
 *     the accepted invite to REVOKED. And since revocation is an access
 *     decision, the loser of the race reports the conflict (409) instead of a
 *     success (reviewer P2-3) — it no longer claims the invite was revoked
 *     when the accept already granted access.
 *
 *   - a revoke of a still-PENDING invite revokes it (and returns true); a
 *     revoke of a missing invite returns false (→ 404); a revoke of an
 *     already-REVOKED invite is idempotent (returns true).
 *
 * Deterministic: a SELECT ... FOR UPDATE barrier pins the invite row while the
 * revoke's claim UPDATE parks on the lock; the barrier then commits the
 * competing accept and releases. Fictional example.com data only.
 */
import { randomUUID } from 'crypto';
import { ConflictException } from '@nestjs/common';
import { InvitationStatus, MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { MembershipService } from '../common/workspace/membership.service';
import { WorkspacesService } from './workspaces.service';

describe('revokeInvite conditional claim (EO-STATUS-GUARD-1 S7, real Postgres)', () => {
  let prisma: PrismaService;
  let service: WorkspacesService;
  let user: User;
  const workspaceId = randomUUID();
  const ucUid = `sg1-revoke-${randomUUID()}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    user = await prisma.user.create({
      data: {
        id: randomUUID(),
        keycloakId: ucUid,
        email: `sg1-revoke-${randomUUID()}@example.com`,
        username: `sg1-revoke-${randomUUID()}`,
      },
    });
    await prisma.workspace.create({
      data: { id: workspaceId, slug: `sg1-revoke-${workspaceId}`, displayName: 'SG1 revoke fixture' },
    });
    await prisma.membership.create({
      data: {
        userKey: ucUid,
        workspaceId,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
      },
    });
    service = new WorkspacesService(prisma, new MembershipService(prisma, new ConfigService()));
  });

  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: workspaceId } }); // cascades invites
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  });

  async function pendingInvite(): Promise<string> {
    const invite = await prisma.invitation.create({
      data: {
        workspaceId,
        email: `invitee-${randomUUID()}@example.com`,
        role: WorkspaceRole.MEMBER,
        tokenHash: sha(randomUUID()),
        invitedByKey: ucUid,
      },
    });
    return invite.id;
  }

  it('a revoke that lost its claim to a concurrent accept never clobbers ACCEPTED', async () => {
    const inviteId = await pendingInvite();
    const acceptKey = `acceptor-${randomUUID()}`;

    // Barrier: pin the invite row; while the revoke's claim UPDATE is parked on
    // this lock, commit the competing accept and release.
    let lockHeld!: () => void;
    const lockHeldAt = new Promise<void>((resolve) => (lockHeld = resolve));
    const barrier = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "invitations" WHERE id = ${inviteId} FOR UPDATE`;
        lockHeld();
        // Let the revoke reach (and park on) its claim UPDATE.
        await new Promise((resolve) => setTimeout(resolve, 400));
        await tx.invitation.update({
          where: { id: inviteId },
          data: {
            status: InvitationStatus.ACCEPTED,
            acceptedByKey: acceptKey,
            acceptedAt: new Date(),
          },
        });
      },
      { timeout: 15_000 },
    );

    const revokePromise = (async () => {
      await lockHeldAt; // the barrier owns the invite row lock before the revoke starts
      return service.revokeInvite(workspaceId, user, inviteId);
    })();

    await barrier;
    await expect(revokePromise).rejects.toBeInstanceOf(ConflictException);

    // The accept's result is intact: the invite is ACCEPTED, not clobbered to
    // REVOKED, and its acceptance metadata survived.
    const invite = await prisma.invitation.findUnique({ where: { id: inviteId } });
    expect(invite?.status).toBe(InvitationStatus.ACCEPTED);
    expect(invite?.acceptedByKey).toBe(acceptKey);
    expect(invite?.acceptedAt).not.toBeNull();
  });

  it('a revoke that lost its claim to a concurrent revocation is idempotent (true), never 409', async () => {
    const inviteId = await pendingInvite();

    // Mirror of the accept race, but the loser lost to a REVOCATION (an admin
    // revoke, or a member removal revoking its invites): the invite ends REVOKED,
    // which is the state this revoke wanted — so it reports success, not a
    // conflict. Barrier: pin the invite row; while the revoke's claim UPDATE is
    // parked on this lock, commit the competing revocation and release.
    let lockHeld!: () => void;
    const lockHeldAt = new Promise<void>((resolve) => (lockHeld = resolve));
    const barrier = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "invitations" WHERE id = ${inviteId} FOR UPDATE`;
        lockHeld();
        await new Promise((resolve) => setTimeout(resolve, 400));
        await tx.invitation.update({
          where: { id: inviteId },
          data: { status: InvitationStatus.REVOKED },
        });
      },
      { timeout: 15_000 },
    );

    const revokePromise = (async () => {
      await lockHeldAt; // the barrier owns the invite row lock before the revoke starts
      return service.revokeInvite(workspaceId, user, inviteId);
    })();

    await barrier;
    await expect(revokePromise).resolves.toBe(true);
    expect((await prisma.invitation.findUnique({ where: { id: inviteId } }))?.status).toBe(
      InvitationStatus.REVOKED,
    );
  });

  it('revokes a still-PENDING invite and 404s a missing one', async () => {
    const pendingId = await pendingInvite();
    const revoked = await service.revokeInvite(workspaceId, user, pendingId);
    expect(revoked).toBe(true);
    const invite = await prisma.invitation.findUnique({ where: { id: pendingId } });
    expect(invite?.status).toBe(InvitationStatus.REVOKED);

    const missing = await service.revokeInvite(workspaceId, user, randomUUID());
    expect(missing).toBe(false);
  });

  it('re-revoking an already-REVOKED invite is idempotent (true)', async () => {
    const id = await pendingInvite();
    await service.revokeInvite(workspaceId, user, id);
    await expect(service.revokeInvite(workspaceId, user, id)).resolves.toBe(true);
    expect((await prisma.invitation.findUnique({ where: { id } }))?.status).toBe(
      InvitationStatus.REVOKED,
    );
  });

  it('revoking an already-ACCEPTED invite reports the conflict (409), never success', async () => {
    const id = await pendingInvite();
    const acceptKey = `acceptor-${randomUUID()}`;
    await prisma.invitation.update({
      where: { id },
      data: { status: InvitationStatus.ACCEPTED, acceptedByKey: acceptKey, acceptedAt: new Date() },
    });

    // Access was already granted: a success here would falsely claim the
    // invite is revoked.
    await expect(service.revokeInvite(workspaceId, user, id)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect((await prisma.invitation.findUnique({ where: { id } }))?.status).toBe(
      InvitationStatus.ACCEPTED,
    );
  });
});

function sha(value: string): string {
  // tokenHash only needs to be a unique string for the fixture.
  return value;
}
