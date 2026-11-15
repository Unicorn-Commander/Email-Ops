import { HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { User } from '@prisma/client';
import { createHash } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import jwksClient, { JwksClient } from 'jwks-rsa';
import { AuthService } from '../auth/auth.service';
import { CalendarIdentityError, KeycloakBrokerService } from '../auth/keycloak-broker.service';
import { MembershipService } from '../common/workspace/membership.service';

export type CalendarScope = 'calendar:read' | 'calendar:write' | 'calendar:devices';
export type CoreRequest = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  workspaceId: string;
  scope: CalendarScope;
  operationKey?: string;
  headers?: Record<string, string>;
  body?: unknown;
};

export type CalendarCoreIncomingRequest = {
  headers?: { cookie?: string };
  res?: {
    once?: (event: string, handler: () => void) => void;
    setHeader?: (name: string, value: string) => void;
  };
};

export class CalendarCoreUpstreamError extends HttpException {
  constructor(
    public readonly code: 'maintenance' | 'request_in_progress' | 'feed_busy',
    public readonly retryAfter?: string,
  ) {
    super({ message: code, error: code }, code === 'request_in_progress' ? 409 : 503);
  }
}

/** Bearers are held only on the incoming request and discarded with it. */
@Injectable()
export class CalendarCoreClient {
  private readonly cache = new WeakMap<object, Map<string, Promise<string>>>();
  private readonly jwksByIssuer = new Map<string, JwksClient>();

  constructor(
    private readonly config: ConfigService,
    private readonly auth: AuthService,
    private readonly broker: KeycloakBrokerService,
    private readonly membership: MembershipService,
  ) {}

