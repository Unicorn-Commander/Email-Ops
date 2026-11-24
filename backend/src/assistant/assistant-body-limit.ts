import type { NextFunction, Request, Response } from 'express';

/**
 * A route-level body cap for the assistant chat routes (EO167-F-15). The global
 * JSON parser accepts 10 MB (compose bodies carry inline images); the chat DTOs
 * allow an 8,000-char message and a 32 KB context, so anything much larger is
 * refused here with 413 before the 10 MB parser buffers it. Runs ahead of the
 * body parsers (main.ts). A body with no Content-Length (chunked) gets 411: the
 * browser client always sends one.
 */
export const ASSISTANT_BODY_LIMIT_BYTES = 128 * 1024;

export function assistantBodyLimit(apiPrefix: string) {
  const prefix = `/${apiPrefix.replace(/^\/+|\/+$/g, '')}`;
  const guarded = new Set([`${prefix}/assistant/chat`, `${prefix}/assistant/chat/stream`]);
  return (req: Request, res: Response, next: NextFunction): void => {
    const path = (req.originalUrl ?? req.url ?? '').split('?', 1)[0].replace(/\/+$/, '');
    if (req.method !== 'POST' || !guarded.has(path)) return next();
    const header = req.headers['content-length'];
    if (header === undefined) {
      res.status(411).json({ statusCode: 411, message: 'Content-Length required' });
      return;
    }
    const length = Number(header);
    if (!Number.isFinite(length) || length > ASSISTANT_BODY_LIMIT_BYTES) {
      res.status(413).json({ statusCode: 413, message: 'Request body too large' });
      return;
    }
    next();
  };
}
