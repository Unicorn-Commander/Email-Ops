import { request as httpRequest, Server } from 'http';
import { AddressInfo } from 'net';
import { PassThrough } from 'stream';
import express from 'express';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import {
  ASSISTANT_BODY_LIMIT_BYTES,
  assistantBodyLimit,
  assistantChatPathPattern,
} from './assistant-body-limit';
import { AssistantStreamController } from './assistant-stream.controller';
import { AssistantController } from '../connected-accounts/assistant.controller';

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

  // ------------------------------------------ EO168-R3-P2-2: the REAL routes

  /** Every POST route the assistant controllers declare, as an Express path. */
  function declaredChatRoutes(): string[] {
    const routes: string[] = [];
    for (const ctrl of [AssistantController, AssistantStreamController]) {
      const base = String(Reflect.getMetadata(PATH_METADATA, ctrl));
      for (const name of Object.getOwnPropertyNames(ctrl.prototype)) {
        const fn = (ctrl.prototype as unknown as Record<string, unknown>)[name];
        if (typeof fn !== 'function') continue;
        if (Reflect.getMetadata(METHOD_METADATA, fn) !== RequestMethod.POST) continue;
        routes.push(`/api/v1/${base}/${String(Reflect.getMetadata(PATH_METADATA, fn))}`);
      }
    }
    return routes;
  }

  it('covers every POST route of the assistant controllers, workspace-scoped included', () => {
    const routes = declaredChatRoutes();
    expect(routes).toEqual(
      expect.arrayContaining([
        '/api/v1/assistant/chat',
        '/api/v1/workspaces/:workspaceId/assistant/chat/stream',
      ]),
    );
    const pattern = assistantChatPathPattern('api/v1');
    for (const r of routes) expect(r.replace(':workspaceId', 'ws-123')).toMatch(pattern);
    // Express routes case-insensitively, so the guard does too.
    expect('/API/V1/Workspaces/ws-1/Assistant/Chat/Stream').toMatch(pattern);
    expect('/api/v1/workspaces/ws-1/assistant/chat/stream/extra').not.toMatch(pattern);
    expect('/api/v1/workspaces/ws-1/emails/compose').not.toMatch(pattern);
  });

  describe('over HTTP, at the URL the frontend calls (frontend/lib/api.ts assistantChatStream)', () => {
    const streamRoute = '/api/v1/workspaces/:workspaceId/assistant/chat/stream';
    const url = `/api/v1/workspaces/${encodeURIComponent('ws-123')}/assistant/chat/stream`;
    const handler = jest.fn((req: express.Request, res: express.Response) => {
      res.status(200).json({ got: req.body });
    });
    let server: Server;
    let port: number;

    beforeAll(async () => {
      expect(declaredChatRoutes()).toContain(streamRoute);
      const app = express();
      // The main.ts order: the guard, then the 10 MB parser, then the route.
      app.use(assistantBodyLimit('api/v1'));
      app.use(express.json({ limit: '10mb' }));
      app.post(streamRoute, handler);
      server = app.listen(0, '127.0.0.1');
      await new Promise<void>((r) => server.once('listening', () => r()));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));
    beforeEach(() => handler.mockClear());

    /** POST; `declared` sets Content-Length, else the body goes chunked. */
    function post(pieces: string[], declared?: number): Promise<{ status: number; body: string }> {
      return new Promise((resolve, reject) => {
        const headers: Record<string, string | number> = { 'content-type': 'application/json' };
        if (declared !== undefined) headers['content-length'] = declared;
        const req = httpRequest(
          { host: '127.0.0.1', port, method: 'POST', path: url, headers },
          (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => {
              resolve({ status: res.statusCode ?? 0, body });
              req.destroy();
            });
          },
        );
        // The server may close before the whole body is written: not an error here.
        req.on('error', (err) => (req.destroyed ? undefined : reject(err)));
        (async () => {
          for (const p of pieces) {
            if (req.destroyed) return;
            req.write(p);
            await new Promise((r) => setImmediate(r));
          }
          if (declared === undefined) req.end();
        })().catch(reject);
      });
    }

    it('a 9 MB declared Content-Length is 413 and the handler never runs', async () => {
      const res = await post(['{"message":"'], 9 * 1024 * 1024);
      expect(res.status).toBe(413);
      expect(handler).not.toHaveBeenCalled();
    });

    it('an over-cap chunked body is 413 and the handler never runs', async () => {
      const piece = 'x'.repeat(32 * 1024);
      const res = await post(['{"message":"', ...Array.from({ length: 8 }, () => piece), '"}']);
      expect(res.status).toBe(413);
      expect(handler).not.toHaveBeenCalled();
    });

    it('a small body reaches the handler, parsed once', async () => {
      const body = JSON.stringify({ message: 'hello', context: { a: 1 } });
      const declared = await post([body], Buffer.byteLength(body));
      expect(declared.status).toBe(200);
      expect(JSON.parse(declared.body)).toEqual({ got: { message: 'hello', context: { a: 1 } } });
      const chunked = await post(['{"message":', '"hi"}']);
      expect(chunked.status).toBe(200);
      expect(JSON.parse(chunked.body)).toEqual({ got: { message: 'hi' } });
      expect(handler).toHaveBeenCalledTimes(2);
    });
  });
});
