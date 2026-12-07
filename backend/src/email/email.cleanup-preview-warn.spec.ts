import { AgentInboxKind, AgentInboxState } from '@prisma/client';
import { EmailService } from './email.service';

/**
 * EO-SW2-2 (logging-only): the cleanup-preview backfill swallows a resolve
 * failure degrade-clean, but NEVER silently — the catch logs one WARN naming
 * the item id. This pins that the WARN happens (the silent `catch {}` of the
 * older main is what EO-SW2-2 removed; ee2f262 added the WARN, this adds the
 * assertion). Hermetic: the private method runs against a minimal `this`, no
 * DB, no network. Fictional ids only.
 */
describe('EO-SW2-2 cleanup-preview backfill WARN', () => {
  it('logs one WARN naming the item id when the preview resolve fails', async () => {
    const warn = jest.fn();
    const item = {
      id: 'item-9',
      state: AgentInboxState.PENDING,
      kind: AgentInboxKind.CLEANUP,
      payload: { native: true, action: 'ARCHIVE', thread_ids: ['t-1'] },
    };
    const self = {
      logger: { warn },
      resolveNativeCleanupTargets: jest.fn(async () => {
        throw new Error('engine unreachable');
      }),
      prisma: { withWorkspace: jest.fn() },
    };
    await (
      EmailService.prototype as unknown as {
        backfillNativeCleanupTargets(
          this: unknown,
          ws: string,
          uc: string | null,
          items: unknown[],
        ): Promise<void>;
      }
    ).backfillNativeCleanupTargets.call(self, 'ws-1', 'uc-1', [item]);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('resolve cleanup preview failed item=item-9'),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('engine unreachable'));
  });
});
