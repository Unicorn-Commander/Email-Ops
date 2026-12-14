/**
 * EO-STATUS-GUARD-1 (S5) on REAL Postgres: SchedulingService.unsnooze claims
 * ACTIVE → CANCELLED BEFORE the external James move.
 *
 *   - two concurrent unsnoozes of the same ACTIVE row: the thread is moved to
 *     the inbox EXACTLY ONCE (the loser's claim matches 0 rows and it skips
 *     the external call — the unguarded order moved it twice);
 *   - a failed move releases the claim (CANCELLED → ACTIVE) so the row stays
 *     actionable, matching the old "move first, flip on success" net state;
 *   - a THROWING move also releases the claim before the error surfaces
 *     (reviewer P2-2: the pre-fix release ran only on the false path, so a
 *     throw stranded the row CANCELLED), and the release is guarded on the
 *     claim's surfacingAt marker so it can never resurrect a legitimate
 *     CANCELLED (reviewer P3-4);
 *   - a successful unsnooze clears the marker: the row is a legitimate
 *     terminal CANCELLED, not a crash-recovery candidate for the wake sweep.
 *
 * Deterministic: the claim is a real Postgres row lock; the fake engine move
 * is delayed to widen the window. Fictional data only.
 */
import { randomUUID } from 'crypto';
import {
  MailboxOwnerKind,
  MembershipStatus,
  SnoozedThreadState,
  User,
  WorkspaceRole,
} from '@prisma/client';
import { TEST_DATABASE_URL } from '../../test/test-db';
import { PrismaService } from '../prisma/prisma.service';
import { SchedulingService } from './scheduling.service';

describe('unsnooze conditional claim (EO-STATUS-GUARD-1 S5, real Postgres)', () => {
  let prisma: PrismaService;
  let user: User;
  const workspaceId = randomUUID();
  const ucUid = `sg1-unsnooze-${randomUUID()}`;
  const moves: string[] = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = new PrismaService();
    await prisma.$connect();
    user = await prisma.user.create({
      data: {
        id: randomUUID(),
        keycloakId: ucUid,
        email: `sg1-unsnooze-${randomUUID()}@example.com`,
        username: `sg1-unsnooze-${randomUUID()}`,
      },
    });
    await prisma.workspace.create({
      data: { id: workspaceId, slug: `sg1-unsnooze-${workspaceId}`, displayName: 'SG1 unsnooze fixture' },
    });
    await prisma.membership.create({
      data: {
        userKey: ucUid,
        workspaceId,
        role: WorkspaceRole.OWNER,
        status: MembershipStatus.ACTIVE,
      },
    });
  });

  afterAll(async () => {
    await prisma.workspace.delete({ where: { id: workspaceId } }); // cascades mailbox+rows
    await prisma.user.delete({ where: { id: user.id } });
    await prisma.$disconnect();
  });

  function service(moveSucceeds: boolean): SchedulingService {
    const stalwart = {
      isConfigured: () => true,
      moveThreadToFolder: jest.fn(async (_address: string, _threadId: string, folder: string) => {
        moves.push(folder);
        await new Promise((resolve) => setTimeout(resolve, 25)); // widen the race window
        return moveSucceeds;
      }),
    };
    const mailProvider = { handles: () => false }; // sovereign lane only
    return new SchedulingService(prisma, stalwart as never, mailProvider as never, {} as never);
  }

  async function activeSnooze(): Promise<string> {
    const mailbox = await prisma.mailboxAccount.create({
      data: {
        workspaceId,
        emailAddress: `sg1-agent-${randomUUID()}@example.com`,
        provider: 'james',
        kind: 'james',
        ownerKind: MailboxOwnerKind.AGENT,
      },
    });
    const row = await prisma.snoozedThread.create({
      data: {
        workspaceId,
        mailboxId: mailbox.id,
        threadId: `sg1-thread-${randomUUID()}`,
        snoozeUntil: new Date(Date.now() + 86_400_000),
      },
    });
    return row.id;
  }

  it('two concurrent unsnoozes: the thread is moved exactly once', async () => {
    moves.length = 0;
    const id = await activeSnooze();
    const svc = service(true);
    const caller = { keycloakId: ucUid };

    const results = await Promise.all([
      svc.unsnooze(caller, workspaceId, id),
      svc.unsnooze(caller, workspaceId, id),
    ]);

    // The winner unsnoozes; the loser's claim matched 0 rows → false, and it
    // never touched the engine.
    expect(results.map((r) => r.unsnoozed).sort()).toEqual([false, true]);
    expect(moves).toEqual(['inbox']); // exactly ONE external move

    const after = await prisma.snoozedThread.findUnique({ where: { id } });
    expect(after?.state).toBe(SnoozedThreadState.CANCELLED);
    // The winner's confirm cleared the claimed-at marker: a legitimate
    // terminal CANCELLED, never a crash-recovery candidate for the wake sweep.
    expect(after?.surfacingAt).toBeNull();
  });

  it('a failed move releases the claim: row stays ACTIVE, unsnoozed false', async () => {
    moves.length = 0;
    const id = await activeSnooze();
    const svc = service(false);

    const result = await svc.unsnooze({ keycloakId: ucUid }, workspaceId, id);

    expect(result).toEqual({ unsnoozed: false });
    const after = await prisma.snoozedThread.findUnique({ where: { id } });
    expect(after?.state).toBe(SnoozedThreadState.ACTIVE); // claim rolled back
    expect(after?.surfacingAt).toBeNull(); // marker cleared with the release
  });

  it('P2-2: a throwing move releases the claim too, then surfaces the error', async () => {
    const id = await activeSnooze();
    const stalwart = {
      isConfigured: () => true,
      moveThreadToFolder: jest.fn(async () => {
        throw new Error('engine down');
      }),
    };
    const svc = new SchedulingService(prisma, stalwart as never, { handles: () => false } as never, {} as never);

    // Pre-fix the release ran only on the false path: a throw stranded the row
    // CANCELLED and the wake sweep (which only takes ACTIVE) could never wake it.
    await expect(svc.unsnooze({ keycloakId: ucUid }, workspaceId, id)).rejects.toThrow('engine down');

    const after = await prisma.snoozedThread.findUnique({ where: { id } });
    expect(after?.state).toBe(SnoozedThreadState.ACTIVE); // claim rolled back
    expect(after?.surfacingAt).toBeNull();
  });
});
