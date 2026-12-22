import { ExecutionContext, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { THROTTLER_LIMIT, THROTTLER_TTL } from '@nestjs/throttler/dist/throttler.constants';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { HUMAN_SESSION_ONLY_KEY } from '../common/decorators/human-session-only.decorator';
import { AdoptSwitchGuard, ADOPT_ROUTE_KEY } from './adopt-switch.guard';
import { MailboxAccountsController } from './mailbox-accounts.controller';

describe('AdoptSwitchGuard (the switch is off by default)', () => {
  const flag = process.env.ADOPT_ENGINE_ACCOUNT_ENABLED;
  afterEach(() => {
    if (flag === undefined) delete process.env.ADOPT_ENGINE_ACCOUNT_ENABLED;
    else process.env.ADOPT_ENGINE_ACCOUNT_ENABLED = flag;
  });

  const ctx = (handler: unknown) =>
    ({
      getHandler: () => handler,
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'POST',
          originalUrl: '/api/v1/workspaces/w1/mailboxes/adopt',
          url: '/adopt',
        }),
      }),
    }) as unknown as ExecutionContext;

  const adoptHandler = MailboxAccountsController.prototype.adopt;
  const otherHandler = MailboxAccountsController.prototype.list;

  it('the adopt handler is the marked one and no other', () => {
    expect(Reflect.getMetadata(ADOPT_ROUTE_KEY, adoptHandler)).toBe(true);
    expect(Reflect.getMetadata(ADOPT_ROUTE_KEY, otherHandler)).toBeUndefined();
  });

  it('off (unset): answers what the router answers for an unknown route', () => {
    delete process.env.ADOPT_ENGINE_ACCOUNT_ENABLED;
    const guard = new AdoptSwitchGuard(new Reflector());
    let err: any;
    try {
      guard.canActivate(ctx(adoptHandler));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(NotFoundException);
    // Byte-for-byte what Nest's registerNotFoundHandler throws.
    expect(err.getResponse()).toEqual(
      new NotFoundException('Cannot POST /api/v1/workspaces/w1/mailboxes/adopt').getResponse(),
    );
  });

  it.each(['false', '0', '', 'no'])('off (%j) also 404s', (v) => {
    process.env.ADOPT_ENGINE_ACCOUNT_ENABLED = v;
    expect(() => new AdoptSwitchGuard(new Reflector()).canActivate(ctx(adoptHandler))).toThrow(
      NotFoundException,
    );
  });

  it('never touches any other route, on or off', () => {
    delete process.env.ADOPT_ENGINE_ACCOUNT_ENABLED;
    expect(new AdoptSwitchGuard(new Reflector()).canActivate(ctx(otherHandler))).toBe(true);
  });

  it('on: lets the adopt route through to the real guards', () => {
    process.env.ADOPT_ENGINE_ACCOUNT_ENABLED = 'true';
    expect(new AdoptSwitchGuard(new Reflector()).canActivate(ctx(adoptHandler))).toBe(true);
  });

  it('is the FIRST guard (before sign-in and the workspace lookup); human session only; tight throttle', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, MailboxAccountsController);
    expect(guards).toEqual([AdoptSwitchGuard, JwtAuthGuard, WorkspaceMembershipGuard]);
    expect(Reflect.getMetadata(HUMAN_SESSION_ONLY_KEY, adoptHandler)).toBe(true);
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}short`, adoptHandler)).toBe(3);
    expect(Reflect.getMetadata(`${THROTTLER_TTL}short`, adoptHandler)).toBe(60_000);
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}long`, adoptHandler)).toBe(10);
  });
});
