import { BadRequestException } from '@nestjs/common';

/**
 * `eventAt`: when the control plane decided a membership change (the suite
 * contract name, camelCase). Strict ISO 8601 date-time WITH a zone: `Z` or a
 * numeric offset. A date alone, a time without a zone (which would be read in
 * this server's local zone), a number or a loose date string is a 400.
 */
const EVENT_AT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/** A decision may be stamped at most this far ahead of this node's clock. */
export const EVENT_AT_MAX_AHEAD_MS = 5 * 60_000;

/** Parse a REQUIRED `eventAt`. Throws 400 when missing, malformed or too far ahead. */
export function parseEventAt(raw: unknown, now: number = Date.now()): Date {
  const invalid = () =>
    new BadRequestException(
      'eventAt must be an ISO 8601 date-time with a zone, for example 2026-11-28T15:04:05.000Z.',
    );
  if (typeof raw !== 'string') throw invalid();
  const match = EVENT_AT_PATTERN.exec(raw);
  if (!match) throw invalid();
  const [, year, month, day, hour, minute, second, fraction, sign, offsetHours, offsetMinutes] =
    match;
  const [y, mo, d, h, mi, s] = [year, month, day, hour, minute, second].map(Number);
  const ms = Number((fraction ?? '').padEnd(3, '0').slice(0, 3));
  const offset = sign
    ? (sign === '-' ? -1 : 1) * (Number(offsetHours) * 60 + Number(offsetMinutes))
    : 0;
  if (
    h > 23 ||
    mi > 59 ||
    s > 59 ||
    Number(offsetHours ?? 0) > 14 ||
    Number(offsetMinutes ?? 0) > 59
  ) {
    throw invalid();
  }
  const wall = new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms));
  // Date.UTC rolls an impossible date over (February 31 becomes March 3) and
  // maps years 0 to 99 into the 1900s: both must come back unchanged, or 400.
  if (wall.getUTCFullYear() !== y || wall.getUTCMonth() !== mo - 1 || wall.getUTCDate() !== d) {
    throw invalid();
  }
  const at = new Date(wall.getTime() - offset * 60_000);
  if (at.getTime() > now + EVENT_AT_MAX_AHEAD_MS) {
    throw new BadRequestException('eventAt is more than 5 minutes in the future.');
  }
  return at;
}

/**
 * The body of the member DELETE: optional altogether, and `eventAt` optional
 * in it (missing or null means "now"). Like the workspace POST, fields this
 * app does not know are dropped, not refused: a field the control plane adds
 * later must never turn a REMOVAL into a 400 and leave the person in.
 */
export function parseOptionalEventAt(body: unknown, now: number = Date.now()): Date | null {
  if (body === undefined || body === null) return null;
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('The request body must be a JSON object.');
  }
  const raw = (body as Record<string, unknown>).eventAt;
  return raw === undefined || raw === null ? null : parseEventAt(raw, now);
}
