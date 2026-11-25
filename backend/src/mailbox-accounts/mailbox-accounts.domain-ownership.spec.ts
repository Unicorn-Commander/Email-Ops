import { ConflictException, ForbiddenException } from '@nestjs/common';
import { MailboxAccount, MailboxOwnerKind, MailboxProvisionState } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MailEngineAdminPort } from '../mail-engine-admin/mail-engine-admin.port';
import { DeviceConfigService } from './device-config.service';
import { MailboxAccountsService } from './mailbox-accounts.service';

/**
 * AUD-EO-2: a sovereign mailbox may only be created on a domain the caller's
 * workspace has bound AND verified, and an engine account that already exists
 * (James 409) is never adopted by a fresh create in another workspace.
 */
describe('MailboxAccountsService.createMailbox domain ownership (AUD-EO-2)', () => {
  const WS_A = '0190a000-7e57-7000-8000-00000000a001';
  const WS_B = '0190a000-7e57-7000-8000-00000000b001';

  interface DomainRow {
    workspaceId: string;
    domain: string;
    verified: boolean;
  }

  function harness(domains: DomainRow[], engine?: Partial<MailEngineAdminPort>) {
    const rows: MailboxAccount[] = [];
    const txFor = (ws: string) => ({
      mailDomain: {
        findFirst: jest.fn(async ({ where }: { where: Partial<DomainRow> }) => {
          // RLS: a workspace only ever sees its own bindings.
          return (
            domains.find(
              (d) =>
                d.workspaceId === ws &&
                d.workspaceId === where.workspaceId &&
                d.domain === where.domain &&
                (where.verified === undefined || d.verified === where.verified),
            ) ?? null
          );
        }),
      },
      mailboxAccount: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn(async ({ data }: { data: Partial<MailboxAccount> }) => {
          const row = {
            id: `mb-${rows.length + 1}`,
            provider: 'stalwart',
            provisionState: MailboxProvisionState.REGISTERED,
            active: true,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
          } as MailboxAccount;
          rows.push(row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: { where: { id: string }; data: object }) => {
          const row = rows.find((r) => r.id === where.id)!;
          Object.assign(row, data);
          return row;
        }),
        deleteMany: jest.fn(async ({ where }: { where: { id: string; workspaceId: string } }) => {
          const i = rows.findIndex((r) => r.id === where.id && r.workspaceId === where.workspaceId);
          if (i >= 0) rows.splice(i, 1);
          return { count: i >= 0 ? 1 : 0 };
        }),
      },
      agentMailbox: { count: jest.fn().mockResolvedValue(0) },
      agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
    });
    const prisma = {
      withWorkspace: jest.fn((ws: string, _uid: string | null, fn: (t: unknown) => unknown) =>
        fn(txFor(ws)),
      ),
    };
    const admin = {
      isConfigured: () => false,
      ensureAccount: jest.fn(),
      ...engine,
    } as unknown as MailEngineAdminPort;
    const service = new MailboxAccountsService(
      prisma as unknown as PrismaService,
      admin,
      {} as DeviceConfigService,
    );
    return { service, rows, admin };
  }

  const create = (s: MailboxAccountsService, ws: string, address: string) =>
    s.createMailbox(ws, 'uc-owner', {
      emailAddress: address,
      ownerKind: MailboxOwnerKind.SHARED,
    });

  it('org B cannot register an address on org A\'s domain', async () => {
    const { service, rows } = harness([
      { workspaceId: WS_A, domain: 'org-a.example', verified: true },
    ]);

    await expect(create(service, WS_B, 'ceo@org-a.example')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(rows).toHaveLength(0);
  });

  it('refuses a domain bound to the workspace but not yet DNS-verified', async () => {
    const { service, rows } = harness([
      { workspaceId: WS_B, domain: 'org-b.example', verified: false },
    ]);

    await expect(create(service, WS_B, 'desk@org-b.example')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(rows).toHaveLength(0);
  });

  it('allows a mailbox on the workspace\'s own verified domain (canonical match)', async () => {
    const { service, rows } = harness([
      { workspaceId: WS_A, domain: 'org-a.example', verified: true },
    ]);

    await expect(create(service, WS_A, 'Desk@Org-A.Example')).resolves.toMatchObject({
      email_address: 'desk@org-a.example',
    });
    expect(rows).toHaveLength(1);
  });

  it('an engine account that already exists (James 409) is a refusal, not success', async () => {
    const ensureAccount = jest.fn().mockResolvedValue({
      provisioned: false,
      reason: 'ensureAccount(ceo@org-b.example) → account already exists',
      existed: true,
    });
    const { service, rows } = harness(
      [{ workspaceId: WS_B, domain: 'org-b.example', verified: true }],
      { isConfigured: () => true, ensureAccount } as Partial<MailEngineAdminPort>,
    );

    await expect(create(service, WS_B, 'ceo@org-b.example')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(ensureAccount).toHaveBeenCalledWith('ceo@org-b.example', { mustCreate: true });
    // The SoR row from the fresh create is rolled back: nothing to read or send as.
    expect(rows).toHaveLength(0);
  });

  it('a freshly minted engine account flips the row to PROVISIONED', async () => {
    const ensureAccount = jest.fn().mockResolvedValue({ provisioned: true, reason: null });
    const { service } = harness(
      [{ workspaceId: WS_A, domain: 'org-a.example', verified: true }],
      { isConfigured: () => true, ensureAccount } as Partial<MailEngineAdminPort>,
    );

    await expect(create(service, WS_A, 'new@org-a.example')).resolves.toMatchObject({
      provision_state: MailboxProvisionState.PROVISIONED,
    });
  });
});
