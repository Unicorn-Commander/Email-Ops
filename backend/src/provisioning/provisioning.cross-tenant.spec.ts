import { randomUUID } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import {
  MembershipStatus,
  ProvisioningMode,
  ProvisioningRequestState,
  WorkspaceRole,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { ProvisioningPolicyService } from './provisioning-policy.service';
import { ProvisioningRequestsService } from './provisioning-requests.service';
import { MailboxAccountsService } from '../mailbox-accounts/mailbox-accounts.service';
import { AgentsService } from '../agents/agents.service';

/**
 * ISO-EO-8: the provisioning plane (policy upsert + request approve/reject) is
 * fenced to the caller's OWN workspace. A signed-in member of workspace A must
 * not be able to approve or reject a provisioning request that lives in
 * workspace B: the claim is a conditional UPDATE predicated on BOTH id and
 * workspaceId, so a foreign request resolves to 404 and B's row is never
 * mutated (it stays PENDING, never APPROVED/REJECTED/APPLIED). The policy
 * surface is the same: PUT of workspace B's policy under workspace A leaves B's
 * policy row untouched.
 *
 * Integration: real Postgres, two workspaces, real services.
 */
const DB_URL = TEST_DATABASE_URL;

describe('provisioning plane — cross-tenant fence (integration)', () => {
  const tag = randomUUID().slice(0, 4);
  const A = `0190a000-7e57-7000-8000-00000000pr${tag}a`;
  const B = `0190a000-7e57-7000-8000-00000000pr${tag}b`;
  const uidA = `pr-user-a-${tag}`;
  const uidB = `pr-user-b-${tag}`;

  let prisma: PrismaService;
  let requests: ProvisioningRequestsService;
  let policyA: ProvisioningPolicyService;
  let requestId: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.createMany({
      data: [
        { id: A, slug: `xt-pr-a-${tag}`, displayName: 'XT PR A' },
        { id: B, slug: `xt-pr-b-${tag}`, displayName: 'XT PR B' },
      ],
    });
    await prisma.membership.createMany({
      data: [
        { userKey: uidA, workspaceId: A, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
        { userKey: uidB, workspaceId: B, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
      ],
    });
    // B's policy row is seeded with known, non-default values so the cross-
    // tenant PUT probe (and the red-on-break check) compares FIELD VALUES, not
    // row presence. approverMinRole=OWNER lets the B OWNER approve in the
    // positive control (the default Balanced policy would 403 them).
    const policyService = new ProvisioningPolicyService(prisma);
    await policyService.setPolicy(B, uidB, {
      humanMailboxCreateMode: ProvisioningMode.OPEN,
      approverMinRole: WorkspaceRole.OWNER,
    });
    const mailboxes = new MailboxAccountsService(prisma, {} as never, {} as never);
    const agents = new AgentsService(prisma);
    requests = new ProvisioningRequestsService(
      prisma,
      new ProvisioningPolicyService(prisma),
      mailboxes,
      agents,
    );
    policyA = new ProvisioningPolicyService(prisma);

    const req = await prisma.mailboxProvisioningRequest.create({
      data: {
        workspaceId: B,
        kind: 'AGENT',
        action: 'create',
        state: ProvisioningRequestState.PENDING,
        payload: { key: `xt-probe-${tag}`, displayName: 'XT probe agent' } as never,
        summary: 'Cross-tenant probe request',
        requestedByUcUid: uidB,
      },
    });
    requestId = req.id;
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.agentActionEvent.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.agentGrant.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.agent.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.mailboxProvisioningRequest.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.provisioningPolicy.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.membership.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.workspace.deleteMany({ where: { id: { in: [A, B] } } });
    await prisma.$disconnect();
  });

  // Order-independence: the positive-control test below MOVES the shared B
  // request row out of PENDING (approve/reject claim it), so every test
  // re-creates a fresh B request for itself and the shared row is restored to
  // PENDING (or dropped) in afterEach. A failed assertion cannot cascade:
  // cleanup runs whether or not the test's expectations held.
  const seedBRequest = async () => {
    const req = await prisma.mailboxProvisioningRequest.create({
      data: {
        workspaceId: B,
        kind: 'AGENT',
        action: 'create',
        state: ProvisioningRequestState.PENDING,
        payload: { key: `xt-probe-${tag}`, displayName: 'XT probe agent' } as never,
        summary: 'Cross-tenant probe request',
        requestedByUcUid: uidB,
      },
    });
    return req.id;
  };

  afterEach(async () => {
    if (!prisma) return;
    // Remove any agent the positive control applied to B.
    await prisma.agentActionEvent.deleteMany({ where: { workspaceId: B } });
    await prisma.agent.deleteMany({ where: { workspaceId: B } });
    // Restore the shared row: PENDING, unreviewed, unapplied, unfailed —
    // whatever state the test (or a failure) left it in.
    await prisma.mailboxProvisioningRequest
      .updateMany({
        where: { id: requestId },
        data: {
          state: ProvisioningRequestState.PENDING,
          reviewedByUcUid: null,
          reviewedAt: null,
          reviewNote: null,
          appliedRefId: null,
          appliedAt: null,
          failureReason: null,
        },
      })
      .catch(() => undefined);
  });

  it('workspace A admin cannot approve a workspace B request; it stays PENDING', async () => {
    const probeId = await seedBRequest();
    await expect(
      requests.approve(A, uidA, WorkspaceRole.OWNER, probeId),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await prisma.mailboxProvisioningRequest.findUnique({ where: { id: probeId } })).toMatchObject({
      workspaceId: B,
      state: ProvisioningRequestState.PENDING,
      reviewedByUcUid: null,
    });
    // And nothing was applied to B.
    expect(
      await prisma.agent.count({ where: { workspaceId: B, key: `xt-probe-${tag}` } }),
    ).toBe(0);
  });

  it('workspace A admin cannot reject a workspace B request; it stays PENDING', async () => {
    const probeId = await seedBRequest();
    await expect(
      requests.reject(A, uidA, WorkspaceRole.OWNER, probeId, 'nope'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await prisma.mailboxProvisioningRequest.findUnique({ where: { id: probeId } })).toMatchObject({
      workspaceId: B,
      state: ProvisioningRequestState.PENDING,
      reviewedByUcUid: null,
      reviewNote: null,
    });
  });

  it('workspace B admin CAN approve the request (positive control)', async () => {
    // Positive control: the fence is workspace-scoped, not a blanket deny.
    // Uses the shared row (it is PENDING by construction: the two probes above
    // used their own rows and the afterEach restores this one).
    const approved = await requests.approve(B, uidB, WorkspaceRole.OWNER, requestId);
    expect(approved.state).toBe(ProvisioningRequestState.APPLIED);
    expect(
      await prisma.agent.findFirst({ where: { workspaceId: B, key: `xt-probe-${tag}` } }),
    ).toBeTruthy();
    // afterEach removes the applied agent and restores the row to PENDING.
  });

  it('PUT of workspace B policy under workspace A leaves B policy fields untouched', async () => {
    // B's policy row (seeded in beforeAll with known non-default values) is
    // the comparison baseline.
    const bBefore = await prisma.provisioningPolicy.findUnique({ where: { workspaceId: B } });
    expect(bBefore).not.toBeNull();
    expect(bBefore!.humanMailboxCreateMode).toBe(ProvisioningMode.OPEN);
    expect(bBefore!.approverMinRole).toBe(WorkspaceRole.OWNER);

    // A admin writes A's policy (legit) — two upserts, same surface the
    // controller PUT routes to.
    await policyA.setPolicy(A, uidA, {
      humanMailboxCreateMode: ProvisioningMode.OPEN,
    });
    const view = await policyA.setPolicy(A, uidA, {
      agentCreateMode: ProvisioningMode.ADMIN_ONLY,
    });
    expect(view.is_default).toBe(false);
    expect(
      await prisma.provisioningPolicy.findUnique({ where: { workspaceId: A } }),
    ).toBeTruthy();

    // B's row exists still and EVERY seeded field is byte-identical: the
    // upsert is workspace-scoped, so a PUT under A can neither create nor
    // change a row in B (a row-existence check alone would pass even if the
    // upsert clobbered B's fields — compare the values; the id is the
    // workspaceId by the model's @@id, so it is asserted separately).
    const bAfter = await prisma.provisioningPolicy.findUnique({ where: { workspaceId: B } });
    expect(bAfter).not.toBeNull();
    expect(bAfter!.workspaceId).toBe(B);
    expect({
      humanMailboxCreateMode: bAfter!.humanMailboxCreateMode,
      humanMailboxEditMode: bAfter!.humanMailboxEditMode,
      agentMailboxCreateMode: bAfter!.agentMailboxCreateMode,
      agentMailboxEditMode: bAfter!.agentMailboxEditMode,
      agentCreateMode: bAfter!.agentCreateMode,
      agentEditMode: bAfter!.agentEditMode,
      approverMinRole: bAfter!.approverMinRole,
      allowSelfServiceOwnMailbox: bAfter!.allowSelfServiceOwnMailbox,
      maxMailboxesPerWorkspace: bAfter!.maxMailboxesPerWorkspace,
      maxAgentsPerWorkspace: bAfter!.maxAgentsPerWorkspace,
      updatedByUcUid: bAfter!.updatedByUcUid,
    }).toEqual({
      humanMailboxCreateMode: bBefore!.humanMailboxCreateMode,
      humanMailboxEditMode: bBefore!.humanMailboxEditMode,
      agentMailboxCreateMode: bBefore!.agentMailboxCreateMode,
      agentMailboxEditMode: bBefore!.agentMailboxEditMode,
      agentCreateMode: bBefore!.agentCreateMode,
      agentEditMode: bBefore!.agentEditMode,
      approverMinRole: bBefore!.approverMinRole,
      allowSelfServiceOwnMailbox: bBefore!.allowSelfServiceOwnMailbox,
      maxMailboxesPerWorkspace: bBefore!.maxMailboxesPerWorkspace,
      maxAgentsPerWorkspace: bBefore!.maxAgentsPerWorkspace,
      updatedByUcUid: bBefore!.updatedByUcUid,
    });
  });
});
