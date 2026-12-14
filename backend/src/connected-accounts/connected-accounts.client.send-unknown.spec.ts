import { ConsoleLogger, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CleanerEngineClient } from './connected-accounts.client';

/**
 * EO-ENGINE-UNKNOWN-1: a lost Cleaner Engine reply on /mail/send must read as
 * an UNKNOWN outcome, never as a definite not-sent, so an approval retry
 * cannot send the same mail twice. NEVER SENT (null) is reserved for the
 * cases that provably happened before the request left the engine's reach:
 * dormant config, connect-refused / DNS-failed transport errors, and a 4xx
 * the engine answers before sending. Drafts and reads keep the old null
 * behaviour untouched.
 *
 * Fictional people and hosts (example.com) only. Fetch is mocked: no network.
 */

const ENV = {
  CLEANER_ENGINE_URL: 'http://engine.example.com',
  CLEANER_ENGINE_TOKEN: 'engine-secret',
};

function make(env: Record<string, string | undefined> = ENV): CleanerEngineClient {
  const config = { get: (k: string) => env[k] } as unknown as ConfigService;
  return new CleanerEngineClient(config);
}

const creds = { token: 'user-access-token' };
const message = {
  from: 'desk@example.com',
  to: 'jane@example.com',
  subject: 'Following up',
  body: 'Hi Jane.',
};

function send(client: CleanerEngineClient) {
  return client.sendMail('gmail', creds, message);
}

function jsonRes(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** Mirrors undici: a rejected fetch whose cause carries the system error code. */
function transportError(code: string): TypeError {
  const cause = Object.assign(new Error(`connect ${code}`), { code });
  return Object.assign(new TypeError('fetch failed'), { cause });
}

describe('CleanerEngineClient.sendMail outcome classification (EO-ENGINE-UNKNOWN-1)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('timeout abort on /mail/send -> outcome UNKNOWN, not not-sent', async () => {
    jest.useFakeTimers();
    try {
      jest.spyOn(global, 'fetch').mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            (init as RequestInit).signal?.addEventListener('abort', () =>
              reject(
                Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }),
              ),
            );
          }),
      );
      const pending = send(make());
      await jest.advanceTimersByTimeAsync(10_001);
      expect(await pending).toMatchObject({
        accepted: false,
        provider_message_id: null,
        thread_id: null,
        reason: 'UNKNOWN_OUTCOME',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('HTTP 502 -> outcome UNKNOWN (the engine may already have handed the mail over)', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonRes(502, { error: 'bad gateway' }));
    expect(await send(make())).toMatchObject({ accepted: false, reason: 'UNKNOWN_OUTCOME' });
  });

  it('2xx with a non-JSON body -> outcome UNKNOWN', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => JSON.parse('<html>'),
      } as unknown as Response);
    expect(await send(make())).toMatchObject({ accepted: false, reason: 'UNKNOWN_OUTCOME' });
  });

  it('socket reset after connect -> outcome UNKNOWN (cannot prove the mail stayed)', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(transportError('ECONNRESET'));
    expect(await send(make())).toMatchObject({ accepted: false, reason: 'UNKNOWN_OUTCOME' });
  });

  it('an unclassifiable transport error -> outcome UNKNOWN (fail toward not double-sending)', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('fictional engine blow-up'));
    expect(await send(make())).toMatchObject({ accepted: false, reason: 'UNKNOWN_OUTCOME' });
  });

  it('ECONNREFUSED -> null (never sent, retryable)', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(transportError('ECONNREFUSED'));
    expect(await send(make())).toBeNull();
  });

  it('DNS failures (ENOTFOUND / EAI_AGAIN) -> null (never sent, retryable)', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(transportError('ENOTFOUND'));
    expect(await send(make())).toBeNull();
    jest.spyOn(global, 'fetch').mockRejectedValue(transportError('EAI_AGAIN'));
    expect(await send(make())).toBeNull();
  });

  it('a pre-send 4xx the engine answers (400/401/403/422) -> null (never sent)', async () => {
    for (const status of [400, 401, 403, 422]) {
      jest.spyOn(global, 'fetch').mockResolvedValue(jsonRes(status, { detail: 'refused' }));
      expect(await send(make())).toBeNull();
    }
  });

  it('no token configured -> null and the engine is never called', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    const client = make({
      CLEANER_ENGINE_URL: 'http://engine.example.com',
      CLEANER_ENGINE_TOKEN: '  ',
    });
    expect(await send(client)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a successful 2xx JSON reply passes through unchanged', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        jsonRes(200, {
          accepted: true,
          provider_message_id: 'gm-1',
          thread_id: 'th-1',
          reason: null,
        }),
      );
    expect(await send(make())).toEqual({
      accepted: true,
      provider_message_id: 'gm-1',
      thread_id: 'th-1',
      reason: null,
    });
  });

  it('the engine-typed accepted:false reply is NOT rewritten into unknown', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        jsonRes(200, {
          accepted: false,
          provider_message_id: null,
          thread_id: null,
          reason: 'provider refused',
        }),
      );
    expect(await send(make())).toMatchObject({ accepted: false, reason: 'provider refused' });
  });

  it('logs the error class only - never an address, token or body', async () => {
    const warns: string[] = [];
    Logger.overrideLogger({
      log: () => undefined,
      warn: (msg: unknown) => warns.push(String(msg)),
      error: () => undefined,
      debug: () => undefined,
      verbose: () => undefined,
    } as never);
    try {
      jest.spyOn(global, 'fetch').mockRejectedValue(transportError('ECONNRESET'));
      await send(make());
    } finally {
      Logger.overrideLogger(new ConsoleLogger());
    }
    expect(warns.join('\n')).toMatch(/class=TypeError/);
    expect(warns.join('\n')).not.toMatch(
      /jane@|desk@|user-access-token|engine-secret|fetch failed/,
    );
  });
});

describe('CleanerEngineClient non-send paths keep the old null degrade (EO-ENGINE-UNKNOWN-1)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('createMailDraft: timeout, 502 and ECONNRESET all keep returning null', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(
        Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }),
      );
    expect(await make().createMailDraft('gmail', creds, message)).toBeNull();
    jest.spyOn(global, 'fetch').mockResolvedValue(jsonRes(502, { error: 'bad gateway' }));
    expect(await make().createMailDraft('gmail', creds, message)).toBeNull();
    jest.spyOn(global, 'fetch').mockRejectedValue(transportError('ECONNRESET'));
    expect(await make().createMailDraft('gmail', creds, message)).toBeNull();
  });

  it('read paths unchanged: listMailThreads still classifies by status', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(transportError('ECONNRESET'));
    const out = await make().listMailThreads('gmail', creds, 'inbox', 50);
    expect(out).toMatchObject({ threads: [], status: 'engine_unreachable' });
    expect(JSON.stringify(out)).not.toMatch(/user-access-token|engine-secret/);
  });
});
