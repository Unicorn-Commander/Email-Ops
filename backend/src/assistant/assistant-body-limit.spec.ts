import { PassThrough } from 'stream';
import { ASSISTANT_BODY_LIMIT_BYTES, assistantBodyLimit } from './assistant-body-limit';

/** EO167-F-15: the assistant routes' own body cap, ahead of the 10 MB parser. */
describe('assistantBodyLimit', () => {
  const mw = assistantBodyLimit('api/v1');

  function run(url: string, headers: Record<string, string>, method = 'POST') {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    mw({ method, originalUrl: url, url, headers } as never, res as never, next);
    return { res, next };
  }

  it.each(['/api/v1/assistant/chat', '/api/v1/assistant/chat/stream', '/api/v1/assistant/chat/?x=1'])(
    '%s: over the cap is 413 and never reaches the parser',
    (url) => {
      const { res, next } = run(url, { 'content-length': String(ASSISTANT_BODY_LIMIT_BYTES + 1) });
      expect(res.status).toHaveBeenCalledWith(413);
      expect(next).not.toHaveBeenCalled();
    },
  );

  it('a body within the cap passes', () => {
    const { next } = run('/api/v1/assistant/chat', { 'content-length': '512' });
    expect(next).toHaveBeenCalled();
  });

  /** A chunked request: no Content-Length, the body streamed in pieces. */
  function chunked(pieces: string[], type = 'application/json') {
    const req = Object.assign(new PassThrough(), {
      method: 'POST',
      originalUrl: '/api/v1/assistant/chat/stream',
      url: '/api/v1/assistant/chat/stream',
      headers: { 'content-type': type, 'transfer-encoding': 'chunked' },
    }) as PassThrough & { body?: unknown; _body?: boolean };
    const res = {
      headersSent: false,
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      setHeader: jest.fn(),
    };
    const settled = new Promise<'next' | number>((resolve) => {
      res.json.mockImplementation(() => {
        resolve(res.status.mock.calls[0][0]);
        return res;
      });
      mw(req as never, res as never, () => resolve('next'));
    });
    for (const p of pieces) req.write(p);
    req.end();
    return { req, res, settled };
  }

  it('EO168-R2-P3-4: a chunked body within the cap is parsed here and the 10 MB parser skips it', async () => {
    const { req, settled } = chunked(['{"message":', '"hello","context":{"a":1}}']);
    expect(await settled).toBe('next');
    expect(req.body).toEqual({ message: 'hello', context: { a: 1 } });
    expect(req._body).toBe(true);
  });

  it('EO168-R2-P3-4: a chunked body over the cap is 413 by counted bytes, never 411', async () => {
    const piece = 'x'.repeat(16 * 1024);
    const pieces = ['{"message":"', ...Array.from({ length: 9 }, () => piece), '"}'];
    const { res, settled } = chunked(pieces);
    expect(await settled).toBe(413);
    expect(res.status).not.toHaveBeenCalledWith(411);
  });

  it('EO168-R2-P3-4: a chunked body that is not JSON is 415, malformed JSON is 400', async () => {
    expect(await chunked(['a=1'], 'application/x-www-form-urlencoded').settled).toBe(415);
    expect(await chunked(['{"message":']).settled).toBe(400);
  });

  it('other routes (a 10 MB compose) are untouched', () => {
    const { next } = run('/api/v1/emails/compose', { 'content-length': String(9 * 1024 * 1024) });
    expect(next).toHaveBeenCalled();
    expect(run('/api/v1/assistant/chat', {}, 'GET').next).toHaveBeenCalled();
  });
});
