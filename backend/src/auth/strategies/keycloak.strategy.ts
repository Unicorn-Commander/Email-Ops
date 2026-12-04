import { Injectable, Logger } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-oauth2';
import { ConfigService } from '@nestjs/config';
import { AuthService } from '../auth.service';
import { OAuthStateCookieStore } from './oauth-state-cookie.store';

/**
 * EO-F92-13: bound the userinfo round-trip. Without a timeout a hung identity
 * provider pins the login callback open forever (same connect-timeout posture
 * as ConnectedAccountsClient.chatStream). On expiry the fetch rejects and the
 * existing catch handles it exactly like an unreachable IdP today.
 */
export const KEYCLOAK_USERINFO_TIMEOUT_MS = 10_000;

/**
 * Keycloak OIDC (Authorization Code) strategy for the browser login flow.
 * Redirects the user to the uchub realm, then on callback fetches the userinfo
 * and JIT-provisions / resolves the Email-Ops User via AuthService.
 */
@Injectable()
export class KeycloakStrategy extends PassportStrategy(Strategy, 'keycloak') {
  private readonly logger = new Logger(KeycloakStrategy.name);
  private readonly userinfoURL: string;

  constructor(
    private configService: ConfigService,
    private authService: AuthService,
  ) {
    const keycloakUrl = configService.get('KEYCLOAK_URL', 'https://auth.unicorncommander.ai');
    const realm = configService.get('KEYCLOAK_REALM', 'uchub');
    const callbackURL = configService.get(
      'KEYCLOAK_CALLBACK_URL',
      '/api/v1/auth/keycloak/callback',
    );

    super({
      authorizationURL: `${keycloakUrl}/realms/${realm}/protocol/openid-connect/auth`,
      tokenURL: `${keycloakUrl}/realms/${realm}/protocol/openid-connect/token`,
      // `|| default`, not a get() default: the self-host compose passes the
      // variable as an empty string when hosted SSO is unconfigured, and an
      // empty clientID makes passport-oauth2 throw at boot.
      clientID: configService.get<string>('KEYCLOAK_CLIENT_ID') || 'email-ops',
      clientSecret: configService.get('KEYCLOAK_CLIENT_SECRET', ''),
      callbackURL,
      // Behind Traefik, TLS terminates at the proxy and the app sees plain http.
      // `proxy: true` makes passport-oauth2 build the (relative) callbackURL from
      // X-Forwarded-Proto/Host, so the redirect_uri is https — matching the
      // value registered on the Keycloak client. (Requires `trust proxy` set.)
      proxy: true,
      scope: ['openid', 'profile', 'email', 'offline_access'],
      // Login-CSRF + code-injection defence. Without `store`/`state`,
      // passport-oauth2 uses NullStore and never checks `state`. A per-login
      // random state and a PKCE S256 verifier live in a sealed, 10 minute,
      // single-use HttpOnly cookie (see OAuthStateCookieStore). The sealing key
      // is derived from JWT_SECRET; with no secret every login fails closed.
      pkce: 'S256',
      store: new OAuthStateCookieStore({
        secret: () => configService.get<string>('JWT_SECRET') || undefined,
        secure: () => {
          const configured = configService.get<string>('AUTH_COOKIE_SECURE');
          return configured === undefined
            ? (configService.get<string>('FRONTEND_URL', '') || '').startsWith('https://')
            : configured === 'true' || configured === '1';
        },
      }),
    } as any);

    this.userinfoURL = `${keycloakUrl}/realms/${realm}/protocol/openid-connect/userinfo`;
  }

  async validate(accessToken: string, refreshToken: string, profile: any): Promise<any> {
    // passport-oauth2 does not fetch userinfo automatically, so we call the
    // Keycloak userinfo endpoint to get the full profile (sub, email, names).
    // Passport's profile contains the ID-token claims, while Keycloak's
    // userinfo response is authoritative for the current user attributes. Keep
    // both so a picture claim exposed by either source reaches the upsert.
    let userProfile = profile && typeof profile === 'object' ? { ...profile } : {};
    try {
      const response = await fetch(this.userinfoURL, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(KEYCLOAK_USERINFO_TIMEOUT_MS),
      });
      if (response.ok) {
        const userinfo = await response.json();
        if (userinfo && typeof userinfo === 'object') {
          userProfile = { ...userProfile, ...userinfo };
        }
      } else {
        this.logger.warn(
          `Failed to fetch userinfo from Keycloak: ${response.status} ${response.statusText}`,
        );
      }
    } catch (error) {
      this.logger.error('Error fetching Keycloak userinfo', error as Error);
    }

    const keycloakId = userProfile.sub || userProfile.id;
    const isHumanRealmProfile = AuthService.isHumanRealmToken(userProfile);
    const user = isHumanRealmProfile
      ? await this.authService.validateKeycloakUser(keycloakId, userProfile, accessToken)
      : await this.authService.validateKeycloakUser(keycloakId, userProfile);
    await this.authService.storeKcRefreshToken(user, refreshToken);
    return user;
  }
}
