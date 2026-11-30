import { PrismaService } from '../prisma/prisma.service';
import { randomUUID } from 'crypto';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { MembershipService } from '../common/workspace/membership.service';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { AgentsService } from './agents.service';
import { AgentsController } from './agents.controller';
import { ProvisioningPolicyService } from '../provisioning/provisioning-policy.service';

/**
 * ISO-EO-4: a signed-in member of workspace A must not be able to see, update,
 * pause/resume, or bind/unbind the mailboxes of an agent that lives in
 * workspace B — and a create in A must never wire A's agent to B's mailbox.
 *
 * The fence under test is the explicit workspaceId predicate inside every
 * AgentsService read/mutation (RLS is inert under the owner role today, so the
 * predicate is the real guard): a foreign agent id resolves to null → 404 at
 * the controller, and the mailbox binding validates the mailbox against the
 * caller's OWN workspace before touching the AgentMailbox join.
 */
// Integration DB URL (verify Postgres). Overridable via TEST_DATABASE_URL (CI service container);
// defaults to the historical verify DB so local runs are unchanged.
const DB_URL = TEST_DATABASE_URL;

let seq = 0;

function fresh(tag: string): string {
  seq += 1;
  return `${tag}-${Date.now().toString(36)}-${seq}`;
}

describe('AgentsService — signed-in cross-workspace isolation (ISO-EO-4, integration)', () => {
  let prisma: PrismaService;
  let svc: AgentsService;
  let controller: AgentsController;
  const A = randomUUID();
  const B = randomUUID();
  const UC_A = 'uc-iso-eo4-a';
  const UC_B = 'uc-iso-eo4-b';
  let agentAId: string;
  let mbA: string;
  let mbB: string;

  const makeUser = async (tag: string): Promise<User> =>
    prisma.user.create({
      data: {
        id: fresh(tag),
        keycloakId: `kc-${fresh(tag)}`,
        email: `${fresh(tag)}@iso-eo4.test`,
        username: `iso-${fresh(tag)}`,
      },
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    for (const [id, slug] of [
      [A, `iso-eo4-a-${seq}`],
      [B, `iso-eo4-b-${seq}`],
    ]) {
      await prisma.workspace.upsert({
        where: { id },
        update: {},
        create: { id, slug, displayName: slug },
      });
    }
    svc = new AgentsService(prisma);
    controller = new AgentsController(svc, new ProvisioningPolicyService(prisma));
    // A membership in B exists so that ANY path resolving a role for the B
    // fixture does not 403 on missing membership; the isolation under test is
    // the workspace fence, not the membership gate.
    const ownerB = await makeUser('owner-b');
    await prisma.membership.create({
      data: {
        userKey: ownerB.keycloakId!,
        workspaceId: B,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
      },
    });
    agentAId = (
      await prisma.agent.create({
        data: { workspaceId: A, key: fresh('agent-a'), displayName: 'Agent A' },
      })
    ).id;
    mbA = (
      await prisma.mailboxAccount.create({
        data: { workspaceId: A, emailAddress: `agent-a-${seq}@iso-eo4.test`, isDefault: true },
      })
    ).id;
    mbB = (
      await prisma.mailboxAccount.create({
        data: { workspaceId: B, emailAddress: `agent-b-${seq}@iso-eo4.test`, isDefault: true },
      })
    ).id;
  });

  afterAll(async () => {
    if (!prisma) return;
    // S6: delete children before workspaces.
    for (const id of [A, B]) {
      await prisma.agentMailbox.deleteMany({ where: { workspaceId: id } });
      await prisma.agentActionEvent.deleteMany({ where: { workspaceId: id } });
      await prisma.agent.deleteMany({ where: { workspaceId: id } });
      await prisma.mailboxAccount.deleteMany({ where: { workspaceId: id } });
      await prisma.membership.deleteMany({ where: { workspaceId: id } });
      await prisma.workspace.deleteMany({ where: { id } });
    }
    await prisma.user.deleteMany({ where: { email: { endsWith: '@iso-eo4.test' } } });
    await prisma.$disconnect();
  });

  it('a member of A cannot list, fetch, update, pause or resume B agents', async () => {
    const agentB = await prisma.agent.create({
      data: { workspaceId: B, key: fresh('agent-b'), displayName: 'Agent B' },
    });

    // B is not in A's fleet view.
    const listA = await svc.listAgents(A, UC_A);
    expect(listA.map((a) => a.id)).toContain(agentAId);
    expect(listA.map((a) => a.id)).not.toContain(agentB.id);

    // Fetching B's agent by id through A resolves to null (→ 404 at the controller).
    expect(await svc.getAgent(A, UC_A, agentB.id)).toBeNull();

    // Every mutation of B's agent through A is a no-op (null → 404), and the row
    // is untouched.
    expect(
      await svc.updateAgent(A, UC_A, agentB.id, { displayName: 'hijacked' }),
    ).toBeNull();
    expect(await svc.setPaused(A, UC_A, agentB.id, true)).toBeNull();
    expect(await svc.setPaused(A, UC_A, agentB.id, false)).toBeNull();
    const stillB = await prisma.agent.findFirst({ where: { id: agentB.id } });
    expect(stillB!.displayName).toBe('Agent B');
    expect(stillB!.paused).toBe(false);
  });

  it('A cannot bind or unbind B agent mailboxes; B cannot bind A mailboxes', async () => {
    const agentB = await prisma.agent.findFirstOrThrow({ where: { workspaceId: B } });

    // A tries to grant B's agent access to B's mailbox (cross-tenant grant).
    // The fence fires at the agent lookup first (agentVisibleWhere): a foreign
    // agent id inside A resolves to null → 404 at the controller, before the
    // mailbox check is even reached.
    expect(await svc.bindMailbox(A, UC_A, agentB.id, { mailboxAccountId: mbB })).toBeNull();
    expect(await svc.unbindMailbox(A, UC_A, agentB.id, mbB)).toBeNull();

    // The mailbox fence itself: even with an A-VISIBLE agent, wiring it to B's
    // mailbox is refused (400) and no binding row is written.
    const ownA = await prisma.agent.create({
      data: { workspaceId: A, key: fresh('agent-own'), displayName: 'Own A' },
    });
    await expect(
      svc.bindMailbox(A, UC_A, ownA.id, { mailboxAccountId: mbB }),
    ).rejects.toMatchObject({ status: 400 });
    expect(
      await prisma.agentMailbox.findMany({ where: { agentId: ownA.id } }),
    ).toEqual([]);

    // The symmetric direction: B tries to wire A's mailbox onto its own agent.
    // B's own agent (agentB) is B-visible, but mbA is not in B → 400.
    await expect(
      svc.bindMailbox(B, UC_B, agentB.id, { mailboxAccountId: mbA }),
    ).rejects.toMatchObject({ status: 400 });

    // No cross-workspace binding rows exist anywhere.
    const cross = await prisma.agentMailbox.findMany({
      where: {
        OR: [
          { workspaceId: A, mailbox: { workspaceId: B } },
          { workspaceId: B, mailbox: { workspaceId: A } },
        ],
      },
    });
    expect(cross).toEqual([]);
  });

  it('creating an agent in A with a B mailbox id is refused (400), and a valid A mailbox binds fine', async () => {
    await expect(
      svc.createAgent(A, UC_A, {
        key: fresh('agent-hijack'),
        displayName: 'Hijack',
        mailboxAccountId: mbB,
      }),
    ).rejects.toMatchObject({ status: 400 });

    const created = await svc.createAgent(A, UC_A, {
      key: fresh('agent-ok'),
      displayName: 'Legit',
      mailboxAccountId: mbA,
    });
    expect(created.mailbox_account_id).toBe(mbA);
  });

  it('the controller exposes the same fences (get/pause/update → 404 for a foreign agent)', async () => {
    const agentB = await prisma.agent.findFirstOrThrow({ where: { workspaceId: B } });
    // A signed-in human in A (the __humanSession evidence assertHumanApproval needs).
    const userA = { id: UC_A, __humanSession: true } as never;
    await expect(controller.get(A, userA, agentB.id)).rejects.toMatchObject({ status: 404 });
    await expect(
      controller.pause(A, userA, WorkspaceRole.OWNER, agentB.id),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      controller.update(A, userA, WorkspaceRole.OWNER, agentB.id, { display_name: 'hijacked' }),
    ).rejects.toMatchObject({ status: 404 });
    const stillB = await prisma.agent.findFirst({ where: { id: agentB.id } });
    expect(stillB!.displayName).not.toBe('hijacked');
  });
});
