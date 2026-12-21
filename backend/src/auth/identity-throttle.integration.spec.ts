import { All, Controller, Get, Module, Post, Res } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { INestApplication } from '@nestjs/common';
import { Response } from 'express';
import {
  credentialTracker,
  ipTracker,
  ProfiledThrottlerGuard,
  throttleIpLimit,
  throttleProfile,
} from './identity-throttle';

@Controller('auth')
class FixtureAuthController {
  @Post('local/login')
  login(@Res() response: Response) {
    response.setHeader('Set-Cookie', 'access_token=fixture.header.payload; Path=/; HttpOnly');
    return response.status(200).json({ user: { id: 'fixture-session-user' } });
  }
}

@Controller('lists')
class FixtureListController {
  @Get()
  list() {
    return { items: [] };
  }
}

// EO-MCP-RATE-1: fixture standing in for McpController. The real path must be
// /api/v1/mcp so isMcpRequest matches; the real controller's @Throttle(120/3000)
// equals the MCP profile, so the module-level limit functions suffice here.
@Controller('api/v1/mcp')
class FixtureMcpController {
  @All()
  handle(@Res() response: Response) {
    return response.status(200).json({ ok: true });
  }
}

@Module({
  imports: [
    ThrottlerModule.forRoot([
      {
        name: 'short',
        ttl: 60_000,
        limit: (context) => throttleProfile(context.switchToHttp().getRequest()).short,
        getTracker: credentialTracker,
      },
      {
        name: 'long',
        ttl: 3_600_000,
        limit: (context) => throttleProfile(context.switchToHttp().getRequest()).long,
        getTracker: credentialTracker,
      },
      { name: 'ip', ttl: 60_000, limit: () => throttleIpLimit(), getTracker: ipTracker },
    ]),
  ],
  controllers: [FixtureAuthController, FixtureListController, FixtureMcpController],
  providers: [{ provide: APP_GUARD, useClass: ProfiledThrottlerGuard }],
})
class ThrottleFixtureModule {}

describe('principal-specific throttling (HTTP integration)', () => {
  let app: INestApplication;
  let origin: string;
  const envNames = [
    'THROTTLE_SESSION_SHORT',
    'THROTTLE_SESSION_LONG',
    'THROTTLE_CREDENTIAL_SHORT',
    'THROTTLE_CREDENTIAL_LONG',
    'THROTTLE_IP_PER_MIN',
    'THROTTLE_MCP_SHORT',
    'THROTTLE_MCP_LONG',
  ] as const;
  const saved = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));

  beforeAll(async () => {
    for (const name of envNames) delete process.env[name];
    // This file sends well over 200 requests from one loopback IP (the MCP
    // 121-request test alone); keep the per-IP ceiling out of the assertions.
    process.env.THROTTLE_IP_PER_MIN = '10000';
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottleFixtureModule],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    for (const name of envNames) {
      const value = saved[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('signs in a session user and permits 40 list requests without a 429', async () => {
    const login = await fetch(`${origin}/auth/local/login`, { method: 'POST' });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get('set-cookie');
    expect(setCookie).toContain('access_token=fixture.header.payload');
    const cookie = setCookie!.split(';', 1)[0];

    const responses = await Promise.all(
      Array.from({ length: 40 }, () => fetch(`${origin}/lists`, { headers: { cookie } })),
    );

    expect(responses.map((response) => response.status).filter((status) => status === 429)).toEqual(
      [],
    );
    expect(responses.every((response) => response.status === 200)).toBe(true);
  });

  it('keeps a PAT at 20 requests per minute and rejects its 21st request', async () => {
    const statuses: number[] = [];
    for (let index = 0; index < 21; index += 1) {
      const response = await fetch(`${origin}/lists`, {
        headers: { authorization: 'Bearer eo_pat_fixture_token_12345' },
      });
      statuses.push(response.status);
    }

    expect(statuses.slice(0, 20).every((status) => status === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it('EO-MCP-RATE-1: an MCP request with an eo_pat_ bearer gets a 120/min short limit', async () => {
    const response = await fetch(`${origin}/api/v1/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer eo_pat_mcp_limit_probe_1' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-ratelimit-limit-short')).toBe('120');
  });

  it('EO-MCP-RATE-1: the 121st MCP request in a minute gets 429 with Retry-After >= 1', async () => {
    const headers = { authorization: 'Bearer eo_pat_mcp_bucket_probe_2' };
    let lastStatus = 0;
    let lastHeaders: Headers | null = null;
    for (let index = 0; index < 121; index += 1) {
      const response = await fetch(`${origin}/api/v1/mcp`, { method: 'POST', headers });
      lastStatus = response.status;
      lastHeaders = response.headers;
    }

    expect(lastStatus).toBe(429);
    const retryAfter = Number(lastHeaders!.get('retry-after'));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
  });

  it('EO-MCP-RATE-1: two MCP tokens of one user get different buckets', async () => {
    // Token A is already blocked short (121 hits in the previous test would
    // take a minute); instead burn a small budget via a lowered env limit.
    process.env.THROTTLE_MCP_SHORT = '3';
    try {
      const tokenA = { authorization: 'Bearer eo_pat_mcp_shared_user_A' };
      const tokenB = { authorization: 'Bearer eo_pat_mcp_shared_user_B' };
      for (let index = 0; index < 3; index += 1) {
        expect(
          (await fetch(`${origin}/api/v1/mcp`, { method: 'POST', headers: tokenA })).status,
        ).toBe(200);
      }
      const blocked = await fetch(`${origin}/api/v1/mcp`, { method: 'POST', headers: tokenA });
      expect(blocked.status).toBe(429);
      const other = await fetch(`${origin}/api/v1/mcp`, { method: 'POST', headers: tokenB });
      expect(other.status).toBe(200);
    } finally {
      delete process.env.THROTTLE_MCP_SHORT;
    }
  });
});
