import { AgentInboxKind, AgentInboxState, MessageDisposition } from '@prisma/client';
import { EmailService } from './email.service';

/**
 * EO-ERRMASK-P3-1b (cleanup confirm card): a James or withWorkspace read error
 * used to degrade the target preview to [] and the card then presented that
 * partial (or empty) list as a complete answer. The resolve now reports
 * `scanError` + a FIXED short reason (never the exception text), the staged
 * payload carries the flag so the card can say "Could not read every message;
 * try again", and the backfill refuses to freeze an incomplete preview.
 * The genuine clean result (readable mailboxes, some ids not found) is
 * unchanged: scanError false, rows as resolved.
 *
 * Hermetic: the private methods run against a minimal `this` (no DB, no
 * network, fictional ids), same harness style as email.cleanup-preview-warn.
 */

type ResolveResult = {
  rows: Array<{ subject: string | null; sender: string | null }>;
  scanError: boolean;
  scanReason: string | null;
};

function resolveSelf(opts: {
  mailboxError?: Error;
  jamesErrorOn?: string;
  threadsByMailbox?: Map<
    string,
    Array<{ id: string; subject: string | null; sender: string | null }>
  >;
}) {
  const mailboxes = Array.from(opts.threadsByMailbox?.keys() ?? ['sovereign-1@example.com']);
  const tx = {};
  const self = {
    logger: { warn: jest.fn() },
    prisma: {
      withWorkspace: jest.fn((_ws: string, _uc: string | null, fn: (t: unknown) => unknown) => {
        if (opts.mailboxError) throw opts.mailboxError;
        return Promise.resolve(fn(tx));
      }),
    },
    readableMailboxes: jest.fn(async () =>
      mailboxes.map((emailAddress) => ({ emailAddress, provider: 'stalwart' })),
    ),
    mailProvider: { handles: () => false },
    stalwart: {
      listFolderThreads: jest.fn(async (emailAddress: string) => {
        if (opts.jamesErrorOn === emailAddress) throw new Error('jmap 500 boom');
        const rows = opts.threadsByMailbox?.get(emailAddress) ?? [];
        return {
          threads: rows.map((r) => ({
            id: r.id,
            subject: r.subject,
            participants: r.sender ? [{ name: r.sender, address: 'sender@example.com' }] : [],
          })),
        };
      }),
    },
  };
  return self;
}

function callResolve(self: unknown, threadIds: string[]): Promise<ResolveResult> {
  return (
    EmailService.prototype as unknown as {
      resolveNativeCleanupTargets(
        this: unknown,
        ws: string,
        uc: string | null,
        ids: string[],
        limit: number,
      ): Promise<ResolveResult>;
    }
  ).resolveNativeCleanupTargets.call(self, 'ws-1', 'uc-1', threadIds, 8);
}

describe('EO-ERRMASK-P3-1b cleanup preview scanError', () => {
  it('a withWorkspace/readable-mailboxes failure yields scanError, not a silent [] card', async () => {
    const self = resolveSelf({ mailboxError: new Error('database connection lost') });
    const out = await callResolve(self, ['t-1']);
    expect(out).toEqual({
      rows: [],
      scanError: true,
      scanReason: 'mailbox_list_unavailable',
    });
    expect(JSON.stringify(out)).not.toContain('database connection lost');
  });

  it('an unreachable James mailbox truncates the preview with scanError (partial rows kept)', async () => {
    const byMailbox = new Map([
      ['sovereign-1@example.com', [{ id: 't-1', subject: 'Invoice', sender: 'Acme' }]],
      ['sovereign-2@example.com', [{ id: 't-2', subject: 'Receipt', sender: 'Store' }]],
    ]);
    const self = resolveSelf({
      jamesErrorOn: 'sovereign-2@example.com',
      threadsByMailbox: byMailbox,
    });
    const out = await callResolve(self, ['t-1', 't-2']);
    expect(out.rows).toEqual([{ subject: 'Invoice', sender: 'Acme' }]);
    expect(out.scanError).toBe(true);
    expect(out.scanReason).toBe('message_read_failed');
    expect(JSON.stringify(out)).not.toContain('jmap 500 boom');
  });

  it('a clean scan keeps scanError false and the row list exactly as resolved', async () => {
    const byMailbox = new Map([
      ['sovereign-1@example.com', [{ id: 't-1', subject: 'Invoice', sender: 'Acme' }]],
    ]);
    const self = resolveSelf({ threadsByMailbox: byMailbox });
    const out = await callResolve(self, ['t-1', 't-404']);
    expect(out).toEqual({
      rows: [{ subject: 'Invoice', sender: 'Acme' }],
      scanError: false,
      scanReason: null,
    });
  });

  it('no requested ids: honest empty with scanError false (unchanged shape)', async () => {
    const self = resolveSelf({ mailboxError: new Error('never reached') });
    const out = await callResolve(self, []);
    expect(out).toEqual({ rows: [], scanError: false, scanReason: null });
  });
});

