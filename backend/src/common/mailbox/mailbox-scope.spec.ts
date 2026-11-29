import { MailboxScope, MembershipStatus, WorkspaceRole } from '@prisma/client';
import { withMailboxPrincipalScope } from './mailbox-principal';
import {
  assertMailboxVisible,
  MailboxOutOfScopeException,
  resolveMailboxScope,
  visibleMailboxIds,
} from './mailbox-scope';

describe('mailbox scope resolver', () => {
  const workspaceId = 'workspace-1';
  const human = { id: 'human-mailbox', ownerKind: 'HUMAN', ownerKey: 'member-1' };
  const otherHuman = { id: 'other-human', ownerKind: 'HUMAN', ownerKey: 'member-2' };
  const agent = { id: 'agent-mailbox', ownerKind: 'AGENT', ownerKey: 'agent-1' };
  const shared = { id: 'shared-mailbox', ownerKind: 'SHARED', ownerKey: null };
  // EO-EXP-1: a disconnected external account keeps its rows but flips active:false.
  const disconnected = {
    id: 'disconnected-mailbox',
    ownerKind: 'HUMAN',
    ownerKey: 'member-1',
    active: false,
  };
  const mailboxes = [human, otherHuman, agent, shared, disconnected];

  type Row = { id: string; ownerKind: string; ownerKey: string | null; active?: boolean };
  const inList = (cond: any, v: any) =>
    cond === undefined ||
    (cond && typeof cond === 'object' && 'in' in cond ? cond.in.includes(v) : cond === v);
  /** Evaluates the resolver's where shapes: id/ownerKind/ownerKey/active/OR/agentMailboxes. */
  function matches(row: Row, where: any, bindings: Record<string, string[]>): boolean {
    if (!where) return true;
    if (!inList(where.id, row.id)) return false;
    if (!inList(where.ownerKind, row.ownerKind)) return false;
    if (where.ownerKey !== undefined && !inList(where.ownerKey, row.ownerKey)) return false;
    // EO-EXP-1: an `active: true` filter drops a disconnected mailbox (a row
    // with no `active` field is treated as active, matching the schema default).
    if (where.active === true && row.active === false) return false;
    if (where.agentMailboxes?.some?.agentId?.in) {
      const agents: string[] = where.agentMailboxes.some.agentId.in;
      if (!agents.some((a) => (bindings[a] ?? []).includes(row.id))) return false;
    }
    if (where.OR) return where.OR.some((w: any) => matches(row, w, bindings));
    return true;
  }

  /** EO-VIS-1 grants for member-1: `mailboxGrants` ids and `agentGrants` agent ids. */
  function db(
    membership: unknown,
    grants: { mailboxIds?: string[]; agentIds?: string[]; userKey?: string } = {},
  ) {
    const agents = [{ id: 'agent-row-1', key: 'agent-1' }];
    const bindings: Record<string, string[]> = {};
    return {
      user: { findFirst: jest.fn().mockResolvedValue(null) },
      membership: {
        findUnique: jest
          .fn()
          .mockResolvedValue(
            membership
              ? { userKey: grants.userKey ?? 'member-1', ...(membership as object) }
              : null,
          ),
      },
      mailboxGrant: {
        findMany: jest.fn(async () =>
          (grants.mailboxIds ?? []).map((mailboxAccountId) => ({ mailboxAccountId })),
        ),
      },
      agentGrant: {
        findMany: jest.fn(async () => (grants.agentIds ?? []).map((agentId) => ({ agentId }))),
      },
      agent: {
        findMany: jest.fn(async (args: any) =>
          agents.filter((a) => !args.where.id || args.where.id.in.includes(a.id)),
        ),
      },
      mailboxAccount: {
        findMany: jest.fn(async (args: { where?: any }) =>
          mailboxes.filter((m) => matches(m, { ...args.where, workspaceId: undefined }, bindings)),
        ),
      },
    } as any;
  }

  it('EO-VIS-1: an ALL member without grants sees only their own HUMAN mailbox', async () => {
    const database = db({
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
      mailboxScope: MailboxScope.ALL,
    });
    await expect(resolveMailboxScope(database, workspaceId, 'member-1')).resolves.toMatchObject({
      governed: true,
      ids: [human.id],
      unrestricted: false,
      agentIds: [],
      agentKeys: [],
      workspaceAgentKeys: ['agent-1'],
    });
  });

  it('EO-VIS-1: a granted SHARED mailbox and a granted agent add exactly those mailboxes', async () => {
    const database = db(
      {
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        mailboxScope: MailboxScope.ALL,
      },
      { mailboxIds: [shared.id], agentIds: ['agent-row-1'] },
    );
    const scope = await resolveMailboxScope(database, workspaceId, 'member-1');
    expect(scope.ids.sort()).toEqual([agent.id, human.id, shared.id].sort());
    expect(scope.agentKeys).toEqual(['agent-1']);
    expect(scope.ids).not.toContain(otherHuman.id);
  });

  it('EO-VIS-1: a grant row naming a coworker HUMAN mailbox never opens it', async () => {
    const database = db(
      {
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        mailboxScope: MailboxScope.ALL,
      },
      { mailboxIds: [otherHuman.id] },
    );
    await expect(visibleMailboxIds(database, workspaceId, 'member-1')).resolves.toEqual([human.id]);
  });

  it('limits OWNED members to their HUMAN ownerKey and omits agent/shared mailboxes', async () => {
    const database = db({
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
      mailboxScope: MailboxScope.OWNED,
    });

    await expect(visibleMailboxIds(database, workspaceId, 'member-1')).resolves.toEqual([human.id]);
    await expect(resolveMailboxScope(database, workspaceId, 'member-1')).resolves.toMatchObject({
      governed: true,
      ids: [human.id],
    });
  });

  // EO171-R3-8: OWNER/ADMIN see every SHARED/AGENT mailbox and every agent
  // with no grant row (dynamic), and never a coworker's HUMAN mailbox.
  it('EO171-R3-8: ADMIN and OWNER see every SHARED/AGENT box and agent, never a coworker HUMAN box', async () => {
    for (const role of [WorkspaceRole.ADMIN, WorkspaceRole.OWNER]) {
      for (const mailboxScope of [MailboxScope.ALL, MailboxScope.OWNED]) {
        const scope = await resolveMailboxScope(
          db({ role, status: MembershipStatus.ACTIVE, mailboxScope }),
          workspaceId,
          'member-1',
        );
        expect(scope.ids.sort()).toEqual([agent.id, human.id, shared.id].sort());
        expect(scope.ids).not.toContain(otherHuman.id);
        expect(scope.agentIds).toEqual(['agent-row-1']);
        expect(scope.agentKeys).toEqual(['agent-1']);
      }
    }
    const member = await resolveMailboxScope(
      db({
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        mailboxScope: MailboxScope.ALL,
      }),
      workspaceId,
      'member-1',
    );
    expect(member.ids).toEqual([human.id]);
    expect(member.agentIds).toEqual([]);
  });

  describe('dual membership rows (legacy User.id + keycloakId)', () => {
    function dualDb(rows: Record<string, unknown>) {
      const base = db(null);
      return {
        ...base,
        user: {
          findFirst: jest.fn().mockResolvedValue({ id: 'legacy-id', keycloakId: 'member-1' }),
        },
        membership: {
          findUnique: jest.fn(
            async (args: { where: { userKey_workspaceId: { userKey: string } } }) =>
              rows[args.where.userKey_workspaceId.userKey] ?? null,
          ),
          // Hostile: an unordered multi-key read would hand back the legacy row.
          findFirst: jest.fn().mockResolvedValue(rows['legacy-id'] ?? null),
        },
      };
    }
    const owned = {
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
      mailboxScope: MailboxScope.OWNED,
    };
    const admin = {
      role: WorkspaceRole.ADMIN,
      status: MembershipStatus.ACTIVE,
      mailboxScope: MailboxScope.ALL,
    };

    it.each(['member-1', 'legacy-id'])(
      'uses the keycloakId row whichever key (%s) the auth path passed',
      async (passedKey) => {
        const database = dualDb({ 'member-1': owned, 'legacy-id': admin });
        await expect(resolveMailboxScope(database, workspaceId, passedKey)).resolves.toMatchObject({
          governed: true,
          ids: [human.id],
          unrestricted: false,
          agentIds: [],
          agentKeys: [],
          workspaceAgentKeys: ['agent-1'],
        });
      },
    );

    it('a suspended keycloakId row is not rescued by an ACTIVE legacy row', async () => {
      const database = dualDb({
        'member-1': { ...owned, status: MembershipStatus.SUSPENDED },
        'legacy-id': admin,
      });
      await expect(resolveMailboxScope(database, workspaceId, 'legacy-id')).resolves.toMatchObject({
        governed: true,
        ids: [],
        unrestricted: false,
        agentIds: [],
        agentKeys: [],
      });
    });

    it('falls back to the legacy row only when no keycloakId row exists', async () => {
      const database = dualDb({ 'legacy-id': admin });
      const scope = await resolveMailboxScope(database, workspaceId, 'member-1');
      // The legacy ADMIN row decides: every SHARED/AGENT box (EO171-R3-8), never
      // a coworker HUMAN one, and still governed.
      expect(scope.unrestricted).toBe(false);
      expect(scope.role).toBe(WorkspaceRole.ADMIN);
      expect(scope.ids.sort()).toEqual([agent.id, human.id, shared.id].sort());
    });
  });

  it('fails closed for a suspended membership', async () => {
    const database = db({
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.SUSPENDED,
      mailboxScope: MailboxScope.ALL,
    });
    await expect(resolveMailboxScope(database, workspaceId, 'member-1')).resolves.toMatchObject({
      governed: true,
      ids: [],
      unrestricted: false,
      agentIds: [],
      agentKeys: [],
    });
  });

  it('narrows an ALL human principal to a PAT allowlist without widening it', async () => {
    const database = db({
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
      mailboxScope: MailboxScope.ALL,
    });

    await withMailboxPrincipalScope(['human-mailbox'], async () => {
      await expect(resolveMailboxScope(database, workspaceId, 'member-1')).resolves.toMatchObject({
        governed: true,
        ids: [human.id],
        unrestricted: false,
        patScoped: true,
        agentIds: [],
        agentKeys: [],
        workspaceAgentKeys: ['agent-1'],
      });
      await expect(visibleMailboxIds(database, workspaceId, 'member-1')).resolves.toEqual([
        human.id,
      ]);
    });
  });

  it('grants nothing when a PAT names a mailbox the user no longer owns', async () => {
    const database = db({
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
      mailboxScope: MailboxScope.OWNED,
    });

    await withMailboxPrincipalScope([otherHuman.id], async () => {
      await expect(resolveMailboxScope(database, workspaceId, 'member-1')).resolves.toMatchObject({
        governed: true,
        ids: [],
        unrestricted: false,
        patScoped: true,
        agentIds: [],
        agentKeys: [],
        workspaceAgentKeys: ['agent-1'],
      });
    });
  });

  it('returns the machine-readable 403 for an in-workspace mailbox outside a PAT scope', async () => {
    const database = db({
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
      mailboxScope: MailboxScope.ALL,
    });

    await withMailboxPrincipalScope([human.id], async () => {
      await expect(
        assertMailboxVisible(database, workspaceId, 'member-1', otherHuman),
      ).rejects.toBeInstanceOf(MailboxOutOfScopeException);
      try {
        await assertMailboxVisible(database, workspaceId, 'member-1', otherHuman);
      } catch (error) {
        expect(error).toMatchObject({
          status: 403,
          response: expect.objectContaining({ code: 'mailbox_out_of_scope' }),
        });
      }
    });
  });

  it('EO-EXP-1: a disconnected (active:false) mailbox drops out of every scope', async () => {
    // The owner's own HUMAN mailbox is disconnected: it must leave the member's
    // scope (it would otherwise still list/open its stored emailMessage rows).
    const member = await resolveMailboxScope(
      db({
        role: WorkspaceRole.MEMBER,
        status: MembershipStatus.ACTIVE,
        mailboxScope: MailboxScope.ALL,
      }),
      workspaceId,
      'member-1',
    );
    expect(member.ids).toEqual([human.id]);
    expect(member.ids).not.toContain(disconnected.id);

    // OWNER/ADMIN never scope it either.
    const admin = await resolveMailboxScope(
      db({
        role: WorkspaceRole.ADMIN,
        status: MembershipStatus.ACTIVE,
        mailboxScope: MailboxScope.ALL,
      }),
      workspaceId,
      'member-1',
    );
    expect(admin.ids).not.toContain(disconnected.id);
    expect(admin.ids.sort()).toEqual([agent.id, human.id, shared.id].sort());
  });

  it('EO-EXP-1: the ungoverned fallback (all()) also drops a disconnected mailbox', async () => {
    const scope = await resolveMailboxScope(db(null), workspaceId, 'member-1');
    expect(scope.unrestricted).toBe(true);
    expect(scope.ids).not.toContain(disconnected.id);
    expect(scope.ids.sort()).toEqual([agent.id, human.id, otherHuman.id, shared.id].sort());
  });
});
