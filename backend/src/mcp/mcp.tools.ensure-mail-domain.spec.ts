import { ConflictException } from '@nestjs/common';
import { MailDomain, Prisma, User, WorkspaceRole } from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';
import { MailDomainService } from '../mail-engine-admin/mail-domain.service';
import { MailEngineAdminPort } from '../mail-engine-admin/mail-engine-admin.port';
import { PrismaService } from '../prisma/prisma.service';
import { EmailOpsTools } from './mcp.tools';

/**
 * AUD-EO-6: ensure_mail_domain through the REAL MailDomainService (in-memory
 * rows, globally unique `domain` like the DB, RLS-scoped reads): a domain
 * already bound to another workspace is refused (409) and the shared James
 * engine is never touched; and an UNVERIFIED binding of the caller's own
 * workspace is never added to the shared engine (TXT proof first).
 */
describe('ensure_mail_domain cross-workspace + (AUD-EO-6)', () => {
  const WS_A = '0190a000-7e57-7000-8000-00000000a601';
  const WS_B = '0190a000-7e57-7000-8000-00000000b601';

  function harness() {
    const rows: MailDomain[] = [];
    const txFor = (ws: string) => ({
      mailDomain: {
        create: jest.fn(async ({ data }: { data: { workspaceId: string; domain: string } }) => {
          if (rows.some((r) => r.domain === data.domain)) {
            throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
              code: 'P2002',
              clientVersion: 'test',
              meta: { target: ['domain'] },
            });
          }
          const row = {
            id: `d-${rows.length + 1}`,
            workspaceId: data.workspaceId,
            domain: data.domain,
            verified: false,
          } as MailDomain;
          rows.push(row);
          return row;
        }),
        findFirst: jest.fn(
          async ({ where }: { where: { workspaceId: string; domain: string } }) =>
            rows.find(
              (r) =>
                r.workspaceId === ws &&
                r.workspaceId === where.workspaceId &&
                r.domain === where.domain,
            ) ?? null,
        ),
      },
    });
    const prisma = {
      withWorkspace: jest.fn((ws: string, _u: string | null, fn: (t: unknown) => unknown) =>
        fn(txFor(ws)),
      ),
      // Only the stale-unverified release reads across workspaces; these
      // fixtures hold no stale claim, so it finds nothing to release.
      systemClient: { mailDomain: { findFirst: jest.fn().mockResolvedValue(null) } },
    } as unknown as PrismaService;
    const mailDomains = new MailDomainService(prisma, { resolveTxt: jest.fn() });
    const admin = {
      isConfigured: () => true,
      ensureDomain: jest.fn().mockResolvedValue({ provisioned: true, reason: null }),
    };
    const toolsFor = (ws: string) =>
      new EmailOpsTools(
        {
          resolveWithRole: jest
            .fn()
            .mockResolvedValue({ workspaceId: ws, role: WorkspaceRole.OWNER }),
        } as unknown as MembershipService,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        admin as unknown as MailEngineAdminPort,
        mailDomains,
      );
    const owner = (ws: string) => ({ id: `owner-${ws}`, __ucUid: `uc-${ws}` }) as unknown as User;
    return { rows, admin, toolsFor, owner };
  }

  it('org B cannot bind (or engine-add) a domain already bound to org A', async () => {
    const h = harness();
    h.rows.push({
      id: 'd-a',
      workspaceId: WS_A,
      domain: 'org-a.example',
      verified: true,
    } as MailDomain);

    await expect(
      h.toolsFor(WS_B).ensureMailDomain(h.owner(WS_B), { domain: 'Org-A.Example.' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0].workspaceId).toBe(WS_A);
    expect(h.admin.ensureDomain).not.toHaveBeenCalled();
  });

  it('a verified binding of this workspace is added to the engine', async () => {
    const h = harness();
    h.rows.push({
      id: 'd-a',
      workspaceId: WS_A,
      domain: 'org-a.example',
      verified: true,
    } as MailDomain);

    await expect(
      h.toolsFor(WS_A).ensureMailDomain(h.owner(WS_A), { domain: 'org-a.example' }),
    ).resolves.toMatchObject({ status: 'ok' });
    expect(h.admin.ensureDomain).toHaveBeenCalledWith('org-a.example');
  });

  it('an unverified binding (fresh claim) is NOT added to the shared engine', async () => {
    const h = harness();
    await expect(
      h.toolsFor(WS_A).ensureMailDomain(h.owner(WS_A), { domain: 'Org-A.Example' }),
    ).resolves.toMatchObject({
      status: 'verification_required',
      result: { domain: 'org-a.example', verified: false },
    });
    expect(h.rows).toEqual([expect.objectContaining({ workspaceId: WS_A, verified: false })]);
    expect(h.admin.ensureDomain).not.toHaveBeenCalled();
  });
});
