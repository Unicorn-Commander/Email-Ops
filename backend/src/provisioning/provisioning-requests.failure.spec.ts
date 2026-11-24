import { ConflictException } from '@nestjs/common';
import { Prisma, ProvisioningRequestState, WorkspaceRole } from '@prisma/client';
import { ProvisioningRequestsService } from './provisioning-requests.service';

/**
 * The approval-replay failure path must never leak driver text (a Prisma
 * error names the table, columns and constraint) into the row's failureReason,
 * which the provisioning view returns to the client. Only a fixed category is
 * stored; the full text stays in the log.
 */
describe('ProvisioningRequestsService.approve failure path', () => {
  const run = (replayError: unknown) => {
    const updateData: Record<string, unknown>[] = [];
    const withWorkspace = jest.fn(
      (_ws: string, _uc: string | null, cb: (tx: any) => Promise<unknown>) =>
        cb({
          mailboxProvisioningRequest: {
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            findFirstOrThrow: jest.fn().mockResolvedValue({
              id: 'req-1',
              workspaceId: 'ws-1',
              kind: 'MAILBOX',
              action: 'CREATE',
              state: 'APPROVED',
              summary: 'create a mailbox',
              requestedByAgentKey: null,
            }),
            update: jest.fn().mockImplementation(
              async (args: { data: Record<string, unknown> }) => {
                updateData.push({ ...args.data });
                return { ...args.data, id: 'req-1' };
              },
            ),
          },
          agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
        }),
    );
    const prisma = { withWorkspace } as never;
    const service = new ProvisioningRequestsService(
      prisma,
      { getEffectivePolicy: async () => ({ approverMinRole: WorkspaceRole.OWNER }) } as never,
      { createMailbox: async () => 'mb-1' } as never,
      {} as never,
    );
    (service as unknown as { replay: () => Promise<string> }).replay = async () => {
      throw replayError;
    };
    return { service, updateData };
  };

  it('stores the fixed database category for a Prisma driver error, never the SQL text', async () => {
    const driverError = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the fields: (`workspace_id`, `email_address`)',
      { code: 'P2002', clientVersion: '5.8.0' },
    );
    const { service, updateData } = run(driverError);
    const view = await service.approve('ws-1', 'uc-1', WorkspaceRole.OWNER, 'req-1');
    const stamped = updateData.at(-1);
    expect(stamped?.state).toBe(ProvisioningRequestState.FAILED);
    expect(view.state).toBe('FAILED');
    expect(view.failure_reason).toBe('provisioning failed (database error)');
    expect(String(view.failure_reason)).not.toContain('Unique constraint');
    expect(String(view.failure_reason)).not.toContain('email_address');
    expect(String(view.failure_reason)).not.toContain('P2002');
  });

  it('stores the fixed generic category for a non-driver failure, never the host or IP', async () => {
    const { service, updateData } = run(
      new Error(
        'the mail engine host mail.internal.example refused the connection (ECONNREFUSED 10.4.0.11:25)',
      ),
    );
    const view = await service.approve('ws-1', 'uc-1', WorkspaceRole.OWNER, 'req-1');
    const stamped = updateData.at(-1);
    expect(stamped?.state).toBe(ProvisioningRequestState.FAILED);
    expect(view.failure_reason).toBe('provisioning failed');
    expect(String(view.failure_reason)).not.toContain('mail.internal.example');
    expect(String(view.failure_reason)).not.toContain('10.4.0.11');
  });

  it('EO168-R3-P3-2: our own refusal (an HttpException) passes through as the reason', async () => {
    const { service } = run(new ConflictException('Mailbox cap reached for this workspace (5).'));
    const view = await service.approve('ws-1', 'uc-1', WorkspaceRole.OWNER, 'req-1');
    expect(view.state).toBe('FAILED');
    expect(view.failure_reason).toBe('Mailbox cap reached for this workspace (5).');
  });
});
