import {
  ExecutionContext,
  ForbiddenException,
  INestApplication,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { Request, Response } from 'express';
import { AuthService } from '../auth/auth.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { PatService } from '../auth/pat.service';
import { MCP_TOKEN_HINT } from '../auth/oauth-discovery/mcp-auth-header';
import { MCP_PATH } from '../auth/oauth-discovery/oauth-discovery.service';
import {
  NO_WORKSPACE_ACCESS_RESPONSE,
  NoWorkspaceAccessException,
} from '../auth/no-workspace-access.exception';
import { McpController } from './mcp.controller';
import { McpService } from './mcp.service';
import { McpUnauthorizedHintFilter } from './mcp-unauthorized-hint.filter';

/**
 * MCP-401-TOKEN-HINT-1: every 401 the MCP endpoint returns carries one more
 * line in its body — where a token comes from — with the status, headers and
 * WWW-Authenticate challenge exactly as before.
 *
 * Proven end to end: a REAL Nest/Express app with the REAL McpController,
 * ExplicitCredentialGuard, JwtAuthGuard and JwtStrategy (no DB, no network —
 * the 401 happens in the guard, before any tool runs). The filter's
 * pass-through fidelity (403s and non-MCP 401s byte-identical) is unit-tested
 * on the filter itself.
 *
 * Fictional data only (example.test).
 */

const mcpBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

describe('MCP 401 token hint (MCP-401-TOKEN-HINT-1)', () => {
  describe('through the real controller + guard chain', () => {
    let app: INestApplication;
    let base: string;
    const createServerForUser = jest.fn();

    beforeAll(async () => {
      const module = await Test.createTestingModule({
        imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
        controllers: [McpController],
        providers: [
          JwtStrategy,
          JwtAuthGuard,
          { provide: ConfigService, useValue: { get: () => undefined } },
          {
            provide: PatService,
            useValue: { resolvePatRecord: jest.fn(async () => null) },
          },
          {
            provide: AuthService,
            useValue: { validateJwtPayload: jest.fn() },
          },
          { provide: McpService, useValue: { createServerForUser } },
        ],
      }).compile();
      app = module.createNestApplication();
      app.setGlobalPrefix('api/v1');
      await app.init();
      await app.listen(0, '127.0.0.1');
      base = await app.getUrl();
    });

    afterAll(async () => {
      await app?.close();
    });

    beforeEach(() => {
      jest.clearAllMocks();
    });

    const call = async (authorization?: string) => {
      const res = await fetch(`${base}${MCP_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authorization ? { authorization } : {}),
        },
        body: mcpBody,
      });
      return { status: res.status, headers: res.headers, body: await res.json() };
    };

    it('missing bearer: 401, the RFC 9728 challenge, and the hint line in the body', async () => {
      const { status, headers, body } = await call();
      expect(status).toBe(401);
      expect(headers.get('www-authenticate')).toBe(
        `Bearer realm="email-ops-mcp", resource_metadata="${base}/.well-known/oauth-protected-resource${MCP_PATH}"`,
      );
      expect(body).toEqual({
        statusCode: 401,
        message: 'Unauthorized',
        token_hint: MCP_TOKEN_HINT,
      });
      expect(createServerForUser).not.toHaveBeenCalled();
    });

    it('malformed bearer: 401 invalid_token challenge and the same hint line', async () => {
      const { status, headers, body } = await call('Bearer malformed-credential');
      expect(status).toBe(401);
      expect(headers.get('www-authenticate')).toBe(
        `Bearer realm="email-ops-mcp", resource_metadata="${base}/.well-known/oauth-protected-resource${MCP_PATH}", error="invalid_token"`,
      );
      expect(body).toEqual({
        statusCode: 401,
        message: 'Unauthorized',
        token_hint: MCP_TOKEN_HINT,
      });
      expect(createServerForUser).not.toHaveBeenCalled();
    });

    it('the hint text is customer-facing (no internal engine names)', () => {
      expect(MCP_TOKEN_HINT).toBe(
        "Create a token in Email-Ops > Settings > Agent tokens, or sign in through your AI client's connector.",
      );
      for (const internalName of ['James', 'Cleaner Engine', 'Keycloak', 'Postmark', 'JMAP']) {
        expect(MCP_TOKEN_HINT).not.toContain(internalName);
      }
    });
  });

  describe('filter pass-through fidelity', () => {
    function mockRes() {
      return {
        headersSent: false,
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
        end: jest.fn(),
      };
    }
    function mockCtx(path: string, res: ReturnType<typeof mockRes>) {
      return {
        switchToHttp: () => ({
          getRequest: () => ({ path, headers: {} }) as unknown as Request,
          getResponse: () => res as unknown as Response,
        }),
      } as unknown as ExecutionContext;
    }

    it('a 403 (no workspace access) on the MCP path is written back byte-identical', () => {
      const res = mockRes();
      new McpUnauthorizedHintFilter().catch(
        new NoWorkspaceAccessException(),
        mockCtx(MCP_PATH, res),
      );
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ ...NO_WORKSPACE_ACCESS_RESPONSE });
    });

    it('another ForbiddenException keeps its own body and gets no hint', () => {
      const res = mockRes();
      new McpUnauthorizedHintFilter().catch(
        new ForbiddenException({ error: 'origin_not_allowed' }),
        mockCtx(MCP_PATH, res),
      );
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ error: 'origin_not_allowed' });
    });

    it('a 401 on a NON-MCP path is written back byte-identical (no hint)', () => {
      const res = mockRes();
      new McpUnauthorizedHintFilter().catch(
        new UnauthorizedException(),
        mockCtx('/api/v1/mail', res),
      );
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ statusCode: 401, message: 'Unauthorized' });
    });

    it('a 401 on the MCP path gets exactly one extra key: token_hint', () => {
      const res = mockRes();
      new McpUnauthorizedHintFilter().catch(new UnauthorizedException(), mockCtx(MCP_PATH, res));
      expect(res.json).toHaveBeenCalledWith({
        statusCode: 401,
        message: 'Unauthorized',
        token_hint: MCP_TOKEN_HINT,
      });
    });
  });

  describe('the controller fallback (guard passed but no user)', () => {
    it('answers 401 unauthenticated with the hint line and the challenge header', async () => {
      const controller = new McpController({ createServerForUser: jest.fn() } as McpService);
      const res: any = {
        on: jest.fn(),
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      const req = {
        path: MCP_PATH,
        headers: {},
        protocol: 'http',
        host: 'email-ops.example.test',
      } as unknown as Request;
      await controller.handle(req, res);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        error: 'unauthenticated',
        token_hint: MCP_TOKEN_HINT,
      });
      expect(res.setHeader).toHaveBeenCalledWith(
        'WWW-Authenticate',
        expect.stringContaining('realm="email-ops-mcp"'),
      );
    });
  });
});
