import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { adoptEngineAccountEnabled } from '../common/workspace/feature-flags';

/** Marks the one adopt-an-existing-engine-login handler. */
export const ADOPT_ROUTE_KEY = 'eoAdoptEngineAccountRoute';
export const AdoptRoute = () => SetMetadata(ADOPT_ROUTE_KEY, true);

/**
 * EO-ADOPT-ENGINE-ACCOUNT-1 (L3): the switch. Listed FIRST in the controller's
 * guards, so with ADOPT_ENGINE_ACCOUNT_ENABLED off the adopt route answers
 * exactly what an unknown route answers (Nest's own 404 body), before sign-in,
 * before the workspace lookup and before any work. It is a no-op for every
 * other handler.
 */
@Injectable()
export class AdoptSwitchGuard implements CanActivate {
  constructor(private readonly reflector: Reflector = new Reflector()) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.reflector.get<boolean>(ADOPT_ROUTE_KEY, context.getHandler())) return true;
    if (adoptEngineAccountEnabled()) return true;
    const req = context
      .switchToHttp()
      .getRequest<{ method: string; originalUrl?: string; url: string }>();
    throw new NotFoundException(`Cannot ${req.method} ${req.originalUrl ?? req.url}`);
  }
}
