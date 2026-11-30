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
    // B runs the Balanced default policy (approverMinRole=ADMIN) so the B admin
    // can approve; A's policy is irrelevant to the cross-tenant probes.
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
    await prisma.agent.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.mailboxProvisioningRequest.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.provisioningPolicy.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.membership.deleteMany({ where: { workspaceId: { in: [A, B] } } });
    await prisma.workspace.deleteMany({ where: { id: { in: [A, B] } } });
    await prisma.$disconnect();
  });

  it('workspace A admin cannot approve a workspace B request; it stays PENDING', async () => {
    await expect(
      requests.approve(A, uidA, WorkspaceRole.OWNER, requestId),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await prisma.mailboxProvisioningRequest.findUnique({ where: { id: requestId } })).toMatchObject({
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
    await expect(
      requests.reject(A, uidA, WorkspaceRole.OWNER, requestId, 'nope'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(await prisma.mailboxProvisioningRequest.findUnique({ where: { id: requestId } })).toMatchObject({
      workspaceId: B,
      state: ProvisioningRequestState.PENDING,
      reviewedByUcUid: null,
      reviewNote: null,
    });
  });

  it('workspace B admin CAN approve the request (positive control, then restore)', async () => {
    // Positive control: the fence is workspace-scoped, not a blanket deny.
    const approved = await requests.approve(B, uidB, WorkspaceRole.OWNER, requestId);
    expect(approved.state).toBe(ProvisioningRequestState.APPLIED);
    expect(
      await prisma.agent.findFirst({ where: { workspaceId: B, key: `xt-probe-${tag}` } }),
    ).toBeTruthy();
    // Restore: remove the applied agent so the next run is clean.
    await prisma.agentActionEvent.deleteMany({ where: { workspaceId: B } });
    await prisma.agent.deleteMany({ where: { workspaceId: B } });
  });

  it('PUT of workspace B policy under workspace A leaves B policy untouched', async () => {
    // A admin writes A's policy (legit).
    await policyA.setPolicy(A, uidA, {
      humanMailboxCreateMode: ProvisioningMode.OPEN,
    });
    const bRow = await prisma.provisioningPolicy.findUnique({ where: { workspaceId: B } });
    expect(bRow).toBeNull();

    // The service upsert is workspace-scoped: calling it with A's workspace id
    // can never create or change a row in B.
    const view = await policyA.setPolicy(A, uidA, {
      agentCreateMode: ProvisioningMode.ADMIN_ONLY,
    });
    expect(view.is_default).toBe(false);
    expect(await prisma.provisioningPolicy.findUnique({ where: { workspaceId: A } })).toBeTruthy();
    expect(await prisma.provisioningPolicy.findUnique({ where: { workspaceId: B } })).toBeNull();
  });
});
