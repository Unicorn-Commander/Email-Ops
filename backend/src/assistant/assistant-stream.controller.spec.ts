import { EventEmitter } from 'events';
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
    const ctrl = new AssistantStreamController(engine as never, {} as never, {} as never);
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
