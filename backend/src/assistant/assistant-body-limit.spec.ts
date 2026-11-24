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

  it('a chunked body with no Content-Length is 411 on these routes', () => {
    const { res, next } = run('/api/v1/assistant/chat/stream', {});
    expect(res.status).toHaveBeenCalledWith(411);
    expect(next).not.toHaveBeenCalled();
  });

  it('other routes (a 10 MB compose) are untouched', () => {
    const { next } = run('/api/v1/emails/compose', { 'content-length': String(9 * 1024 * 1024) });
    expect(next).toHaveBeenCalled();
    expect(run('/api/v1/assistant/chat', {}, 'GET').next).toHaveBeenCalled();
  });
});