  async request<T>(incoming: CalendarCoreIncomingRequest, operation: CoreRequest): Promise<T> {
    const issuer = this.broker.calendarConfiguration()?.issuer;
    const base = this.config.get<string>('CALENDAR_CORE_URL');
    if (
      !issuer ||
      !base ||
      !/^https:\/\//.test(base) ||
      !operation.path.startsWith('/') ||
      operation.path.startsWith('//') ||
      operation.path.includes('\\') ||
      !operation.workspaceId ||
      !['calendar:read', 'calendar:write', 'calendar:devices'].includes(operation.scope)
    ) {
      throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
    }
    const token = this.cookieToken(incoming);
    if (!token) throw new CalendarIdentityError(401, 'calendar_reauthentication_required');
    const eligible = async (): Promise<User | null> => {
      const user = await this.auth.calendarSessionUser(token, issuer);
      if (!user?.keycloakId) return null;
      return (await this.membership.isActiveMember(user, operation.workspaceId)) ? user : null;
    };
    const user = await eligible();
    if (!user) throw new CalendarIdentityError(401, 'calendar_reauthentication_required');
    const key = `${user.id}\0${operation.workspaceId}\0${operation.scope}`;
    let byScope = this.cache.get(incoming);
    if (!byScope) {
      byScope = new Map();
      this.cache.set(incoming, byScope);
      incoming.res?.once?.('finish', () => this.cache.delete(incoming));
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      let bearerPromise = byScope.get(key);
      if (!bearerPromise) {
        bearerPromise = (async () => {
          const source = await this.broker.refreshCalendarPerson(user.id, eligible);
          const now = Math.floor(Date.now() / 1000);
          await this.verifyPerson(source, {
            issuer,
            subject: user.keycloakId!,
            clientId: this.broker.calendarConfiguration()!.clientId,
            now,
          });
          const exchanged = await this.broker.exchangeCalendarPerson(source, operation.scope);
          await this.verifyPerson(exchanged.accessToken, {
            issuer,
            subject: user.keycloakId!,
            audience: 'calendar-ops',
            clientId: this.broker.calendarConfiguration()!.clientId,
            scope: operation.scope,
            workspaceId: operation.workspaceId,
            expiresIn: exchanged.expiresIn,
            now,
          });
          const after = await eligible();
          if (!after?.kcRefreshTokenEnc)
            throw new CalendarIdentityError(401, 'calendar_reauthentication_required');
          return exchanged.accessToken;
        })();
        byScope.set(key, bearerPromise);
      }
      let bearer: string;
      try {
        bearer = await bearerPromise;
      } catch (error) {
        if (byScope.get(key) === bearerPromise) byScope.delete(key);
        throw error;
      }
      const latest = await eligible();
      if (!latest?.kcRefreshTokenEnc)
        throw new CalendarIdentityError(401, 'calendar_reauthentication_required');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const target = new URL(operation.path, base);
        if (target.origin !== new URL(base).origin)
          throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
        const response = await fetch(target.toString(), {
          method: operation.method,
          redirect: 'error',
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${bearer}`,
            'X-Workspace-Id': operation.workspaceId,
            Accept: 'application/json',
            ...(operation.body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...(operation.operationKey ? { 'Idempotency-Key': operation.operationKey } : {}),
            ...operation.headers,
          },
          body: operation.body === undefined ? undefined : JSON.stringify(operation.body),
        });
        if (response.status === 401 && attempt === 0) {
          if (byScope.get(key) === bearerPromise) byScope.delete(key);
          continue;
        }
        if (!response.ok) {
          // Only an allowlisted code and a validated retry interval may cross
          // this boundary. The upstream body is never included in an error.
          const rawError = await response.text();
          const code = rawError.length <= 4096 ? upstreamCode(rawError) : null;
          if (
            (response.status === 503 && (code === 'maintenance' || code === 'feed_busy')) ||
            (response.status === 409 && code === 'request_in_progress')
          ) {
            const retryAfter =
              code === 'maintenance'
                ? safeRetryAfter(response.headers.get('retry-after'))
                : undefined;
            if (retryAfter) incoming.res?.setHeader?.('Retry-After', retryAfter);
            throw new CalendarCoreUpstreamError(code, retryAfter);
          }
          throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
        }
        const raw = await response.text();
        if (Buffer.byteLength(raw) > 65536 || raw.includes(bearer))
          throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
        if (!raw.trim()) return undefined as T;
        return JSON.parse(raw) as T;
      } catch (error) {
        if (error instanceof CalendarCoreUpstreamError) throw error;
        throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
      } finally {
        clearTimeout(timer);
      }
    }
    throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
  }

  async listCalendars<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    accountId?: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'GET',
      path: withQuery('/v1/calendars', { account_id: accountId }),
      workspaceId,
      scope: 'calendar:read',
    });
  }

  async listEvents<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    input: { calendarId: string; start: string; end: string },
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'GET',
      path: withQuery('/v1/events', {
        calendar_id: input.calendarId,
        start: input.start,
        end: input.end,
      }),
      workspaceId,
      scope: 'calendar:read',
    });
  }

  async findFreeTime<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    input: Record<string, string | number | undefined>,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'GET',
      path: withQuery('/v1/free-time', input),
      workspaceId,
      scope: 'calendar:read',
    });
  }

  async createEvent<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    input: {
      accountId: string;
      calendarId: string;
      event: Record<string, unknown>;
      requestId?: string;
    },
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'POST',
      path: '/v1/events',
      workspaceId,
      scope: 'calendar:write',
      operationKey: idempotencyKey('create', workspaceId, input.requestId, undefined, input.event),
      body: { account_id: input.accountId, calendar_id: input.calendarId, ...input.event },
    });
  }

  async updateEvent<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    input: {
      accountId: string;
      calendarId: string;
      eventId: string;
      event: Record<string, unknown>;
      etag?: string | null;
      requestId?: string;
    },
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'PATCH',
      path: `/v1/events/${encodeURIComponent(input.eventId)}`,
      workspaceId,
      scope: 'calendar:write',
      operationKey: idempotencyKey('update', workspaceId, input.requestId, input.eventId, {
        event: input.event,
        etag: input.etag ?? null,
      }),
      headers: input.etag ? { 'If-Match': input.etag } : undefined,
      body: { account_id: input.accountId, calendar_id: input.calendarId, ...input.event },
    });
  }

  async cancelEvent<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    input: {
      accountId: string;
      calendarId: string;
      eventId: string;
      etag?: string | null;
      requestId?: string;
    },
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'DELETE',
      path: `/v1/events/${encodeURIComponent(input.eventId)}`,
      workspaceId,
      scope: 'calendar:write',
      operationKey: idempotencyKey('cancel', workspaceId, input.requestId, input.eventId, {
        accountId: input.accountId,
        calendarId: input.calendarId,
        etag: input.etag ?? null,
      }),
      headers: input.etag ? { 'If-Match': input.etag } : undefined,
      body: { account_id: input.accountId, calendar_id: input.calendarId },
    });
  }

  /** Human-session-only web-view surfaces. Responses are returned to the
   * caller and are never cached or persisted by this client. */
  async deviceStatus<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'GET',
      path: '/v1/devices',
      workspaceId,
      scope: 'calendar:devices',
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  async enrollDevice<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    body: Record<string, unknown>,
    requestId?: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'POST',
      path: '/v1/devices',
      workspaceId,
      scope: 'calendar:devices',
      operationKey: idempotencyKey('device', workspaceId, requestId, undefined, body),
      headers: { 'Cache-Control': 'no-store' },
      body,
    });
  }

  async calendarFeed<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'GET',
      path: '/v1/feed',
      workspaceId,
      scope: 'calendar:read',
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  async setDefaultCalendar<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    calendarId: string,
    requestId?: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'POST',
      path: '/v1/default-calendar',
      workspaceId,
      scope: 'calendar:write',
      operationKey: idempotencyKey('default', workspaceId, requestId, calendarId, { calendarId }),
      headers: { 'Cache-Control': 'no-store' },
      body: { calendar_id: calendarId },
    });
  }

  private cookieToken(incoming: { headers?: { cookie?: string } }): string | null {
    const raw = incoming.headers?.cookie;
    if (typeof raw !== 'string') return null;
    const part = raw
      .split(';')
      .map((p) => p.trim())
      .find((p) => p.startsWith('access_token='));
    if (!part) return null;
    try {
      return decodeURIComponent(part.slice('access_token='.length));
    } catch {
      return null;
    }
  }

  private async verifyPerson(
    token: string,
    expected: {
      issuer: string;
      subject: string;
      audience?: string;
      clientId: string;
      now: number;
      scope?: CalendarScope;
      workspaceId?: string;
      expiresIn?: number;
    },
  ): Promise<void> {
    try {
      if (token.length === 0 || token.length > 16384) throw new Error();
      const decoded = jwt.decode(token, { complete: true });
      if (
        !decoded ||
        typeof decoded.payload !== 'object' ||
        decoded.header.alg !== 'RS256' ||
        decoded.header.typ !== 'JWT' ||
        typeof decoded.header.kid !== 'string' ||
        !decoded.header.kid
      )
        throw new Error();
      const claims = decoded.payload as jwt.JwtPayload & Record<string, unknown>;
      if (
        claims.iss !== expected.issuer ||
        (expected.audience !== undefined && claims.aud !== expected.audience) ||
        claims.sub !== expected.subject ||
        claims.azp !== expected.clientId ||
        claims.typ !== 'Bearer' ||
        'act' in claims ||
        !Number.isInteger(claims.iat) ||
        !Number.isInteger(claims.exp) ||
        !claims.iat ||
        !claims.exp ||
        claims.exp <= claims.iat ||
        (expected.scope !== undefined && claims.exp - claims.iat > 300) ||
        claims.exp <= expected.now ||
        claims.iat > expected.now + 5 ||
        (claims.nbf !== undefined &&
          (!Number.isInteger(claims.nbf) || claims.nbf > expected.now + 5)) ||
        expected.subject.length < 1 ||
        expected.subject.length > 256 ||
        /^(oidc:|agent:)/.test(expected.subject) ||
        (expected.expiresIn !== undefined && expected.expiresIn > claims.exp - claims.iat)
      )
        throw new Error();
      if (expected.scope) {
        if (
          !Array.isArray(claims.scopes) ||
          !claims.scopes.every((s) => typeof s === 'string' && s.length > 0 && s.length <= 128) ||
          !claims.scopes.includes(expected.scope) ||
          (claims.workspace_id !== undefined && claims.workspace_id !== expected.workspaceId)
        )
          throw new Error();
      }
      let jwks = this.jwksByIssuer.get(expected.issuer);
      if (!jwks) {
        jwks = jwksClient({
          jwksUri: `${expected.issuer}/protocol/openid-connect/certs`,
          cache: true,
          rateLimit: true,
        });
        this.jwksByIssuer.set(expected.issuer, jwks);
      }
      const key = await jwks.getSigningKey(decoded.header.kid);
      jwt.verify(token, key.getPublicKey(), {
        algorithms: ['RS256'],
        issuer: expected.issuer,
        clockTimestamp: expected.now,
        clockTolerance: 0,
        ignoreNotBefore: true,
      });
    } catch {
      throw expected.scope
        ? new CalendarIdentityError(503, 'calendar_identity_unavailable')
        : new CalendarIdentityError(401, 'calendar_reauthentication_required');
    }
  }
}

function upstreamCode(raw: string): string | null {
  try {
    const body: unknown = JSON.parse(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const row = body as Record<string, unknown>;
    const error = row.error;
    const code =
      row.code ??
      (typeof error === 'object' && error !== null
        ? (error as Record<string, unknown>).code
        : error);
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

function safeRetryAfter(value: string | null): string | undefined {
  if (!value) return undefined;
  if (/^\d{1,8}$/.test(value)) return value;
  if (
    /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
      value,
    ) &&
    Number.isFinite(Date.parse(value))
  )
    return value;
  return undefined;
}

function withQuery(path: string, values: Record<string, string | number | undefined>): string {
  const query = Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&');
  return query ? `${path}?${query}` : path;
}

function idempotencyKey(
  operation: string,
  workspaceId: string,
  requestId: string | undefined,
  eventId: string | undefined,
  value: unknown,
): string {
  const normalizedRequestId = requestId?.trim();
  const stable = normalizedRequestId
    ? [operation, workspaceId, normalizedRequestId]
    : [operation, workspaceId, eventId ?? null, value];
  return `calendar-${operation}-${createHash('sha256').update(JSON.stringify(stable)).digest('hex')}`;
}
