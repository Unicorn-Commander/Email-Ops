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
  const mailboxes = [human, otherHuman, agent, shared];

  function db(membership: unknown) {
    return {
      user: { findFirst: jest.fn().mockResolvedValue(null) },
      membership: { findUnique: jest.fn().mockResolvedValue(membership) },
      mailboxAccount: {
        findMany: jest.fn(async (args: {
          where?: {
            ownerKind?: string;
            ownerKey?: { in: string[] };
            id?: { in: string[] };
          };
        }) => {
          let rows = mailboxes;
          if (args.where?.ownerKind === 'HUMAN') {
            rows = rows.filter(
              (mailbox) =>
                mailbox.ownerKind === 'HUMAN' &&
                args.where?.ownerKey?.in?.includes(mailbox.ownerKey ?? ''),
            );
          }
          if (args.where?.id?.in) {
            rows = rows.filter((mailbox) => args.where?.id?.in?.includes(mailbox.id));
          }
          return rows;
        }),
      },
    } as any;
  }

  it('leaves ALL members workspace-wide, including shared and agent mailboxes', async () => {
    const database = db({
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
      mailboxScope: MailboxScope.ALL,
    });

    await expect(visibleMailboxIds(database, workspaceId, 'member-1')).resolves.toEqual(
      mailboxes.map((mailbox) => mailbox.id),
    );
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

  it('keeps ADMIN and OWNER workspace-wide even if their stored scope is OWNED', async () => {
    for (const role of [WorkspaceRole.ADMIN, WorkspaceRole.OWNER]) {
      const database = db({
        role,
        status: MembershipStatus.ACTIVE,
        mailboxScope: MailboxScope.OWNED,
      });
      await expect(visibleMailboxIds(database, workspaceId, 'member-1')).resolves.toEqual(
        mailboxes.map((mailbox) => mailbox.id),
      );
    }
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
        await expect(resolveMailboxScope(database, workspaceId, passedKey)).resolves.toEqual({
          governed: true,
          ids: [human.id],
          unrestricted: false,
        });
      },
    );

    it('a suspended keycloakId row is not rescued by an ACTIVE legacy row', async () => {
      const database = dualDb({
        'member-1': { ...owned, status: MembershipStatus.SUSPENDED },
        'legacy-id': admin,
      });
      await expect(resolveMailboxScope(database, workspaceId, 'legacy-id')).resolves.toEqual({
        governed: true,
        ids: [],
        unrestricted: false,
      });
    });

    it('falls back to the legacy row only when no keycloakId row exists', async () => {
      const database = dualDb({ 'legacy-id': admin });
      const scope = await resolveMailboxScope(database, workspaceId, 'member-1');
      expect(scope.unrestricted).toBe(true);
      expect(scope.ids).toEqual(mailboxes.map((mailbox) => mailbox.id));
    });
  });

  it('fails closed for a suspended membership', async () => {
    const database = db({
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.SUSPENDED,
      mailboxScope: MailboxScope.ALL,
    });
    await expect(resolveMailboxScope(database, workspaceId, 'member-1')).resolves.toEqual({
      governed: true,
      ids: [],
      unrestricted: false,
    });
  });

  it('narrows an ALL human principal to a PAT allowlist without widening it', async () => {
    const database = db({
      role: WorkspaceRole.MEMBER,
      status: MembershipStatus.ACTIVE,
      mailboxScope: MailboxScope.ALL,
    });

    await withMailboxPrincipalScope(['human-mailbox'], async () => {
      await expect(resolveMailboxScope(database, workspaceId, 'member-1')).resolves.toEqual({
        governed: true,
        ids: [human.id],
        unrestricted: false,
        patScoped: true,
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
      await expect(resolveMailboxScope(database, workspaceId, 'member-1')).resolves.toEqual({
        governed: true,
        ids: [],
        unrestricted: false,
        patScoped: true,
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
      await expect(assertMailboxVisible(database, workspaceId, 'member-1', otherHuman)).rejects.toBeInstanceOf(
        MailboxOutOfScopeException,
      );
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
});
