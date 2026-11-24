import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AssistantChatBody, assertContextSize } from './assistant.controller';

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
    expect(() => assertContextSize(big)).toThrow('32 KB');
  });

  it('assertContextSize passes for a context just under 32 KB', () => {
    const small = { blob: 'x'.repeat(31 * 1024) };
    expect(() => assertContextSize(small)).not.toThrow();
  });
});
