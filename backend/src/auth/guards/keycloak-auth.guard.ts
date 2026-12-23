import { BadRequestException, ExecutionContext, Injectable, Optional } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { AccountLinkService } from '../account-link.service';
import { hasLinkStatePrefix } from '../account-link.state';
import { OAUTH_STATE_FAILURE } from '../strategies/oauth-state-cookie.store';

/**
 * The browser SSO guard. Identical to AuthGuard('keycloak') except that a
 * failed `state` check (missing, mismatched, expired or replayed) answers 400
 * with a plain message instead of the generic 401.
 */
@Injectable()
export class KeycloakAuthGuard extends AuthGuard('keycloak') {
  constructor(@Optional() private readonly accountLink?: AccountLinkService) {
    super();
  }

  /**
   * EO-CONNECT-LINK-2: the account-link round trip comes back to this same
   * callback. A request whose `state` is the live handle in this browser's
   * sealed link cookie is a LINK answer: passport (the sign-in) is skipped and
   * the controller finishes the leg. Anything else, including a sign-in answer
   * with a stale link cookie lying around, goes to passport exactly as before.
   */
  canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest();
    const claim = this.accountLink?.claims(req) ?? null;
    if (claim) {
      req.accountLinkClaim = claim;
      return true;
    }
    // EO-CONNECT-LINK-2 (F2): a state with the link prefix that no live cookie
    // claims is a late answer, an older tab or a forgery. It may only lead to
    // the "expired" redirect: no exchange, no link, no sign-in, and no cookie
    // is touched (a sign-in running beside it keeps its own).
    if (this.accountLink && hasLinkStatePrefix(req?.query?.state)) {
      req.accountLinkExpired = true;
      return true;
    }
    return super.canActivate(context);
  }

  handleRequest(err: any, user: any, info: any, context: any, status?: any) {
    if (!err && !user && info?.code === OAUTH_STATE_FAILURE) {
      throw new BadRequestException(
        'Sign-in could not be verified (missing or invalid state). Please start sign-in again.',
      );
    }
    return super.handleRequest(err, user, info, context, status);
  }
}
