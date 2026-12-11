import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BadRequestException } from '@nestjs/common';
import { AssistantStreamController } from '../assistant/assistant-stream.controller';
import { AssistantChatBody, AssistantController, assertContextSize } from './assistant.controller';

describe('AssistantChatBody DTO validation (size-cap sweep)', () => {
  it('accepts a normal message + context', async () => {
    const dto = plainToInstance(AssistantChatBody, {
      message: 'hello',
      context: { mailbox: 'inbox' },
    });
    const errors = await validate(dto as object);
    expect(errors).toHaveLength(0);
  });

  it('rejects a message over 8000 chars', async () => {
    const dto = plainToInstance(AssistantChatBody, {
      message: 'x'.repeat(8001),
      context: {},
    });
    const errors = await validate(dto as object);
    expect(errors.some((e) => e.property === 'message')).toBe(true);
  });

  it('assertContextSize throws for a context over 32 KB serialized', () => {
    const big = { blob: 'x'.repeat(33 * 1024) };
    expect(() => assertContextSize(big)).toThrow(BadRequestException);
    expect(() => assertContextSize(big)).toThrow('32 KB');
  });

  it('assertContextSize passes for a context just under 32 KB', () => {
    const small = { blob: 'x'.repeat(31 * 1024) };
    expect(() => assertContextSize(small)).not.toThrow();
  });
});

describe('EO167-F-15: an oversize context is a 400 before any engine call', () => {
  const big = { blob: 'x'.repeat(33 * 1024) };

  it('POST /assistant/chat', async () => {
    const engine = { chat: jest.fn() };
    const ctrl = new AssistantController(engine as never);
    await expect(ctrl.chat({ message: 'hi', context: big })).rejects.toBeInstanceOf(BadRequestException);
    expect(engine.chat).not.toHaveBeenCalled();
  });

  it('POST /assistant/chat/stream: refused before the SSE headers are sent', async () => {
    const engine = { chatStream: jest.fn() };
    const res = { set: jest.fn(), flushHeaders: jest.fn(), write: jest.fn(), end: jest.fn(), on: jest.fn() };
    const ctrl = new AssistantStreamController(
      engine as never,
      {} as never,
      {} as never,
      { resolveWithRole: async () => ({ workspaceId: 'ws1', role: 'MEMBER' }) } as never,
    );
    await expect(
      ctrl.chatStream('ws1', {} as never, { message: 'hi', context: big }, res as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(engine.chatStream).not.toHaveBeenCalled();
    expect(res.set).not.toHaveBeenCalled();
  });
});
