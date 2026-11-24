import { MembershipStatus, WorkspaceRole } from '@prisma/client';
import { WorkspacesService } from './workspaces.service';

/**
 * A user can hold a membership row under BOTH keys (legacy User.id and
 * keycloakId). The RBAC fence must pick the keycloakId row every time, never
 * whichever row the database returns first.
 */
describe('WorkspacesService caller membership tiebreak (dual key rows)', () => {
  const WS = '0190a000-7e57-7000-8000-00000000d001';
  const user = { id: 'legacy-user-id', keycloakId: 'kc-sub-1', email: 'ada@example.com' };

  function make(rows: Array<{ userKey: string; role: WorkspaceRole; status: MembershipStatus }>) {
    const prisma = {
      membership: {
        // Hostile fake: a multi-key lookup returns the LAST row (the wrong one).
        findFirst: jest.fn(async ({ where }: { where: { userKey: string | { in: string[] } } }) => {
          const wanted = typeof where.userKey === 'string' ? [where.userKey] : where.userKey.in;
          const hits = rows.filter((row) => wanted.includes(row.userKey));
          return hits[hits.length - 1] ?? null;
        }),
      },
      workspace: { findUnique: jest.fn().mockResolvedValue({ calendarBackend: 'legacy' }) },
    };
    return new WorkspacesService(prisma as never, {} as never);
  }

  it('uses the keycloakId row when the legacy row carries a higher role', async () => {
    const service = make([
      { userKey: 'kc-sub-1', role: WorkspaceRole.VIEWER, status: MembershipStatus.ACTIVE },
      { userKey: 'legacy-user-id', role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
    ]);
    // listInvites is ADMIN+: the canonical VIEWER row must decide.
    await expect(service.listInvites(WS, user as never)).rejects.toThrow(/admin/i);
  });

  it('does not let a stale ACTIVE legacy row rescue a SUSPENDED keycloakId row', async () => {
    const service = make([
      { userKey: 'kc-sub-1', role: WorkspaceRole.OWNER, status: MembershipStatus.SUSPENDED },
      { userKey: 'legacy-user-id', role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
    ]);
    await expect(service.getWorkspaceSettings(WS, user as never)).rejects.toThrow(/not a member/i);
  });

  it('falls back to the legacy id row only when no keycloakId row exists', async () => {
    const service = make([
      { userKey: 'legacy-user-id', role: WorkspaceRole.MEMBER, status: MembershipStatus.ACTIVE },
    ]);
    await expect(service.getWorkspaceSettings(WS, user as never)).resolves.toEqual({
      calendar_backend: 'legacy',
    });
  });

  // EO166-R2-3: the invite paths use the same canonical-first tiebreak.
  type Row = { userKey: string; role: WorkspaceRole; status: MembershipStatus };
  function makeInviteHarness(
    rows: Row[],
    invitee: { id: string; keycloakId: string; email: string },
  ) {
    const hostileFindFirst = jest.fn(
      async ({ where }: { where: { userKey: string | { in: string[] } } }) => {
        const wanted = typeof where.userKey === 'string' ? [where.userKey] : where.userKey.in;
        const hits = rows.filter((row) => wanted.includes(row.userKey));
        return hits[hits.length - 1] ?? null;
      },
    );
    const invitationUpdate = jest.fn();
    const membershipCreate = jest.fn();
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      invitation: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'inv-1',
          workspaceId: WS,
          email: invitee.email,
          role: WorkspaceRole.MEMBER,
          status: 'PENDING',
          expiresAt: null,
        }),
        update: invitationUpdate,
      },
      workspace: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ status: 'active', slug: 'acme', displayName: 'Acme' }),
      },
      membership: {
        findFirst: hostileFindFirst,
        count: jest.fn().mockResolvedValue(1),
        create: membershipCreate,
      },
    };
    const prisma = {
      membership: { findFirst: hostileFindFirst },
      user: { findUnique: jest.fn().mockResolvedValue(invitee) },
      $transaction: jest.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    };
    const service = new WorkspacesService(prisma as never, {} as never);
    return { service, invitationUpdate, membershipCreate };
  }

  const invitee = { id: 'legacy-invitee-id', keycloakId: 'kc-invitee', email: 'grace@example.com' };
  const adminRow: Row = {
    userKey: 'kc-sub-1',
    role: WorkspaceRole.ADMIN,
    status: MembershipStatus.ACTIVE,
  };

  it('invite: a SUSPENDED keycloakId row is reported even beside an ACTIVE legacy row', async () => {
    const { service } = makeInviteHarness(
      [
        adminRow,
        { userKey: 'kc-invitee', role: WorkspaceRole.MEMBER, status: MembershipStatus.SUSPENDED },
        {
          userKey: 'legacy-invitee-id',
          role: WorkspaceRole.MEMBER,
          status: MembershipStatus.ACTIVE,
        },
      ],
      invitee,
    );
    await expect(
      service.invite(WS, user as never, { email: invitee.email } as never),
    ).rejects.toThrow(/suspended\/revoked/);
  });

  it('acceptInvite: a SUSPENDED keycloakId row refuses beside an ACTIVE legacy row', async () => {
    const { service, invitationUpdate, membershipCreate } = makeInviteHarness(
      [
        { userKey: 'kc-invitee', role: WorkspaceRole.MEMBER, status: MembershipStatus.SUSPENDED },
        {
          userKey: 'legacy-invitee-id',
          role: WorkspaceRole.OWNER,
          status: MembershipStatus.ACTIVE,
        },
      ],
      invitee,
    );
    await expect(service.acceptInvite(invitee as never, 'token-1')).rejects.toThrow(
      /suspended or revoked/,
    );
    expect(invitationUpdate).not.toHaveBeenCalled();
    expect(membershipCreate).not.toHaveBeenCalled();
  });

  it('acceptInvite: an ACTIVE keycloakId row keeps ITS role, not the legacy row role', async () => {
    const { service, membershipCreate } = makeInviteHarness(
      [
        { userKey: 'kc-invitee', role: WorkspaceRole.VIEWER, status: MembershipStatus.ACTIVE },
        {
          userKey: 'legacy-invitee-id',
          role: WorkspaceRole.OWNER,
          status: MembershipStatus.ACTIVE,
        },
      ],
      invitee,
    );
    const joined = await service.acceptInvite(invitee as never, 'token-1');
    expect(joined.role).toBe('viewer');
    expect(membershipCreate).not.toHaveBeenCalled();
  });
});
