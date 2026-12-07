import { createHash } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import { InvitationStatus, MembershipStatus, User, WorkspaceRole } from '@prisma/client';
import { WorkspacesService } from './workspaces.service';

const WORKSPACE_ID = 'workspace-example';

const owner = {
  id: 'user-owner',
  keycloakId: 'subject-owner',
  email: 'owner@example.com',
  username: 'owner',
} as User;

const invitee = {
  id: 'user-invitee',
  keycloakId: 'subject-invitee',
  email: 'invitee@example.com',
  username: 'invitee',
} as User;

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function invitation(overrides: Record<string, unknown> = {}) {
  return {
    id: 'invite-1',
    workspaceId: WORKSPACE_ID,
    email: invitee.email,
    role: WorkspaceRole.MEMBER,
    tokenHash: hash('old-example-token'),
    status: InvitationStatus.PENDING,
    invitedByKey: owner.keycloakId,
    createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
    expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
    acceptedAt: null,
    acceptedByKey: null,
    ...overrides,
  };
}

/** The statements a raw call ran, as { sql, values } (Prisma.sql objects only). */
function statements(raw: jest.Mock): Array<{ sql: string; values: unknown[] }> {
  return raw.mock.calls
    .map(([first]) => first)
    .filter((first) => first && !Array.isArray(first) && typeof first.sql === 'string');
}

function makeService(row = invitation()) {
  const joined = {
    workspaceId: WORKSPACE_ID,
    userKey: invitee.keycloakId,
    role: WorkspaceRole.MEMBER,
    status: MembershipStatus.ACTIVE,
    isDefault: true,
  };
  const tx = {
    // The inviter's own row is re-read under a lock inside the issuing
    // transaction (EOREM-3); the invitee has no row yet.
    $queryRaw: jest.fn().mockImplementation(async (first: any) => {
      if (Array.isArray(first) || !/FROM "memberships"/.test(first.sql)) return [];
      return (first.values as unknown[]).includes(owner.keycloakId)
        ? [
            {
              userKey: owner.keycloakId,
              role: WorkspaceRole.ADMIN,
              status: MembershipStatus.ACTIVE,
              revokedAt: null,
              isDefault: true,
            },
          ]
        : [];
    }),
    // Invitations and the accepted membership are written by raw statements
    // (the database clock stamps them); each reports one row written.
    $executeRaw: jest.fn().mockResolvedValue(1),
    user: { findUnique: jest.fn().mockResolvedValue(null) },
    invitation: {
      findFirst: jest.fn().mockResolvedValue(row),
      findMany: jest.fn().mockResolvedValue([row]),
      findUnique: jest.fn().mockResolvedValue(row),
      findUniqueOrThrow: jest.fn().mockResolvedValue(row),
      update: jest.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
        ...row,
        ...data,
      })),
    },
    workspace: {
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        id: WORKSPACE_ID,
        slug: 'example-workspace',
        displayName: 'Example Workspace',
        status: 'active',
      }),
    },
    membership: {
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      findUniqueOrThrow: jest.fn().mockResolvedValue(joined),
    },
  };
  const prisma = {
    membership: {
      findFirst: jest.fn().mockResolvedValue({
        role: WorkspaceRole.ADMIN,
        status: MembershipStatus.ACTIVE,
      }),
    },
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([owner]),
    },
    invitation: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([row]),
      create: jest.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
        ...invitation(),
        ...data,
      })),
      update: jest.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
        ...row,
        ...data,
      })),
    },
    $transaction: jest.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    withWorkspace: jest.fn(async (_workspace: string, _user: string, callback: (client: typeof tx) => unknown) => callback(tx)),
    systemClient: {
      invitation: {
        findMany: jest.fn().mockResolvedValue([row]),
      },
      $transaction: jest.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    },
  };
  const membership = {
    findWorkspaces: jest
      .fn()
      .mockResolvedValue([{ id: WORKSPACE_ID, displayName: 'Example Workspace' }]),
  };
  return {
    service: new WorkspacesService(prisma as never, membership as never),
    prisma,
    tx,
  };
}

describe('WorkspacesService invitation capabilities', () => {
  it('hashes a newly-created token and never returns it from the admin list', async () => {
    const { service, tx } = makeService();
    // No pending invitation for this email yet: a new row is inserted.
    tx.invitation.findFirst.mockResolvedValueOnce(null);

    const created = await service.invite(WORKSPACE_ID, owner, {
      email: invitee.email,
      role: WorkspaceRole.MEMBER,
    });
    const insert = statements(tx.$executeRaw).find((q) => /INSERT INTO "invitations"/.test(q.sql))!;

    expect(created.token).toBeTruthy();
    // Only the hash is written; the raw token is in no statement at all.
    expect(insert.values).toContain(hash(created.token!));
    for (const q of [...statements(tx.$executeRaw), ...statements(tx.$queryRaw)]) {
      expect(q.values).not.toContain(created.token);
    }
    // The creation moment is the database clock, never a value this app sends.
    expect(insert.sql).toContain(
      `(SELECT date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC') AS "now")`,
    );
    expect(insert.values.some((value) => value instanceof Date)).toBe(false);

    const listed = await service.listInvites(WORKSPACE_ID, owner);
    expect(listed[0]).toMatchObject({ token: null, can_reissue: true });
    expect(listed[0]).not.toHaveProperty('tokenHash');
  });

  it('accepts the raw token by hash and rejects a wrong token without querying cleartext', async () => {
    const raw = 'old-example-token';
    const { service, tx } = makeService(invitation({ tokenHash: hash(raw) }));

    await expect(service.acceptInvite(invitee, raw)).resolves.toMatchObject({
      workspace_id: WORKSPACE_ID,
      role: 'member',
    });
    expect(tx.invitation.findUnique).toHaveBeenCalledWith({ where: { tokenHash: hash(raw) } });

    tx.invitation.findUnique.mockResolvedValueOnce(null);
    await expect(service.acceptInvite(invitee, 'wrong-example-token')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(tx.invitation.findUnique).toHaveBeenLastCalledWith({
      where: { tokenHash: hash('wrong-example-token') },
    });
  });

  it('reissues a pending invitation, rotates its hash, and invalidates the old token', async () => {
    const oldToken = 'old-example-token';
    const { service, prisma, tx } = makeService(invitation({ tokenHash: hash(oldToken) }));

    const refreshed = await service.reissueInvite(WORKSPACE_ID, owner, 'invite-1');
    const update = statements(tx.$executeRaw).find((q) => /UPDATE "invitations"/.test(q.sql))!;

    expect(refreshed?.token).toBeTruthy();
    expect(refreshed?.token).not.toBe(oldToken);
    expect(update.values).toContain(hash(refreshed!.token!));
    expect(update.values).not.toContain(hash(oldToken));
    expect(update.values).not.toContain(refreshed!.token);
    // A re-issue is an issue: its moment moves to the database clock.
    expect(update.sql).toContain(`"createdAt" = c."now"`);
    expect(update.sql).toContain(
      `(SELECT date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC') AS "now")`,
    );
    expect(update.values.some((value) => value instanceof Date)).toBe(false);
    expect(refreshed?.can_reissue).toBe(true);
    expect(prisma.withWorkspace).toHaveBeenCalledTimes(1);

    tx.invitation.findUnique.mockResolvedValueOnce(null);
    await expect(service.acceptInvite(invitee, oldToken)).rejects.toBeInstanceOf(NotFoundException);
  });
});
