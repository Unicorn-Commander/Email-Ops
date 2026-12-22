import { randomUUID } from 'crypto';
import { BadGatewayException, NotFoundException, NotImplementedException } from '@nestjs/common';
import { MailboxOwnerKind, MembershipStatus, WorkspaceRole } from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { StalwartClient } from '../stalwart/stalwart.client';
import { MailVacationService, SaveMailVacationInput } from './mail-vacation.service';

/**
 * EO-SW2-1: an out-of-office reply the mail engine did not accept is never
 * reported as saved-and-on. Real PostgreSQL; the engine is a stub.
 */
describe('MailVacationService engine sync honesty (integration)', () => {
  const workspaceId = randomUUID();
  const userKey = `vac-owner-${workspaceId.slice(0, 8)}`;
  let prisma: PrismaService;
  let hosted: string;
  let gmail: string;

  const input = (enabled = true): SaveMailVacationInput => ({
    enabled,
    subject: 'Out of office',
    bodyHtml: '<p>Back Monday.</p>',
    bodyText: 'Back Monday.',
    startsAt: null,
    endsAt: null,
  });

  function engine(overrides: Partial<Record<'setVacation' | 'supportsVacation', unknown>> = {}) {
    return {
      setVacation: jest.fn().mockResolvedValue(true),
      supportsVacation: jest.fn().mockReturnValue(true),
      ...overrides,
    } as unknown as StalwartPort & { setVacation: jest.Mock };
  }
  const stored = (mailboxAccountId: string) =>
    prisma.mailVacationSetting.findFirst({ where: { workspaceId, mailboxAccountId } });

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    await prisma.workspace.create({
      data: { id: workspaceId, slug: `vac-${workspaceId.slice(0, 8)}`, displayName: 'Vacation' },
    });
    await prisma.membership.create({
      data: { userKey, workspaceId, role: WorkspaceRole.OWNER, status: MembershipStatus.ACTIVE },
    });
    const mailbox = (emailAddress: string, provider: string) =>
      prisma.mailboxAccount.create({
        data: { workspaceId, emailAddress, provider, ownerKind: MailboxOwnerKind.SHARED },
      });
    hosted = (await mailbox('desk@example.com', 'stalwart')).id;
    gmail = (await mailbox('ada@example.com', 'gmail')).id;
    // EO-VIS-1: the owner uses these SHARED mailboxes by grant.
    await prisma.mailboxGrant.createMany({
      data: [hosted, gmail].map((mailboxAccountId) => ({
        workspaceId,
        memberKey: userKey,
        mailboxAccountId,
      })),
    });
  });

  beforeEach(async () => {
    await prisma.mailVacationSetting.deleteMany({ where: { workspaceId } });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.mailVacationSetting.deleteMany({ where: { workspaceId } });
    await prisma.mailboxAccount.deleteMany({ where: { workspaceId } });
    await prisma.membership.deleteMany({ where: { workspaceId } });
    await prisma.workspace.delete({ where: { id: workspaceId } });
    await prisma.$disconnect();
  });

  it('engine accepted: 200, row stored, sync_error clear', async () => {
    const stalwart = engine();
    const view = await new MailVacationService(prisma, stalwart).upsert(
      workspaceId,
      userKey,
      hosted,
      input(),
    );
    expect(view).toMatchObject({ enabled: true, available: true, sync_error: null });
    expect(stalwart.setVacation).toHaveBeenCalledWith(
      'desk@example.com',
      expect.objectContaining({ isEnabled: true, subject: 'Out of office' }),
    );
    expect(await stored(hosted)).toMatchObject({ enabled: true, syncError: null });
  });

  it.each([
    ['returns false', jest.fn().mockResolvedValue(false)],
    ['throws', jest.fn().mockRejectedValue(new Error('ECONNREFUSED 10.0.0.5:8080'))],
  ])(
    'engine sync %s: 502 with a plain message, row kept with sync_error',
    async (_n, setVacation) => {
      const service = new MailVacationService(prisma, engine({ setVacation }));
      const error = await service.upsert(workspaceId, userKey, hosted, input()).catch((e) => e);

      expect(error).toBeInstanceOf(BadGatewayException);
      expect(error.getStatus()).toBe(502);
      const body = error.getResponse();
      expect(body.code).toBe('vacation_sync_failed');
      expect(body.message).toMatch(/NOT active/);
      // Plain words only: no engine address or stack detail reaches the caller.
      expect(JSON.stringify(body)).not.toContain('ECONNREFUSED');
      expect(body.settings).toMatchObject({ enabled: true, available: true });
      expect(body.settings.sync_error).toEqual(expect.any(String));

      // Desired state is kept, and it is marked as not in effect.
      const row = await stored(hosted);
      expect(row).toMatchObject({ enabled: true, subject: 'Out of office' });
      expect(row?.syncError).toEqual(expect.any(String));
      const read = await service.get(workspaceId, userKey, hosted);
      expect(read?.sync_error).toEqual(expect.any(String));
    },
  );

  it('a later successful save clears the sync_error', async () => {
    const failing = new MailVacationService(
      prisma,
      engine({ setVacation: jest.fn().mockResolvedValue(false) }),
    );
    await failing.upsert(workspaceId, userKey, hosted, input()).catch(() => undefined);
    const view = await new MailVacationService(prisma, engine()).upsert(
      workspaceId,
      userKey,
      hosted,
      input(),
    );
    expect(view.sync_error).toBeNull();
    expect((await stored(hosted))?.syncError).toBeNull();
  });

  describe('an engine that cannot do out-of-office (the real StalwartClient)', () => {
    const stalwartLane = Object.create(StalwartClient.prototype) as StalwartClient;

    it('reports itself as unsupported', () => {
      expect(stalwartLane.supportsVacation()).toBe(false);
    });

    it('turning it ON is refused (501, plain message) and nothing is stored', async () => {
      const service = new MailVacationService(prisma, stalwartLane);
      const error = await service.upsert(workspaceId, userKey, hosted, input()).catch((e) => e);
      expect(error).toBeInstanceOf(NotImplementedException);
      expect(error.getResponse()).toMatchObject({
        code: 'vacation_unavailable',
        message: 'Out-of-office replies are not available on this mailbox.',
      });
      expect(await stored(hosted)).toBeNull();
    });

    it('GET says not available, and never reports a stale row as enabled', async () => {
      const service = new MailVacationService(prisma, stalwartLane);
      await expect(service.get(workspaceId, userKey, hosted)).resolves.toMatchObject({
        available: false,
        enabled: false,
        unavailable_reason: 'Out-of-office replies are not available on this mailbox.',
      });
      // A row written before this fix: enabled=true that never took effect.
      await prisma.mailVacationSetting.create({
        data: { workspaceId, mailboxAccountId: hosted, enabled: true, subject: 'Away' },
      });
      await expect(service.get(workspaceId, userKey, hosted)).resolves.toMatchObject({
        available: false,
        enabled: false,
        subject: 'Away',
      });
    });

    it('turning it OFF is accepted without an engine call', async () => {
      const service = new MailVacationService(prisma, stalwartLane);
      const view = await service.upsert(workspaceId, userKey, hosted, input(false));
      expect(view).toMatchObject({ enabled: false, available: false, sync_error: null });
    });
  });

  it('an external (gmail) mailbox is not available even on a capable engine', async () => {
    const stalwart = engine();
    const service = new MailVacationService(prisma, stalwart);
    await expect(service.upsert(workspaceId, userKey, gmail, input())).rejects.toBeInstanceOf(
      NotImplementedException,
    );
    expect(stalwart.setVacation).not.toHaveBeenCalled();
    await expect(service.get(workspaceId, userKey, gmail)).resolves.toMatchObject({
      available: false,
    });
  });

  it('a capable mailbox with no row still reads as null (never configured)', async () => {
    const service = new MailVacationService(prisma, engine());
    await expect(service.get(workspaceId, userKey, hosted)).resolves.toBeNull();
  });

  // EO-ISO-FU-1a: prove the workspaceId predicate in assertMailbox (mail-
  // vacation.service.ts:174-175, the `findFirst({ where: { id: mailboxId,
  // workspaceId } })`) is the ONLY thing that can 404 a foreign mailbox. The
  // mailbox is a SHARED mailbox in a foreign workspace, and the id-scope is
  // stubbed out (assertMailboxVisible resolves) so that WITHOUT the workspaceId
  // predicate the lookup would load the foreign mailbox by id and the
  // (stubbed) fence would let it through: GET would resolve and upsert would
  // write a row. WITH the predicate, the lookup returns null and assertMailbox
  // 404s before assertMailboxVisible runs. Red on removal of the predicate.
  it('get/upsert 404 on a foreign mailbox the id-scope would allow (workspace predicate proven)', async () => {
    const foreignWorkspace = randomUUID();
    await prisma.workspace.create({
      data: {
        id: foreignWorkspace,
        slug: `vac-xws-${foreignWorkspace.slice(0, 8)}`,
        displayName: 'Vac XWS',
      },
    });
    // A SHARED mailbox in the foreign workspace. Stubbed id-scope: visible to
    // everyone, so the workspaceId predicate is the only fence left.
    const foreign = await prisma.mailboxAccount.create({
      data: {
        workspaceId: foreignWorkspace,
        emailAddress: 'xws@example.com',
        provider: 'stalwart',
        ownerKind: MailboxOwnerKind.SHARED,
      },
    });
    const scopeModule = await import('../common/mailbox/mailbox-scope');
    const assertSpy = jest.spyOn(scopeModule, 'assertMailboxVisible').mockResolvedValue(undefined);
    try {
      const service = new MailVacationService(prisma, engine());
      // GET under the owner's OWN workspace: with the workspaceId predicate
      // the lookup 404s before the (stubbed) fence can run; without it, the
      // foreign mailbox would load and the GET would resolve.
      await expect(service.get(workspaceId, userKey, foreign.id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      // upsert likewise 404s and writes no row; without the predicate it
      // would insert mailVacationSetting for the foreign mailbox.
      await expect(
        service.upsert(workspaceId, userKey, foreign.id, input()),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(
        await prisma.mailVacationSetting.findFirst({ where: { mailboxAccountId: foreign.id } }),
      ).toBeNull();
      // The fence was never consulted: the 404 is the predicate's, not the
      // id-scope's. (If the lookup had loaded the mailbox, assertMailboxVisible
      // would have run and the spy would show it.)
      expect(assertSpy).not.toHaveBeenCalled();
    } finally {
      assertSpy.mockRestore();
      await prisma.mailboxAccount.delete({ where: { id: foreign.id } });
      await prisma.workspace.delete({ where: { id: foreignWorkspace } });
    }
  });
});
