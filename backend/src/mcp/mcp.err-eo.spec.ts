import { ForbiddenException, Logger } from '@nestjs/common';
import { guardToolCall } from './mcp.service';

/**
 * ERR-EO-3: an MCP tool handler must never echo a raw upstream error to a PAT
 * holder (the MCP SDK returns err.message). guardToolCall logs the detail and
 * rethrows a fixed category.
 */
describe('ERR-EO-3 MCP tool error guard', () => {
  it('passes a successful handler result through unchanged', async () => {
    await expect(guardToolCall(new Logger(), 'health', () => ({ ok: 1 }))).resolves.toEqual({
      ok: 1,
    });
  });

  it('rethrows a fixed category and logs the raw message (truncated), never returns it', async () => {
    const logger = new Logger();
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const raw = 'connect ECONNREFUSED internal-host:5432 SECRET-XYZ';
    await expect(
      guardToolCall(logger, 'send_email', () => {
        throw new Error(raw);
      }),
    ).rejects.toThrow('tool_execution_failed');
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('send_email');
    expect(logged).toContain('internal-host');
    expect(logged).toContain('SECRET-XYZ');
  });

  it('KIT-138-H1: a deliberate HttpException refusal reaches the caller unchanged', async () => {
    const logger = new Logger();
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    await expect(
      guardToolCall(logger, 'approve_inbox_item', () => {
        throw new ForbiddenException('PERSON_SIGN_IN_REQUIRED: sign in as a person.');
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      guardToolCall<string>(logger, 'approve_inbox_item', () => {
        throw new ForbiddenException('PERSON_SIGN_IN_REQUIRED: sign in as a person.');
      }),
    ).rejects.toThrow('PERSON_SIGN_IN_REQUIRED: sign in as a person.');
    expect(warn).not.toHaveBeenCalled();
  });

  it('truncates a long raw message to 200 chars in the log', async () => {
    const logger = new Logger();
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const long = 'A'.repeat(500);
    await expect(
      guardToolCall(logger, 'x', () => {
        throw new Error(long);
      }),
    ).rejects.toThrow('tool_execution_failed');
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('A'.repeat(200));
    expect(logged).not.toContain('A'.repeat(201));
  });
});
