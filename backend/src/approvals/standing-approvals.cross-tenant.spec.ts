import { randomUUID } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import { User, MembershipStatus, WorkspaceRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { StandingApprovalsService } from './standing-approvals.service';
import { standingBinding, standingTemplateSha256, standingTemplate, DAY_MS } from './standing-approval';
import { WithWorkspaceClaim } from '../common/workspace/workspace.util';

/**
 * ISO-EO-6: standing-approval review (approve/revoke) and request are fenced to
 * the caller's OWN workspace + visible mailboxes. A signed-in human member of
 * workspace A must not be able to approve, revoke, list, or even request against
 * a standing approval / mailbox that lives in workspace B: the row lookup is
 * workspace-scoped (404) and the mailbox fence rejects foreign ids, so B's rows
 * are never mutated (no approval, no revocation, no new pending request).
 *
 * Integration: real Postgres, two workspaces, real services.
 */
const DB_URL = TEST_DATABASE_URL;

describe('StandingApprovalsService — cross-tenant fence (integration)', () => {
  const tag = randomUUID().slice(0, 4);
  const A = `0190a000-7e57-7000-8000-00000000st${tag}a`;
  const B = `0190a000-7e57-7000-8000-00000000st${tag}b`;
  const uidA = `st-user-a-${tag}`;
  const uidB = `st-user-b-${tag}`;
  const campaignKey = `xt-campaign-${tag}`;
  const mailboxAddrB = 'shared@st-b.test';
  // A holds a mailbox with the SAME address as B's: if the fence were mailbox
  // visibility alone (no workspace predicate), A's scope would include this
  // address and the cross-tenant attempts below would succeed. The 404s prove
  // the workspaceId predicate, not mere mailbox invisibility.

  let prisma: PrismaService;
  let service: StandingApprovalsService;

  const definition = standingTemplate({
    bodyTemplate: 'Hello {first_name},\nA cross-tenant standing probe.',
    subjects: ['Cross-tenant standing probe'],
  });
  const templateSha256 = standingTemplateSha256(definition);
  const expiresAt = new Date(Date.now() + 10 * DAY_MS);

  const human = (uid: string): User =>
    ({
      id: `local-${uid}`,
      keycloakId: uid,
      email: `${uid}@st.test`,
      username: uid,
      isActive: true,
      __humanSession: true,
    }) as unknown as WithWorkspaceClaim as User;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.createMany({
      data: [
        { id: A, slug: `xt-st-a-${tag}`, displayName: 'XT ST A' },
        { id: B, slug: `xt-st-b-${tag}`, displayName: 'XT ST B' },
      ],
    });
    await prisma.membership.createMany({
      data: [
        { userKey: uidA, workspaceId: A, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
        { userKey: uidB, workspaceId: B, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
      ],
    });
    // B's campaign mailbox + A's SAME-ADDRESS mailbox (see mailboxAddrB note).
    await prisma.mailboxAccount.createMany({
      data: [
        { workspaceId: B, emailAddress: mailboxAddrB },
        { workspaceId: A, emailAddress: mailboxAddrB },
      ],
    });
    service = new StandingApprovalsService(prisma, {} as never, {} as never);
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.standingApprovalUse.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.standingApproval.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.approvalLink.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.mailboxAccount.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.membership.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.workspace.deleteMany({ where: { id: { in: [A, B] } } });
    await prisma.$disconnect();
  });

  // Order-independence: a failed assertion must not leave B's approvals
  // behind and cascade into the next test (the campaign key is shared).
  // Per-test cleanup runs after EVERY test, pass or fail.
  afterEach(async () => {
    if (!prisma) return;
    await prisma.standingApprovalUse.deleteMany({ where: { workspaceId: B } });
    await prisma.standingApproval.deleteMany({ where: { workspaceId: B } });
  });

  const seedBPending = async (overrides: {
    approvedAt?: Date;
    approvedBy?: string;
    revokedAt?: Date;
    revokedBy?: string;
  } = {}) => {
    const mailbox = await prisma.mailboxAccount.findFirst({
      where: { workspaceId: B, emailAddress: mailboxAddrB },
    });
    await prisma.standingApproval.create({
      data: {
        id: randomUUID(),
        workspaceId: B,
        campaignKey,
        mailboxId: mailbox!.id,
        fromAddress: mailboxAddrB,
        templateSha256,
        bodyTemplate: definition.bodyTemplate,
        placeholderRules: definition.placeholderRules as never,
        optionalLines: definition.optionalLines as never,
        subjects: definition.subjects,
        recipientRules: { blockedDomains: [], allowedDomains: [] } as never,
        capPerDay: 5,
        expiresAt,
        createdBy: uidB,
        approvedAt: overrides.approvedAt ?? null,
        approvedBy: overrides.approvedBy ?? null,
        revokedAt: overrides.revokedAt ?? null,
        revokedBy: overrides.revokedBy ?? null,
      },
    });
  };

  it('workspace A cannot approve workspace B pending standing approval; row stays pending', async () => {
    await seedBPending();
    const row = await prisma.standingApproval.findFirst({
      where: { workspaceId: B, campaignKey },
    });
    expect(row).toBeTruthy();
    const binding = standingBinding(row!);
    await expect(
      service.approve(A, human(uidA), row!.id, binding.definitionSha256),
    ).rejects.toBeInstanceOf(NotFoundException);
    // The B row is field-identical: a fence-less approve would have stamped
    // approvedAt/approvedBy (red on break).
    const after = await prisma.standingApproval.findUnique({ where: { id: row!.id } });
    expect(after!.workspaceId).toBe(B);
    expect(after!.approvedAt).toBeNull();
    expect(after!.approvedBy).toBeNull();
    expect(after!.revokedAt).toBeNull();
    expect(after!.revokedBy).toBeNull();
    expect(after!.capPerDay).toBe(row!.capPerDay);
  });

  it('workspace A cannot revoke a workspace B approved standing approval; row stays approved', async () => {
    await seedBPending({ approvedAt: new Date(), approvedBy: uidB });
    const row = await prisma.standingApproval.findFirst({
      where: { workspaceId: B, campaignKey },
    });
    await expect(service.revoke(A, human(uidA), row!.id)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    // The B row is field-identical: a fence-less revoke would have stamped
    // revokedAt/revokedBy (red on break).
    const after = await prisma.standingApproval.findUnique({ where: { id: row!.id } });
    expect(after!.workspaceId).toBe(B);
    expect(after!.approvedAt).toBeInstanceOf(Date);
    expect(after!.approvedBy).toBe(uidB);
    expect(after!.revokedAt).toBeNull();
    expect(after!.revokedBy).toBeNull();
  });

  it('workspace A cannot list workspace B standing approvals', async () => {
    await seedBPending();
    const rows = await service.list(A, human(uidA));
    expect(rows.map((r: { campaignKey: string }) => r.campaignKey)).not.toContain(campaignKey);
  });

  it('workspace A cannot request a standing approval against a workspace B mailbox', async () => {
    const mailbox = await prisma.mailboxAccount.findFirst({
      where: { workspaceId: B, emailAddress: mailboxAddrB },
    });
    const countBefore = await prisma.standingApproval.count({ where: { workspaceId: B } });
    await expect(
      service.request(A, human(uidA), {
        campaign_key: campaignKey,
        mailbox_id: mailbox!.id,
        body_template: definition.bodyTemplate,
        subject: definition.subjects[0],
        cap_per_day: 5,
        expires_at: expiresAt.toISOString(),
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await prisma.standingApproval.count({ where: { workspaceId: B } })).toBe(countBefore);
  });

  // EO-ISO-FU-1a: prove the workspaceId predicate in loadVisible
  // (standing-approvals.service.ts:229/232, the `findFirst({ where: { id,
  // workspaceId } })` row lookup) is the ONLY thing that can 404 a B approval.
  // The id-scope is stubbed out (assertMailboxVisible resolves, so even B's
  // mailbox is "visible" to A), so WITHOUT the workspaceId predicate A would
  // load B's row and the (stubbed) fence would let it through: approve would
  // not 404. WITH the predicate, the lookup returns null and loadVisible 404s
  // before the fence runs. Red on removal of the predicate (approve no longer
  // rejects with NotFoundException: it reaches approveInTx's pending gate and
  // throws ConflictException, or stamps approvedAt if the definition sha256
  // binds; the row is never 404'd by scope).
  it('loadVisible 404s on a B approval the id-scope would allow (workspace predicate proven)', async () => {
    // B's pending approval pointing at B's campaign mailbox.
    await seedBPending();
    const row = await prisma.standingApproval.findFirst({
      where: { workspaceId: B, campaignKey },
    });
    expect(row).toBeTruthy();
    // Stub the id-scope: every mailbox is visible to A. The ONLY fence left
    // that can 404 is the workspaceId predicate in loadVisible's row lookup.
    const scopeModule = await import('../common/mailbox/mailbox-scope');
    const assertSpy = jest
      .spyOn(scopeModule, 'assertMailboxVisible')
      .mockResolvedValue(undefined);
    try {
      // A cannot approve B's pending approval: loadVisible 404s on the
      // workspaceId predicate (the row is in B, not A) BEFORE the (stubbed)
      // fence runs.
      const binding = standingBinding(row!);
      await expect(
        service.approve(A, human(uidA), row!.id, binding.definitionSha256),
      ).rejects.toBeInstanceOf(NotFoundException);
      // The B row is field-identical: without the predicate A would reach the
      // approve path (red run: ConflictException from the pending gate, no
      // 404), never a 404 from scope.
      const after = await prisma.standingApproval.findUnique({ where: { id: row!.id } });
      expect(after!.workspaceId).toBe(B);
      expect(after!.approvedAt).toBeNull();
      expect(after!.approvedBy).toBeNull();
      expect(after!.revokedAt).toBeNull();
      expect(after!.revokedBy).toBeNull();
      expect(after!.capPerDay).toBe(row!.capPerDay);
      // The fence was never consulted: the 404 is the predicate's, not the
      // id-scope's. (If the lookup had loaded B's row, assertMailboxVisible
      // would have run and the spy would show it.)
      expect(assertSpy).not.toHaveBeenCalled();
    } finally {
      assertSpy.mockRestore();
    }
  });
});
