import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as jwt from 'jsonwebtoken';
import { provisioningEnabled } from '../common/workspace/feature-flags';

export interface ProvisioningPrincipal {
  sub?: string;
  aud?: string | string[];
  iss?: string;
  exp?: number;
  iat?: number;
  jti?: string;
  [claim: string]: unknown;
}

const SECRET_KEYS = [
  'PROVISIONING_SERVICE_JWT_SECRET',
  'OPS_CENTER_SERVICE_JWT_SECRET',
  'OPSCENTER_SERVICE_JWT_SECRET',
];
/** HS256 with a shorter key is guessable offline; treat it as not configured. */
export const MIN_SECRET_BYTES = 32;
export const DEFAULT_ISSUER = 'ops-center';
export const MAX_TOKEN_LIFETIME_SECONDS = 60;
export const MAX_IAT_SKEW_SECONDS = 5;
const MAX_JTI_LENGTH = 255;

type ConfigLike = Pick<ConfigService, 'get'>;

function firstConfigured(config: ConfigLike, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = config.get<string>(key)?.trim();
    if (value) return value;
  }
  return undefined;
}

/** The service secret, or undefined when it is absent or shorter than 32 bytes. */
export function provisioningSecret(config: ConfigLike): string | undefined {
  const secret = firstConfigured(config, SECRET_KEYS);
  if (!secret || Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) return undefined;
  return secret;
}

/**
 * Hides the whole provisioning surface until the ring is deliberately enabled
 * AND holds a usable service secret: either missing answers 404 on every route.
 */
@Injectable()
export class ProvisioningEnabledGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(): boolean {
    if (
      !provisioningEnabled((key) => this.config.get<string>(key)) ||
      !provisioningSecret(this.config)
    ) {
      throw new NotFoundException('Not found');
    }
    return true;
  }
}

/**
 * Accept-once store for service-token ids. Bounded and in memory: an entry
 * lives until its token's exp (at most 60 s), and when the store is full of
 * live entries the guard fails closed with 503 rather than forgetting one.
 * One process only; a multi-replica ring needs a shared store (see report).
 */
@Injectable()
export class ProvisioningJtiStore {
  static readonly DEFAULT_CAPACITY = 10_000;
  private readonly seen = new Map<string, number>();
  private capacity = ProvisioningJtiStore.DEFAULT_CAPACITY;

  /** A store with a different bound (tests). */
  static withCapacity(capacity: number): ProvisioningJtiStore {
    const store = new ProvisioningJtiStore();
    store.capacity = capacity;
    return store;
  }

  /** 'ok' when first seen and recorded; 'replay' when seen; 'full' when no room. */
  accept(jti: string, exp: number, nowSeconds: number): 'ok' | 'replay' | 'full' {
    const known = this.seen.get(jti);
    if (known !== undefined && known >= nowSeconds) return 'replay';
    if (known !== undefined) this.seen.delete(jti);
    if (this.seen.size >= this.capacity) this.sweep(nowSeconds);
    if (this.seen.size >= this.capacity) return 'full';
    this.seen.set(jti, exp);
    return 'ok';
  }

  get size(): number {
    return this.seen.size;
  }

  private sweep(nowSeconds: number): void {
    for (const [jti, exp] of this.seen) if (exp < nowSeconds) this.seen.delete(jti);
  }
}

/**
 * Verifies the service credential minted by Ops-Center. This is intentionally
 * separate from the user-session JwtAuthGuard: provisioning is a control-plane
 * callback and must not be reachable with a browser session or PAT.
 *
 * HS256 only; aud (default email-ops); iss must equal ops-center (a setting may
 * change the value, never switch the check off); iat present and at most 5 s in
 * the future; a live exp at most 60 s after iat; a jti accepted once.
 */
@Injectable()
export class OpsCenterServiceJwtGuard implements CanActivate {
  private readonly jtis: ProvisioningJtiStore;

  constructor(
    private readonly config: ConfigService,
    @Optional() jtis?: ProvisioningJtiStore,
  ) {
    this.jtis = jtis ?? new ProvisioningJtiStore();
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const token = this.bearer(request?.headers?.authorization);
    const secret = provisioningSecret(this.config);
    if (!secret) throw new NotFoundException('Not found');
    if (!token) {
      throw new UnauthorizedException('A valid Ops-Center service token is required.');
    }

    const audience =
      firstConfigured(this.config, [
        'PROVISIONING_SERVICE_JWT_AUDIENCE',
        'OPS_CENTER_SERVICE_JWT_AUDIENCE',
      ]) || 'email-ops';
    const issuer =
      firstConfigured(this.config, [
        'PROVISIONING_SERVICE_JWT_ISSUER',
        'OPS_CENTER_SERVICE_JWT_ISSUER',
      ]) || DEFAULT_ISSUER;

    let payload: ProvisioningPrincipal;
    try {
      const verified = jwt.verify(token, secret, { algorithms: ['HS256'], audience, issuer });
      if (typeof verified === 'string') throw new Error('unexpected string payload');
      payload = verified as ProvisioningPrincipal;
      this.assertLifetime(payload);
    } catch {
      throw new UnauthorizedException('Invalid or expired Ops-Center service token.');
    }

    const verdict = this.jtis.accept(payload.jti!, payload.exp!, Math.floor(Date.now() / 1000));
    if (verdict === 'full') {
      throw new ServiceUnavailableException('Service-token replay store is full; retry shortly.');
    }
    if (verdict === 'replay') {
      throw new UnauthorizedException('Invalid or expired Ops-Center service token.');
    }
    request.provisioningPrincipal = payload;
    return true;
  }

  private assertLifetime(payload: ProvisioningPrincipal): void {
    const now = Math.floor(Date.now() / 1000);
    const { iat, exp, jti } = payload;
    if (!this.isInt(iat) || !this.isInt(exp)) throw new Error('iat and exp are required');
    if (iat > now + MAX_IAT_SKEW_SECONDS) throw new Error('iat is in the future');
    if (exp <= now) throw new Error('expired');
    if (exp - iat > MAX_TOKEN_LIFETIME_SECONDS) throw new Error('lifetime too long');
    if (typeof jti !== 'string' || !jti || jti.length > MAX_JTI_LENGTH) {
      throw new Error('jti is required');
    }
  }

  private isInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
  }

  private bearer(header: unknown): string | null {
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
    const token = header.slice('Bearer '.length).trim();
    return token || null;
  }
}
