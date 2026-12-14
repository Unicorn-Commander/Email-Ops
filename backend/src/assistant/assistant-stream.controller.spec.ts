import { EventEmitter } from 'events';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma, WorkspaceRole } from '@prisma/client';
import { AssistantStreamController } from './assistant-stream.controller';

/** EO167-F-14: the response close aborts the engine stream for its lifetime. */
describe('AssistantStreamController.chatStream abort wiring', () => {
  function fakeRes() {
    const res = new EventEmitter() as EventEmitter & Record<string, jest.Mock>;
    Object.assign(res, { set: jest.fn(), flushHeaders: jest.fn(), write: jest.fn(), end: jest.fn() });
    return res;
  }

  it('passes a signal that aborts when the browser closes the response mid-stream', async () => {
    let signal: AbortSignal | undefined;
    let pushChunk!: (v: Uint8Array | null) => void;
    const reader = {
      read: jest.fn(
        () =>
          new Promise((resolve, reject) => {
            pushChunk = (v) => (v ? resolve({ done: false, value: v }) : resolve({ done: true }));
            signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
      cancel: jest.fn().mockResolvedValue(undefined),
    };
    const engine = {
      chatStream: jest.fn(async (_m: string, _c: unknown, opts?: { signal?: AbortSignal }) => {
        signal = opts?.signal;
        return { body: { getReader: () => reader } };
      }),
    };
    const ctrl = new AssistantStreamController(
      engine as never,
      {} as never,
      {} as never,
      { resolveWithRole: async () => ({ workspaceId: 'ws1', role: 'MEMBER' }) } as never,
    );
    const res = fakeRes();
    const done = ctrl.chatStream('ws1', {} as never, { message: 'hi' }, res as never);
    await new Promise((r) => setImmediate(r));
    expect(signal).toBeDefined();
    expect(signal!.aborted).toBe(false);

    res.emit('close'); // the browser went away mid-body
    await done;
    expect(signal!.aborted).toBe(true);
    expect(reader.cancel).toHaveBeenCalled();
    // Nothing is written to a closed response.
    expect(res.end).not.toHaveBeenCalled();
    expect(pushChunk).toBeDefined();
  });
});

/**
 * EO-ROLE-FLOOR-1 send-back B4: a VIEWER may chat, but the action lane stages
 * NOTHING (no draft, no cleanup) and the reply says plainly why. The role is
 * resolved exactly like the guard does (resolveWithRole). MEMBER staging is
 * unchanged. Pure unit: fake engine/email/membership, no DB, no network.
 */
describe('AssistantStreamController VIEWER staging floor (EO-ROLE-FLOOR-1 B4)', () => {
  function fakeRes() {
    const res = new EventEmitter() as EventEmitter & Record<string, jest.Mock>;
    Object.assign(res, { set: jest.fn(), flushHeaders: jest.fn(), write: jest.fn(), end: jest.fn() });
    return res;
  }

  function engineWithActions() {
    const frame =
      'event: actions\ndata: ' +
      JSON.stringify({
        actions: [{ type: 'compose', to: 'someone@example.test', subject: 'hi', body: 'the body' }],
      }) +
      '\n\n';
    let sent = false;
    const reader = {
      read: jest.fn(async () =>
        sent
          ? { done: true }
          : ((sent = true), { done: false, value: new TextEncoder().encode(frame) }),
      ),
      cancel: jest.fn().mockResolvedValue(undefined),
    };
    return { chatStream: jest.fn(async () => ({ body: { getReader: () => reader } })) };
  }

  function setup(role: WorkspaceRole) {
    const email = {
      composeEmail: jest.fn(async () => ({ id: 'msg-1' })),
      listAgentInbox: jest.fn(async () => [{ id: 'item-1', message_id: 'msg-1' }]),
    };
    const membership = {
      resolveWithRole: jest.fn(async () => ({ workspaceId: 'ws1', role })),
    };
    const ctrl = new AssistantStreamController(
      engineWithActions() as never,
      email as never,
      {} as never,
      membership as never,
    );
    return { ctrl, email, membership };
  }

  it('VIEWER chat with a compose intent stages 0 agent-inbox rows and says plainly why', async () => {
    const { ctrl, email } = setup(WorkspaceRole.VIEWER);
    const res = fakeRes();
    await ctrl.chatStream('ws1', {} as never, { message: 'write a reply' }, res as never);
    expect(email.composeEmail).not.toHaveBeenCalled();
    const written = res.write.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(written).not.toContain('event: actions');
    expect(written).toContain('VIEWER');
    expect(written).toContain('staged no mail actions');
  });

  it('MEMBER chat with a compose intent stages 1 agent-inbox row (unchanged)', async () => {
    const { ctrl, email } = setup(WorkspaceRole.MEMBER);
    const res = fakeRes();
    await ctrl.chatStream('ws1', {} as never, { message: 'write a reply' }, res as never);
    expect(email.composeEmail).toHaveBeenCalledTimes(1);
    const written = res.write.mock.calls.map((c: unknown[]) => String(c[0])).join('');
    expect(written).toContain('event: actions');
  });

  // EO-ERRMASK-FIX-1d relabeled this expectation: a membership lookup FAILURE
  // still stages nothing (fail-CLOSED is unchanged), but it is no longer
  // silently answered as "below the floor" - the stream never opens and the
  // caller gets a retryable 503 instead.
  it('a membership lookup failure fails closed (stages nothing) as a retryable 503', async () => {
    const email = { composeEmail: jest.fn(), listAgentInbox: jest.fn(async () => []) };
    const ctrl = new AssistantStreamController(
      engineWithActions() as never,
      email as never,
      {} as never,
      { resolveWithRole: async () => { throw new Error('db down'); } } as never,
    );
    const res = fakeRes();
    await expect(
      ctrl.chatStream('ws1', {} as never, { message: 'write a reply' }, res as never),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(email.composeEmail).not.toHaveBeenCalled();
    expect(res.flushHeaders).not.toHaveBeenCalled();
  });
});

/**
 * EO-ERRMASK-FIX-1d: the staging floor stays fail-CLOSED (nothing stages on
 * an error), but a role-resolution OUTAGE is not "below the floor" - it
 * answers a retryable 503 (and logs the error class) instead of a silent
 * false that blames the user for a database failure.
 */
describe('AssistantStreamController role-check outage honesty (EO-ERRMASK-FIX-1d)', () => {
  function ctrlWith(resolveWithRole: jest.Mock) {
    return new AssistantStreamController(
      {} as never,
      {} as never,
      {} as never,
      { resolveWithRole } as never,
    );
  }

  it('a Prisma connection error in the role check answers 503, not false', async () => {
    const resolveWithRole = jest.fn().mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Can't reach database server at `db:5432`", {
        code: 'P1001',
        clientVersion: '5.22.0',
      }),
    );
    const ctrl = ctrlWith(resolveWithRole);
    await expect(
      (ctrl as { mayStageMailActions: (u: unknown, w: string) => Promise<boolean> })
        .mayStageMailActions({ id: 'u1' }, 'ws1'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('a genuine authz rejection (not a member) stays fail-closed false (unchanged)', async () => {
    const resolveWithRole = jest.fn().mockRejectedValue(new ForbiddenException('no membership'));
    const ctrl = ctrlWith(resolveWithRole);
    await expect(
      (ctrl as { mayStageMailActions: (u: unknown, w: string) => Promise<boolean> })
        .mayStageMailActions({ id: 'u1' }, 'ws1'),
    ).resolves.toBe(false);
  });
});
