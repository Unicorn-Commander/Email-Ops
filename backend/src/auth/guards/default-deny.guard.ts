import { CanActivate, ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { JwtAuthGuard } from './jwt-auth.guard';
import { KeycloakAuthGuard } from './keycloak-auth.guard';
import { ExplicitCredentialGuard } from './explicit-credential.guard';
import { WorkspaceMembershipGuard } from '../../common/workspace/workspace-membership.guard';
import { ApprovalSessionGuard } from '../../approvals/approval-session.guard';
import { HomeCallerGuard } from '../../home-summary/home-caller.guard';
import { PostmarkWebhookGuard } from '../../webhooks/postmark-webhook.guard';
import { TwilioWebhookGuard } from '../../sms/twilio-webhook.guard';
import { OpsCenterServiceJwtGuard } from '../../provisioning/workspace-provisioning.auth';

/**
 * Guards that refuse a caller who presents no valid credential. A route is
 * "guarded" only when one of THESE is on the handler or its controller; a
 * feature-flag, throttle or policy guard alone does not count.
 * (WorkspaceMembershipGuard refuses any request without an authenticated
 * req.user, so it cannot admit an anonymous caller either.)
 */
export const AUTHENTICATING_GUARDS: ReadonlyArray<unknown> = [
  JwtAuthGuard,
  KeycloakAuthGuard,
  ExplicitCredentialGuard,
  WorkspaceMembershipGuard,
  ApprovalSessionGuard,
  HomeCallerGuard,
  PostmarkWebhookGuard,
  TwilioWebhookGuard,
  OpsCenterServiceJwtGuard,
];

export type RouteAccess = 'public' | 'guarded' | 'unprotected';

/** Classify one route from its decorators alone (no request needed). */
export function classifyRouteAccess(handler: unknown, controller: unknown): RouteAccess {
  const targets = [handler, controller].filter(
    (target): target is object => typeof target === 'function',
  );
  if (targets.some((target) => Reflect.getMetadata(IS_PUBLIC_KEY, target) === true)) {
    return 'public';
  }
  const guards = targets.flatMap(
    (target) => (Reflect.getMetadata(GUARDS_METADATA, target) as unknown[] | undefined) ?? [],
  );
  return guards.some((guard) => AUTHENTICATING_GUARDS.includes(guard)) ? 'guarded' : 'unprotected';
}

/**
 * Default-deny APP_GUARD. The auth gate used to be opt-in: a new controller
 * that forgot @UseGuards(JwtAuthGuard) was anonymous. Now every HTTP route
 * must either carry an authenticating guard or say @Public(); anything else is
 * refused with 401 before its handler runs. This guard never authenticates by
 * itself, so it changes nothing for a correctly declared route.
 */
@Injectable()
export class DefaultDenyGuard implements CanActivate {
  private readonly logger = new Logger(DefaultDenyGuard.name);

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const access = classifyRouteAccess(context.getHandler(), context.getClass());
    if (access !== 'unprotected') return true;
    this.logger.error(
      `Refused ${context.getClass()?.name}.${context.getHandler()?.name}: the route has no ` +
        'authenticating guard and is not marked @Public().',
    );
    throw new UnauthorizedException();
  }
}