describe('EO-ERRMASK-P3-1b stageNativeCleanup carries scanError onto the confirm card', () => {
  function stageSelf(resolveResult: ResolveResult) {
    const tx = {
      agentInboxItem: { create: jest.fn(async ({ data }: any) => ({ id: 'item-1', ...data })) },
    };
    const self = {
      assertAgentWriteAllowed: jest.fn(async () => undefined),
      dispositionFolder: () => 'archive',
      resolveNativeCleanupTargets: jest.fn(async () => resolveResult),
      prisma: {
        withWorkspace: (_ws: string, _uc: string | null, fn: (t: unknown) => unknown) =>
          Promise.resolve(fn(tx)),
      },
      fireApprovalNotice: jest.fn(),
      inboxView: (item: { id: string; payload: unknown }) => ({
        id: item.id,
        payload: item.payload,
      }),
    };
    return { self, tx };
  }

  function callStage(self: unknown): Promise<unknown> {
    return (
      EmailService.prototype as unknown as {
        stageNativeCleanup(
          this: unknown,
          ws: string,
          uc: string | null,
          disposition: MessageDisposition,
          ids: string[],
          opts?: { agentKey?: string | null; reason?: string | null },
        ): Promise<unknown>;
      }
    ).stageNativeCleanup.call(self, 'ws-1', 'uc-1', MessageDisposition.ARCHIVE, ['t-1', 't-2'], {});
  }

  it('stages targets with scanError + scanReason so the card cannot look complete', async () => {
    const { self, tx } = stageSelf({
      rows: [{ subject: 'Invoice', sender: 'Acme' }],
      scanError: true,
      scanReason: 'message_read_failed',
    });
    await callStage(self);
    const data = tx.agentInboxItem.create.mock.calls[0][0].data;
    expect(data.payload.targets.scanError).toBe(true);
    expect(data.payload.targets.scanReason).toBe('message_read_failed');
    expect(data.payload.targets.rows).toEqual([{ subject: 'Invoice', sender: 'Acme' }]);
  });

  it('a clean resolve stages exactly the old payload shape (no scanError keys)', async () => {
    const { self, tx } = stageSelf({
      rows: [{ subject: 'Invoice', sender: 'Acme' }],
      scanError: false,
      scanReason: null,
    });
    await callStage(self);
    const data = tx.agentInboxItem.create.mock.calls[0][0].data;
    expect(data.payload.targets).toEqual({
      verb: 'Archive',
      scope: 'threads',
      provider: 'this inbox',
      total: 2,
      rows: [{ subject: 'Invoice', sender: 'Acme' }],
      truncated: true,
    });
  });
});

describe('EO-ERRMASK-P3-1b backfill refuses to freeze a scanError preview', () => {
  function backfillSelf(resolveResult: ResolveResult) {
    const tx = {
      agentInboxItem: { updateMany: jest.fn(async () => ({ count: 1 })) },
    };
    const self = {
      logger: { warn: jest.fn() },
      resolveNativeCleanupTargets: jest.fn(async () => resolveResult),
      prisma: {
        withWorkspace: (_ws: string, _uc: string | null, fn: (t: unknown) => unknown) =>
          Promise.resolve(fn(tx)),
      },
    };
    const item = {
      id: 'item-1',
      state: AgentInboxState.PENDING,
      kind: AgentInboxKind.CLEANUP,
      payload: { native: true, action: 'ARCHIVE', thread_ids: ['t-1', 't-2'] },
    };
    return { self, tx, item };
  }

  function callBackfill(self: unknown, items: unknown[]): Promise<void> {
    return (
      EmailService.prototype as unknown as {
        backfillNativeCleanupTargets(
          this: unknown,
          ws: string,
          uc: string | null,
          items: unknown[],
        ): Promise<void>;
      }
    ).backfillNativeCleanupTargets.call(self, 'ws-1', 'uc-1', items);
  }

  it('a partial preview from an erroring scan is NOT persisted (retry on a later list)', async () => {
    const { self, tx, item } = backfillSelf({
      rows: [{ subject: 'Invoice', sender: 'Acme' }],
      scanError: true,
      scanReason: 'message_read_failed',
    });
    await callBackfill(self, [item]);
    expect(tx.agentInboxItem.updateMany).not.toHaveBeenCalled();
    expect(item.payload).not.toHaveProperty('targets');
  });

  it('a clean partial preview still persists the resolved rows (unchanged behavior)', async () => {
    const { self, tx, item } = backfillSelf({
      rows: [{ subject: 'Invoice', sender: 'Acme' }],
      scanError: false,
      scanReason: null,
    });
    await callBackfill(self, [item]);
    expect(tx.agentInboxItem.updateMany).toHaveBeenCalledTimes(1);
    const payload = tx.agentInboxItem.updateMany.mock.calls[0][0].data.payload;
    expect(payload.targets.rows).toEqual([{ subject: 'Invoice', sender: 'Acme' }]);
    expect(payload.targets.scanError).toBeUndefined();
  });
});
