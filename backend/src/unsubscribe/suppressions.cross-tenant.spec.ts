import { ForbiddenException } from '@nestjs/common';
import { User } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, WorkspaceRole } from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';
import { SuppressionService } from './suppression.service';
import { SuppressionController } from './unsubscribe.controller';

/**
 * ISO-EO-9: suppression records are workspace-scoped. A signed-in member of
 * workspace A must not see B's suppressions, suppress into B, or delete B's
 * suppression rows — and a sweep-bounces run in A with B's mailbox id must not
 * scan (let alone act on) B's mail.
 *
 * Guards under test:
 *   - SuppressionService.list/suppressManually/remove run through
 *     withWorkspace(workspaceId, …) with an explicit workspaceId predicate, so
 *     B's rows are invisible + un-actionable from A (remove returns false → 404
 *     at the controller).
 *   - SuppressionController routes the request through
 *     MembershipService.assertCanReviewInbox: an active member of A asking for
 *     B's workspace is refused with 403 (fail closed, regardless of the
 *     tenancy flag).
 *   - sweepHardBounces resolves B's mailbox id inside A → "Sovereign mailbox
 *     not found in this workspace" (404) and scans nothing.
 */
// Integration DB URL (verify Postgres). Overridable via TEST_DATABASE_URL (CI service container);
// defaults to the historical verify DB so local runs are unchanged.
const DB_URL = TEST_DATABASE_URL;

let seq = 0;

function fresh(tag: string): string {
  seq += 1;
  return `${tag}-${Date.now().toString(36)}-${seq}`;
}

