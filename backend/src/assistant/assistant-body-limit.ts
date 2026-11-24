import type { NextFunction, Request, Response } from 'express';

/**
 * A route-level body cap for the assistant chat routes (EO167-F-15). The global
 * JSON parser accepts 10 MB (compose bodies carry inline images); the chat DTOs
 * allow an 8,000-char message and a 32 KB context, so anything much larger is
 * refused here with 413 before the 10 MB parser buffers it. Runs ahead of the
 * body parsers (main.ts).
 *
 * A declared Content-Length over the cap is refused without reading. A body
 * with no Content-Length (chunked) is read here with its streamed bytes counted
 * against the cap (EO168-R2-P3-4): over it is 413, within it the JSON is parsed
 * here. The 10 MB parser then skips it: body-parser 2 skips a request whose
 * stream already ended (on-finished), and `_body` covers body-parser 1.
 */
export const ASSISTANT_BODY_LIMIT_BYTES = 128 * 1024;

type ParsedRequest = Request & { _body?: boolean };

function refuse(res: Response, status: number, message: string): void {
  if (res.headersSent) return;
  res.status(status).json({ statusCode: status, message });
}

function isJson(req: Request): boolean {
  const type = String(req.headers['content-type'] ?? '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  return type === 'application/json' || type.endsWith('+json');
}

/** Read a body of unknown length, counting bytes against the cap. */
function readCapped(req: ParsedRequest, res: Response, next: NextFunction): void {
  const chunks: Buffer[] = [];
  let total = 0;
  let done = false;
  const finish = (fn: () => void) => {
    if (done) return;
    done = true;
    req.removeListener('data', onData);
    req.removeListener('end', onEnd);
    req.removeListener('error', onError);
    fn();
  };
  const onData = (chunk: Buffer | string) => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > ASSISTANT_BODY_LIMIT_BYTES) {
      finish(() => {
        // Stop reading the rest and close the connection after the reply.
        req.pause();
        res.setHeader('Connection', 'close');
        refuse(res, 413, 'Request body too large');
      });
      return;
    }
    chunks.push(buf);
  };
  const onEnd = () =>
    finish(() => {
      if (total === 0) {
        req.body = {};
        req._body = true;
        return next();
      }
      if (!isJson(req)) return refuse(res, 415, 'Unsupported Media Type');
      try {
        req.body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return refuse(res, 400, 'Malformed JSON body');
      }
      req._body = true;
      next();
    });
  const onError = () => finish(() => refuse(res, 400, 'Request body could not be read'));
  req.on('data', onData);
  req.on('end', onEnd);
  req.on('error', onError);
}

/**
 * The guarded routes (EO168-R3-P2-2): POST <prefix>/assistant/chat
 * (AssistantController) and POST <prefix>/workspaces/:workspaceId/assistant/
 * chat/stream (AssistantStreamController, the route the frontend streams
 * through), plus the unscoped and scoped twins of each so a route moved
 * between the two shapes stays covered. Case-insensitive like Express routing.
 */
export function assistantChatPathPattern(apiPrefix: string): RegExp {
  const prefix = `/${apiPrefix.replace(/^\/+|\/+$/g, '')}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${prefix}(?:/workspaces/[^/]+)?/assistant/chat(?:/stream)?$`, 'i');
}

export function assistantBodyLimit(apiPrefix: string) {
  const guarded = assistantChatPathPattern(apiPrefix);
  return (req: Request, res: Response, next: NextFunction): void => {
    const path = (req.originalUrl ?? req.url ?? '').split('?', 1)[0].replace(/\/+$/, '');
    if (req.method !== 'POST' || !guarded.test(path)) return next();
    const header = req.headers['content-length'];
    if (header === undefined) return readCapped(req as ParsedRequest, res, next);
    const length = Number(header);
    if (!Number.isFinite(length) || length > ASSISTANT_BODY_LIMIT_BYTES) {
      refuse(res, 413, 'Request body too large');
      return;
    }
    next();
  };
}
