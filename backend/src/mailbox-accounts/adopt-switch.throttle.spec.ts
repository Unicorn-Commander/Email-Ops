import { INestApplication, Injectable, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  credentialTracker,
  ipTracker,
  ProfiledThrottlerGuard,
  throttleIpLimit,
  throttleProfile,
} from '../auth/identity-throttle';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { MailboxAccountsController } from './mailbox-accounts.controller';
import { MailboxAccountsService } from './mailbox-accounts.service';

/**
 * EO-ADOPT-ENGINE-ACCOUNT-1 (L3): with the switch OFF the adopt route answers
 * exactly what an unknown route answers, through the REAL global guard chain
 * (ProfiledThrottlerGuard as APP_GUARD, then the controller's own guards): no
 * 429 after the route's tight cap of three, as an unknown path never gets one.
 */
@Injectable()
class AllowGuard {
  canActivate() {
    return true;
  }
}

const NOT_USED = {};

@Module({
  imports: [
    ThrottlerModule.forRoot([
      {
        name: 'short',
        ttl: 60_000,
        limit: (c) => throttleProfile(c.switchToHttp().getRequest()).short,
        getTracker: credentialTracker,
      },
      {
        name: 'long',
        ttl: 3_600_000,
        limit: (c) => throttleProfile(c.switchToHttp().getRequest()).long,
        getTracker: credentialTracker,
      },
      { name: 'ip', ttl: 60_000, limit: () => throttleIpLimit(), getTracker: ipTracker },
    ]),
  ],
  controllers: [MailboxAccountsController],
  providers: [{ provide: APP_GUARD, useClass: ProfiledThrottlerGuard }],
})
class AdoptThrottleFixtureModule {}

describe('adopt route, switch off, through the real global guard chain', () => {
  const flag = process.env.ADOPT_ENGINE_ACCOUNT_ENABLED;
  let app: INestApplication;
  let origin: string;
  const adopt = '/workspaces/w1/mailboxes/adopt';
  const unknown = '/workspaces/w1/mailboxes/no-such-route';

  beforeAll(async () => {
    delete process.env.ADOPT_ENGINE_ACCOUNT_ENABLED;
    const ref = await Test.createTestingModule({ imports: [AdoptThrottleFixtureModule] })
      .useMocker(() => NOT_USED)
      .overrideProvider(MailboxAccountsService)
      .useValue(NOT_USED)
      .overrideGuard(JwtAuthGuard)
      .useClass(AllowGuard)
      .overrideGuard(WorkspaceMembershipGuard)
      .useClass(AllowGuard)
      .compile();
    app = ref.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    if (flag === undefined) delete process.env.ADOPT_ENGINE_ACCOUNT_ENABLED;
    else process.env.ADOPT_ENGINE_ACCOUNT_ENABLED = flag;
  });

  const call = async (path: string) => {
    const res = await fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email_address: 'a@example.com', credential: 'x' }),
    });
    return { status: res.status, body: await res.json() };
  };

  it('five calls: never a 429, and the body is the unknown-route 404 shape', async () => {
    const adoptOut = [];
    const unknownOut = [];
    for (let i = 0; i < 5; i++) {
      adoptOut.push(await call(adopt));
      unknownOut.push(await call(unknown));
    }
    expect(unknownOut.map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
    expect(adoptOut.map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
    expect(adoptOut[4].body).toEqual({
      message: `Cannot POST ${adopt}`,
      error: 'Not Found',
      statusCode: 404,
    });
    expect(unknownOut[4].body).toEqual({
      message: `Cannot POST ${unknown}`,
      error: 'Not Found',
      statusCode: 404,
    });
  });
});