describe('SuppressionService/SuppressionController — signed-in cross-workspace isolation (ISO-EO-9, integration)', () => {
  let prisma: PrismaService;
  let service: SuppressionService;
  let controller: SuppressionController;
  const A = randomUUID();
  const B = randomUUID();
  const UC_A = 'uc-iso-eo9-a';
  const UC_B = 'uc-iso-eo9-b';
  let memberA: User;
  let memberB: User;
  let mbB: string;

  const makeUser = async (tag: string): Promise<User> =>
    prisma.user.create({
      data: {
        id: fresh(tag),
        keycloakId: `kc-${fresh(tag)}`,
        email: `${fresh(tag)}@iso-eo9.test`,
        username: `iso-${fresh(tag)}`,
      },
    });

  const addMember = (workspaceId: string, user: User, role: WorkspaceRole) =>
    prisma.membership.create({
      data: { userKey: user.keycloakId!, workspaceId, role, status: MembershipStatus.ACTIVE },
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    for (const [id, slug] of [
      [A, `iso-eo9-a-${seq}`],
      [B, `iso-eo9-b-${seq}`],
    ]) {
      await prisma.workspace.upsert({
        where: { id },
        update: {},
        create: { id, slug, displayName: slug },
      });
    }
    memberA = await makeUser('member-a');
    memberB = await makeUser('member-b');
    await addMember(A, memberA, WorkspaceRole.OWNER);
    await addMember(B, memberB, WorkspaceRole.OWNER);
    service = new SuppressionService(prisma, new ConfigService());
    controller = new SuppressionController(service, new MembershipService(prisma, new ConfigService()));
    mbB = (
      await prisma.mailboxAccount.create({
        data: { workspaceId: B, emailAddress: `desk-b-${seq}@iso-eo9.test`, isDefault: true },
      })
    ).id;
  });

  afterAll(async () => {
    if (!prisma) return;
    // S6: delete children before workspaces.
    for (const id of [A, B]) {
      await prisma.suppressedRecipient.deleteMany({ where: { workspaceId: id } });
      await prisma.mailboxAccount.deleteMany({ where: { workspaceId: id } });
      await prisma.membership.deleteMany({ where: { workspaceId: id } });
      await prisma.workspace.deleteMany({ where: { id } });
    }
    await prisma.user.deleteMany({ where: { email: { endsWith: '@iso-eo9.test' } } });
    await prisma.$disconnect();
  });

  it('A never sees B suppressions; suppressing from A never lands in B', async () => {
    seq += 1;
    const onlyInB = `bounced-${seq}@iso-eo9.test`;
    const inB = await service.suppressManually(B, UC_B, onlyInB);
    expect(inB.email).toBe(onlyInB);

    const listA = await service.list(A, UC_A, {});
    expect(listA.map((v) => v.email)).not.toContain(onlyInB);
    const listB = await service.list(B, UC_B, {});
    expect(listB.map((v) => v.email)).toContain(onlyInB);

    // A suppresses its own address: the row lands in A only.
    seq += 1;
    const onlyInA = `bounced-${seq}@iso-eo9.test`;
    const inA = await service.suppressManually(A, UC_A, onlyInA);
    expect(inA.email).toBe(onlyInA);
    const cross = await prisma.suppressedRecipient.findMany({ where: { email: onlyInA } });
    expect(cross.map((r) => r.workspaceId)).toEqual([A]);
  });

  it('A cannot delete a suppression that lives in B (remove → false → 404)', async () => {
    const inB = (
      await service.suppressManually(B, UC_B, `do-not-${seq}@iso-eo9.test`)
    );
    expect(await service.remove(A, UC_A, inB.id)).toBe(false);
    const stillB = await prisma.suppressedRecipient.findFirst({ where: { id: inB.id } });
    expect(stillB).not.toBeNull();
    expect(stillB!.workspaceId).toBe(B);
  });

  it('the controller refuses an A member acting on B (403) and a foreign suppression id (404)', async () => {
    type SessionUser = User & { __ucUid?: string | null; __humanSession?: boolean };
    const userA = { ...memberA, __ucUid: UC_A, __humanSession: true } as SessionUser;
    const userB = { ...memberB, __ucUid: UC_B, __humanSession: true } as SessionUser;

    // The workspace fence (assertCanReviewInbox) lives in the membership
    // service; the @UseGuards(...) decorators are framework-layer and are not
    // run by a service-level call. __humanSession is the positive human
    // evidence that assertHumanApproval (and the @HumanSessionOnly decorator)
    // checks in the controller body — the workspace fence under test is the
    // membership one, exercised here at the controller level.
    //
    // S1: seed B's row FIRST so the assertion below is not vacuous — if the
    // guard leaked, B's row would appear in A's list and the test goes red.
    //
    // list() does NOT call assertCanReviewInbox in the controller body; the
    // workspace fence on GET is the WorkspaceMembershipGuard (framework-layer,
    // not run at the service level). At the service level, SuppressionService.list
    // uses withWorkspace(workspaceId, ...) with an explicit workspaceId predicate,
    // so B's rows are invisible to a caller resolved into A.
    //
    // We exercise the service-level fence here (the actual guard): A's list
    // through A's workspace never contains B's seeded row.
    const inB = (await service.suppressManually(B, UC_B, `gone-${seq}@iso-eo9.test`));
    const listA = await service.list(A, UC_A, {});
    expect(listA.map((v: { email: string }) => v.email)).not.toContain(inB.email);

    await expect(
      controller.create(B, userA, { email: `x-${seq}@iso-eo9.test` }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    await expect(
      controller.remove(B, userA, inB.id),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // Inside A, B's suppression id is unknown → 404, B's row untouched.
    await expect(controller.remove(A, userA, inB.id)).rejects.toMatchObject({ status: 404 });
    expect(await prisma.suppressedRecipient.findFirst({ where: { id: inB.id } })).not.toBeNull();

    // The owner of B can remove B's row — the fence is per-workspace, not global.
    await expect(controller.remove(B, userB, inB.id)).resolves.toEqual({ ok: true });
    expect(await prisma.suppressedRecipient.findFirst({ where: { id: inB.id } })).toBeNull();
  });

  it('sweep-bounces in A with B mailbox id: refuses (404) and scans nothing', async () => {
    const userA = { ...memberA, __ucUid: UC_A } as never;
    await expect(
      controller.sweepBounces(A, userA, { mailbox_id: mbB, since_days: 7, dry_run: true }),
    ).rejects.toMatchObject({ status: 404 });

    // A sweep of A's own workspace (no mailbox filter) runs cleanly and adds
    // nothing — proof the refusal above is the workspace fence, not a broken sweep.
    const own = await controller.sweepBounces(A, userA, { since_days: 7, dry_run: true });
    expect(own.scanned).toBe(0);
    expect(own.added).toBe(0);
  });
});
