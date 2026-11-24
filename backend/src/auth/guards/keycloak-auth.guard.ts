import { BadRequestException, Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { OAUTH_STATE_FAILURE } from '../strategies/oauth-state-cookie.store';

/**
 * The browser SSO guard. Identical to AuthGuard('keycloak') except that a
 * failed `state` check (missing, mismatched, expired or replayed) answers 400
 * with a plain message instead of the generic 401.
 */
@Injectable()
export class KeycloakAuthGuard extends AuthGuard('keycloak') {
  handleRequest(err: any, user: any, info: any, context: any, status?: any) {
    if (!err && !user && info?.code === OAUTH_STATE_FAILURE) {
      throw new BadRequestException(
        'Sign-in could not be verified (missing or invalid state). Please start sign-in again.',
      );
    }
    return super.handleRequest(err, user, info, context, status);
  }
}
