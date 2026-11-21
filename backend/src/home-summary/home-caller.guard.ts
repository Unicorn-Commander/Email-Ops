import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import * as jwt from 'jsonwebtoken';
import jwksClient, { JwksClient } from 'jwks-rsa';
import { AuthService } from '../auth/auth.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';

/** The verified ops-center-home service caller attached to the request. */
export interface HomeCaller {
  azp: string;
}

/**
 * Caller guard for GET /home-summary (HOME SUMMARY CONTRACT v1, DESKO-128 (2)).
 *
 * This is a DEDICATED guard, deliberately NOT the app's JwtAuthGuard/Passport
 * strategy. That strategy resolves (and JIT-provisions) an app User for every
 * token; the ops-center-home client_credentials token carries no user and no
 * email, so routing it through that guard would either refuse it or, worse,
 * create a user row. Here we verify the SERVICE token against the app's
 * EXISTING trust root — the Keycloak REALM issuer + its JWKS only (never a
 * Brigade/federation issuer) — and resolve NO user. The person is resolved
 * later, from the `email` query param, by the service.
 *
 * Order is load-bearing:
 *   1. Feature flag HOME_SUMMARY_ENABLED off  -> 404 (route "does not exist"),
 *      checked BEFORE any auth so a disabled deploy leaks nothing.
 *   2. Token must verify (realm RS256 via JWKS, not expired) AND be a
 *      client_credentials service-account token whose azp == HOME_CALLER_CLIENT_ID.
 *      Anything else -> 401 { error: 'caller_not_allowed' }.
 */
@Injectable()
export class HomeCallerGuard implements CanActivate {
  private readonly jwks: JwksClient | null;
  private readonly realmIssuer: string | null;

  constructor(private readonly config: ConfigService) {
    const base = (this.config.get<string>('KEYCLOAK_URL') || '').replace(/\/+$/, '');
    const realm = this.config.get<string>('KEYCLOAK_REALM');
    if (base && realm) {
      const realmPath = `/realms/${encodeURIComponent(realm)}`;
      this.realmIssuer = AuthService.normalizeIssuer(`${base}${realmPath}`);
      this.jwks = jwksClient({
        jwksUri: `${base}${realmPath}/protocol/openid-connect/certs`,
        cache: true,
        cacheMaxAge: 10 * 60 * 1000,
        rateLimit: true,
        jwksRequestsPerMinute: 12,
      });
    } else {
      this.realmIssuer = null;
      this.jwks = null;
    }
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // 1. Feature flag OFF -> 404 before auth (read per-request so an operator
    //    can flip it without a redeploy).
    if (!this.enabled()) {
      throw new NotFoundException();
    }

    const request = context.switchToHttp().getRequest<Request & { homeCaller?: HomeCaller }>();
    const bearer = HomeCallerGuard.extractBearer(request);
    const caller = await this.verify(bearer);
    request.homeCaller = caller;
    return true;
  }

  private enabled(): boolean {
    const raw = (this.config.get<string>('HOME_SUMMARY_ENABLED') ?? '').trim().toLowerCase();
    return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on';
  }

  /** Verify the bearer is a valid ops-center-home client_credentials token. */
  private async verify(token: string | undefined): Promise<HomeCaller> {
    const denied = () => new UnauthorizedException({ error: 'caller_not_allowed' });

    // Fail CLOSED with no trust root configured (no new trust root is invented).
    if (!token || !this.jwks || !this.realmIssuer) throw denied();

    const decoded = jwt.decode(token, { complete: true });
    if (!decoded) throw denied();
    const alg = decoded.header.alg;
    const kid = decoded.header.kid;
    if (alg !== 'RS256' || !kid) throw denied();

    // Realm issuer ONLY — a Brigade/federation issuer is never accepted here.
    const iss = AuthService.normalizeIssuer((decoded.payload as jwt.JwtPayload)?.iss);
    if (!iss || iss !== this.realmIssuer) throw denied();

    let publicKey: string;
    try {
      publicKey = await this.getSigningKey(kid);
    } catch {
      throw denied();
    }

    let verified: string | jwt.JwtPayload;
    try {
      verified = jwt.verify(token, publicKey, { algorithms: ['RS256'], ignoreExpiration: false });
    } catch {
      throw denied();
    }
    if (typeof verified === 'string') throw denied();
    const payload = verified;

    const expectedClient = this.config.get<string>('HOME_CALLER_CLIENT_ID') || 'ops-center-home';
    // A token carrying an actor claim (`act.client_id` / `act.sub`) is a
    // delegated/on-behalf-of token, never the plain client_credentials service
    // token this route accepts. Reject it up front (FINISHER-78 review): the
    // checks below must NOT rely on readClientId's actor branch, and a person
    // token that smuggles an `act` (which also clears isHumanRealmToken) is
    // refused here. Fail CLOSED on any `act`.
    if ((payload as { act?: unknown }).act) throw denied();
    // azp must be the home caller client.
    if (payload.azp !== expectedClient) throw denied();
    // A person's realm token (verified email, no client marker) is never a caller,
    // even if it carries the home client's azp.
    if (AuthService.isHumanRealmToken(payload)) throw denied();
    // And it must read as a service-account credential for that exact client
    // (client_id, or azp only for a service-account-* principal; no `act`
    // reaches here).
    if (JwtStrategy.readClientId(payload) !== expectedClient) throw denied();

    return { azp: expectedClient };
  }

  private getSigningKey(kid: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.jwks!.getSigningKey(kid, (err, key) => {
        if (err || !key) {
          reject(err ?? new Error('signing key not found'));
          return;
        }
        resolve(key.getPublicKey());
      });
    });
  }

  private static extractBearer(request: Request): string | undefined {
    const header = request.headers?.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
    const value = header.slice('Bearer '.length).trim();
    return value || undefined;
  }
}
