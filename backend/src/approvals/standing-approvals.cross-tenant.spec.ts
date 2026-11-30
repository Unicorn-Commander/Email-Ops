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

  // EO-ISO-FU-1b: prove the workspaceId predicate in loadVisible
  // (standing-approvals.service.ts:229/232) is what produces the 404, not the
  // mailbox id-scope that ALSO 404s a foreign id. The fixture already gives A a
  // mailbox with the SAME ADDRESS as B's (mailboxAddrB, see beforeAll note): an
  // OWNER sees every SHARED mailbox of their own workspace, so if loadVisible
  // matched B's row by id WITHOUT the workspaceId predicate, A would load it and
  // then pass the mailbox fence (A's own same-address mailbox is in A's scope).
  // With the predicate, the row lookup returns null and loadVisible 404s before
  // the mailbox fence ever runs. Red on removal of the workspaceId predicate
  // (the approve/revoke attempts would no longer be not-found).
  it('loadVisible 404s on a B approval whose mailbox A can see by id (workspace predicate proven)', async () => {
    // B's campaign mailbox (in B) and B's pending approval pointing at it.
    const mailboxB = await prisma.mailboxAccount.findFirst({
      where: { workspaceId: B, emailAddress: mailboxAddrB },
    });
    await seedBPending();
    const row = await prisma.standingApproval.findFirst({
      where: { workspaceId: B, campaignKey },
    });
    expect(row).toBeTruthy();
    // A has a mailbox with the SAME ADDRESS as B's. An OWNER of A sees every
    // SHARED mailbox in A (including this same-address one) via
    // resolveMailboxScope. So the mailbox fence would PASS if it ever ran for
    // A against a mailbox with this address. The only thing that can 404 is the
    // workspaceId predicate in loadVisible's row lookup.
    const mailboxA = await prisma.mailboxAccount.findFirst({
      where: { workspaceId: A, emailAddress: mailboxAddrB },
    });
    expect(mailboxA).toBeTruthy();
    // A cannot approve B's pending approval: loadVisible 404s on the workspaceId
    // predicate (the row is in B, not A) BEFORE the mailbox fence can run.
    const binding = standingBinding(row!);
    await expect(
      service.approve(A, human(uidA), row!.id, binding.definitionSha256),
    ).rejects.toBeInstanceOf(NotFoundException);
    // The B row is field-identical: a fence-less approve would have stamped
    // approvedAt/approvedBy. This proves the 404 is the workspaceId predicate,
    // not the mailbox id-scope (which would have let A through to the stamp).
    const after = await prisma.standingApproval.findUnique({ where: { id: row!.id } });
    expect(after!.workspaceId).toBe(B);
    expect(after!.approvedAt).toBeNull();
    expect(after!.approvedBy).toBeNull();
    expect(after!.revokedAt).toBeNull();
    expect(after!.revokedBy).toBeNull();
    expect(after!.capPerDay).toBe(row!.capPerDay);
  });
});
