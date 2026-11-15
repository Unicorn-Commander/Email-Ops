import { BadRequestException, HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { User } from '@prisma/client';
import { createHash } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import jwksClient, { JwksClient } from 'jwks-rsa';
import { AuthService } from '../auth/auth.service';
import { CalendarIdentityError, KeycloakBrokerService } from '../auth/keycloak-broker.service';
import { MembershipService } from '../common/workspace/membership.service';
import { CalendarEventInput, DEFAULT_CALENDAR_TIMEZONE } from './calendar.types';

export type CalendarScope =
  | 'calendar:read'
  | 'calendar:write'
  | 'calendar:devices'
  | 'calendar:manage'
  | 'calendar:busy';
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

export class CalendarCoreHttpError extends HttpException {
  constructor(
    public readonly code: string,
    status: number,
    public readonly retryable = false,
  ) {
    super({ code, message: code, retryable }, status);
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
      ![
        'calendar:read',
        'calendar:write',
        'calendar:devices',
        'calendar:manage',
        'calendar:busy',
      ].includes(operation.scope)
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
        if (response.status === 401)
          throw new CalendarIdentityError(401, 'calendar_reauthentication_required');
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
          if ([400, 404, 409, 410, 412, 413, 422, 428, 429].includes(response.status))
            throw new CalendarCoreHttpError(
              code && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : 'calendar_core_error',
              response.status,
              rawError.length <= 4096 && upstreamRetryable(rawError),
            );
          throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
        }
        const raw = await response.text();
        if (Buffer.byteLength(raw) > 65536 || raw.includes(bearer))
          throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
        if (response.status === 204) return undefined as T;
        if (!raw.trim()) throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
        const envelope: unknown = JSON.parse(raw);
        if (!envelope || typeof envelope !== 'object' || !('data' in envelope))
          throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
        const page = envelope as { data: unknown; next_cursor?: unknown };
        if (page.next_cursor !== undefined) {
          if (
            !Array.isArray(page.data) ||
            (page.next_cursor !== null && typeof page.next_cursor !== 'string')
          )
            throw new CalendarIdentityError(503, 'calendar_identity_unavailable');
          return { data: page.data, next_cursor: page.next_cursor } as T;
        }
        const data = page.data;
        const etag = response.headers.get('etag');
        if (etag && data && typeof data === 'object' && !Array.isArray(data))
          return { ...(data as Record<string, unknown>), etag } as T;
        return data as T;
      } catch (error) {
        if (
          error instanceof CalendarCoreUpstreamError ||
          error instanceof CalendarCoreHttpError ||
          error instanceof CalendarIdentityError
        )
          throw error;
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
      path: withQuery('/v1/calendars', { owner_account_id: accountId }),
      workspaceId,
      scope: 'calendar:busy',
    });
  }

  async listEvents<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    input: {
      calendarId: string;
      start: string;
      end: string;
      timeZone?: string;
      occurrences?: boolean;
    },
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'GET',
      path: withQuery(
        `/v1/calendars/${encodeURIComponent(input.calendarId)}/${input.occurrences ? 'occurrences' : 'events'}`,
        coreRange(input.start, input.end, input.timeZone ?? DEFAULT_CALENDAR_TIMEZONE),
      ),
      workspaceId,
      scope: 'calendar:read',
    });
  }

  async findFreeTime<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    input: {
      calendar_id?: string;
      calendar_ids?: string[];
      start: string;
      end: string;
      timezone?: string;
      duration_minutes: number;
      limit?: number;
    },
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'POST',
      path: '/v1/free-slots',
      workspaceId,
      scope: 'calendar:busy',
      operationKey: idempotencyKey('slots', workspaceId, undefined, undefined, input),
      body: {
        calendar_ids: input.calendar_ids ?? [input.calendar_id],
        ...coreRange(input.start, input.end, input.timezone ?? DEFAULT_CALENDAR_TIMEZONE),
        duration_minutes: input.duration_minutes,
        limit: input.limit ?? 10,
      },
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
      path: `/v1/calendars/${encodeURIComponent(input.calendarId)}/events`,
      workspaceId,
      scope: 'calendar:write',
      operationKey: idempotencyKey('create', workspaceId, input.requestId, undefined, input.event),
      body: coreCreateBody(input.event as unknown as CalendarEventInput),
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
      path: coreEventPath(input.calendarId, input.eventId),
      workspaceId,
      scope: 'calendar:write',
      operationKey: idempotencyKey('update', workspaceId, input.requestId, input.eventId, {
        event: input.event,
        etag: input.etag ?? null,
      }),
      headers: input.etag ? { 'If-Match': input.etag } : undefined,
      body: corePatchBody(input.event as unknown as CalendarEventInput),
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
      path: coreEventPath(input.calendarId, input.eventId),
      workspaceId,
      scope: 'calendar:write',
      operationKey: idempotencyKey('cancel', workspaceId, input.requestId, input.eventId, {
        accountId: input.accountId,
        calendarId: input.calendarId,
        etag: input.etag ?? null,
      }),
      headers: input.etag ? { 'If-Match': input.etag } : undefined,
    });
  }

  /** Human-session-only web-view surfaces. Responses are returned to the
   * caller and are never cached or persisted by this client. */
  async deviceStatus<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    page?: { limit?: number; cursor?: string },
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'GET',
      path: withQuery('/v1/device-passwords', { limit: page?.limit, cursor: page?.cursor }),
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
      path: '/v1/device-passwords',
      workspaceId,
      scope: 'calendar:devices',
      operationKey: idempotencyKey('device', workspaceId, requestId, undefined, body),
      headers: { 'Cache-Control': 'no-store' },
      body: {
        label: body.label,
        ...(body.expires_at === undefined ? {} : { expires_at: body.expires_at }),
      },
    });
  }

  async calendarFeed<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    page?: { limit?: number; cursor?: string },
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'GET',
      path: withQuery('/v1/feed-links', { limit: page?.limit, cursor: page?.cursor }),
      workspaceId,
      scope: 'calendar:devices',
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  async listEnrollmentSessions<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    page?: { limit?: number; cursor?: string },
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'GET',
      path: withQuery('/v1/enrollment-sessions', { limit: page?.limit, cursor: page?.cursor }),
      workspaceId,
      scope: 'calendar:devices',
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  async createEnrollmentSession<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    body: { label: string; platform: 'apple' | 'android' | 'other' },
    requestId?: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'POST',
      path: '/v1/enrollment-sessions',
      workspaceId,
      scope: 'calendar:devices',
      operationKey: idempotencyKey('enrollment-create', workspaceId, requestId, undefined, body),
      headers: { 'Cache-Control': 'no-store' },
      body: { label: body.label, platform: body.platform },
    });
  }

  async approveEnrollmentSession<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    sessionId: string,
    etag: string,
    requestId?: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'POST',
      path: `/v1/enrollment-sessions/${encodeURIComponent(sessionId)}/approve`,
      workspaceId,
      scope: 'calendar:devices',
      operationKey: idempotencyKey('enrollment-approve', workspaceId, requestId, sessionId, etag),
      headers: { 'If-Match': requiredEtag(etag), 'Cache-Control': 'no-store' },
    });
  }

  async revokeEnrollmentSession<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    sessionId: string,
    etag: string,
    requestId?: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'DELETE',
      path: `/v1/enrollment-sessions/${encodeURIComponent(sessionId)}`,
      workspaceId,
      scope: 'calendar:devices',
      operationKey: idempotencyKey('enrollment-revoke', workspaceId, requestId, sessionId, etag),
      headers: { 'If-Match': requiredEtag(etag), 'Cache-Control': 'no-store' },
    });
  }

  async issueFeedLink<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    body: { label: string; calendar_ids: string[]; mode: 'full' | 'busy'; expires_at?: string },
    requestId?: string,
  ): Promise<T> {
    const payload = {
      label: body.label,
      calendar_ids: body.calendar_ids,
      mode: body.mode,
      ...(body.expires_at === undefined ? {} : { expires_at: body.expires_at }),
    };
    return this.request<T>(incoming, {
      method: 'POST',
      path: '/v1/feed-links',
      workspaceId,
      scope: 'calendar:devices',
      operationKey: idempotencyKey('feed-issue', workspaceId, requestId, undefined, payload),
      headers: { 'Cache-Control': 'no-store' },
      body: payload,
    });
  }

  async rotateFeedLink<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    feedId: string,
    etag: string,
    requestId?: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'POST',
      path: `/v1/feed-links/${encodeURIComponent(feedId)}/rotate`,
      workspaceId,
      scope: 'calendar:devices',
      operationKey: idempotencyKey('feed-rotate', workspaceId, requestId, feedId, etag),
      headers: { 'If-Match': requiredEtag(etag), 'Cache-Control': 'no-store' },
    });
  }

  async revokeFeedLink<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    feedId: string,
    etag: string,
    requestId?: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'DELETE',
      path: `/v1/feed-links/${encodeURIComponent(feedId)}`,
      workspaceId,
      scope: 'calendar:devices',
      operationKey: idempotencyKey('feed-revoke', workspaceId, requestId, feedId, etag),
      headers: { 'If-Match': requiredEtag(etag), 'Cache-Control': 'no-store' },
    });
  }

  async createCalendar<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    body: {
      display_name: string;
      timezone: string;
      description?: string;
      color?: string | null;
      owner_account_id?: string;
    },
    requestId?: string,
  ): Promise<T> {
    const payload = {
      display_name: body.display_name,
      timezone: body.timezone,
      ...(body.description === undefined ? {} : { description: body.description }),
      ...(body.color === undefined ? {} : { color: body.color }),
      ...(body.owner_account_id === undefined ? {} : { owner_account_id: body.owner_account_id }),
    };
    return this.request<T>(incoming, {
      method: 'POST',
      path: '/v1/calendars',
      workspaceId,
      scope: 'calendar:manage',
      operationKey: idempotencyKey('calendar-create', workspaceId, requestId, undefined, payload),
      body: payload,
    });
  }

  async getCalendar<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    calendarId: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'GET',
      path: `/v1/calendars/${encodeURIComponent(calendarId)}`,
      workspaceId,
      scope: 'calendar:busy',
    });
  }

  async updateCalendar<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    calendarId: string,
    body: { display_name?: string; timezone?: string; description?: string; color?: string | null },
    etag: string,
    requestId?: string,
  ): Promise<T> {
    const payload = Object.fromEntries(
      Object.entries(body).filter(
        ([key, value]) =>
          ['display_name', 'timezone', 'description', 'color'].includes(key) && value !== undefined,
      ),
    );
    if (!Object.keys(payload).length)
      throw new BadRequestException('Calendar update requires metadata.');
    return this.request<T>(incoming, {
      method: 'PATCH',
      path: `/v1/calendars/${encodeURIComponent(calendarId)}`,
      workspaceId,
      scope: 'calendar:manage',
      operationKey: idempotencyKey('calendar-update', workspaceId, requestId, calendarId, {
        payload,
        etag,
      }),
      headers: { 'If-Match': requiredEtag(etag) },
      body: payload,
    });
  }

  async deleteCalendar<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    calendarId: string,
    etag: string,
    requestId?: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'DELETE',
      path: `/v1/calendars/${encodeURIComponent(calendarId)}`,
      workspaceId,
      scope: 'calendar:manage',
      operationKey: idempotencyKey('calendar-delete', workspaceId, requestId, calendarId, etag),
      headers: { 'If-Match': requiredEtag(etag) },
    });
  }

  async getAccount<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
  ): Promise<T> {
    return this.request<T>(incoming, {
      method: 'GET',
      path: '/v1/me',
      workspaceId,
      scope: 'calendar:read',
    });
  }

  async setDefaultCalendar<T = unknown>(
    incoming: CalendarCoreIncomingRequest,
    workspaceId: string,
    calendarId: string,
    requestId?: string,
  ): Promise<T> {
    const account = await this.getAccount<{ etag?: string }>(incoming, workspaceId);
    if (!account?.etag) throw new CalendarCoreHttpError('missing_account_etag', 428);
    return this.request<T>(incoming, {
      method: 'PUT',
      path: '/v1/me/default-calendar',
      workspaceId,
      scope: 'calendar:manage',
      operationKey: idempotencyKey('default', workspaceId, requestId, calendarId, { calendarId }),
      headers: { 'Cache-Control': 'no-store', 'If-Match': account.etag },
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

function upstreamRetryable(raw: string): boolean {
  try {
    const body: unknown = JSON.parse(raw);
    if (!body || typeof body !== 'object' || !('error' in body)) return false;
    const error = (body as { error: unknown }).error;
    return (
      !!error &&
      typeof error === 'object' &&
      'retryable' in error &&
      (error as { retryable: unknown }).retryable === true
    );
  } catch {
    return false;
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

export function coreEventPath(calendarId: string, eventId: string): string {
  const split = eventId.indexOf('#');
  const id = split < 0 ? eventId : eventId.slice(0, split);
  const recurrence = split < 0 ? null : eventId.slice(split + 1);
  if (!id || (split >= 0 && !recurrence)) throw new BadRequestException('Invalid event id.');
  const path = `/v1/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(id)}`;
  return recurrence ? withQuery(path, { recurrence_key: recurrence }) : path;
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

function requiredEtag(etag: string): string {
  if (typeof etag !== 'string' || !etag.trim())
    throw new CalendarCoreHttpError('missing_etag', 428);
  return etag;
}

function localParts(instant: string, timeZone: string): { date: string; time: string } {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) throw new BadRequestException('Invalid calendar range.');
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
  } catch {
    throw new BadRequestException('Invalid calendar time zone.');
  }
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return {
    date: `${value('year')}-${value('month')}-${value('day')}`,
    time: `${value('hour')}:${value('minute')}:${value('second')}`,
  };
}

export function coreRange(
  start: string,
  end: string,
  timeZone: string,
): {
  from_date: string;
  until_date: string;
  time_zone: string;
} {
  const first = new Date(start);
  const last = new Date(end);
  if (Number.isNaN(first.getTime()) || Number.isNaN(last.getTime()) || first >= last)
    throw new BadRequestException('Invalid calendar range.');
  const from = localParts(start, timeZone);
  const until = localParts(end, timeZone);
  const untilDate =
    until.time === '00:00:00'
      ? until.date
      : new Date(Date.parse(`${until.date}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  if (
    from.date >= untilDate ||
    (Date.parse(`${untilDate}T00:00:00Z`) - Date.parse(`${from.date}T00:00:00Z`)) / 86400000 > 366
  )
    throw new BadRequestException('Calendar range must span 1 to 366 local dates.');
  return { from_date: from.date, until_date: untilDate, time_zone: timeZone };
}

function duration(start: string, end: string): string {
  const seconds = (Date.parse(end) - Date.parse(start)) / 1000;
  if (!Number.isInteger(seconds) || seconds <= 0)
    throw new BadRequestException('Invalid event duration.');
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return `PT${hours ? `${hours}H` : ''}${minutes ? `${minutes}M` : ''}${rest ? `${rest}S` : ''}`;
}

export function coreCreateBody(input: CalendarEventInput): Record<string, unknown> {
  if (
    input.recurrence_rule ||
    input.attendees?.length ||
    input.organizer ||
    input.status ||
    input.url
  )
    throw new BadRequestException('Unsupported calendar event fields for core.');
  const uid = input.uid;
  if (!uid || !input.summary) throw new BadRequestException('Event UID and title are required.');
  const common: Record<string, unknown> = { '@type': 'Event', uid, title: input.summary };
  if (input.description) common.description = input.description;
  if (input.location)
    common.locations = { location1: { '@type': 'Location', name: input.location } };
  if (input.all_day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.start) || !/^\d{4}-\d{2}-\d{2}$/.test(input.end))
      throw new BadRequestException('All-day events require local dates.');
    const days =
      (Date.parse(`${input.end}T00:00:00Z`) - Date.parse(`${input.start}T00:00:00Z`)) / 86400000;
    if (!Number.isInteger(days) || days <= 0)
      throw new BadRequestException('Invalid all-day dates.');
    return {
      uid,
      dates: { start: input.start, end_exclusive: input.end },
      jscalendar: {
        ...common,
        start: `${input.start}T00:00:00`,
        timeZone: null,
        showWithoutTime: true,
        duration: `P${days}D`,
      },
    };
  }
  if (!input.timezone) throw new BadRequestException('Timed events require an IANA time zone.');
  const local = localParts(input.start, input.timezone);
  const startLocal = `${local.date}T${local.time}`;
  const length = duration(input.start, input.end);
  return {
    uid,
    timing: { start_local: startLocal, time_zone: input.timezone, duration: length },
    jscalendar: { ...common, start: startLocal, timeZone: input.timezone, duration: length },
  };
}

export function corePatchBody(input: CalendarEventInput): Record<string, unknown> {
  const body = coreCreateBody(input);
  const js = body.jscalendar as Record<string, unknown>;
  const patch: Record<string, unknown> = {
    title: js.title,
    start: js.start,
    timeZone: js.timeZone,
    duration: js.duration,
  };
  if (js.description !== undefined) patch.description = js.description;
  if (js.locations !== undefined) patch.locations = js.locations;
  if (js.showWithoutTime !== undefined) patch.showWithoutTime = js.showWithoutTime;
  return { patch, ...(body.dates ? { dates: body.dates } : { timing: body.timing }) };
}
