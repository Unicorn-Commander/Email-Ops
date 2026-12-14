import { Prisma } from '@prisma/client';

/**
 * EO-ERRMASK-FIX-1: is this error a DATABASE/UPSTREAM-STORAGE failure?
 *
 * An error is not "none found" and not "invalid". Callers that currently
 * collapse every thrown error into a negative answer (401 "Invalid token",
 * null "no session", false "not allowed") use this to keep the fail-CLOSED
 * outcome (never answer allowed/linked/entitled on an error) while relabeling
 * the failure as a retryable 503 (ServiceUnavailableException), so clients
 * retry instead of re-signing-in and monitoring sees 5xx.
 *
 * True for: Prisma client initialization errors (the client cannot even
 * connect), unknown request errors, engine rust panics, known request errors
 * carrying an engine connection/timeout code (P1001 can't reach the server,
 * P1002/P1008 timeouts, P1003 unknown database, P1011 TLS, P1017 server
 * closed the connection, P2024 pool timeout — the whole P10xx engine class),
 * and pg/node driver connection failures (SQLSTATE class 08 + admin
 * shutdown 57P0x, plus the socket/undici codes) walked through a short
 * `cause` chain. A PrismaClientValidationError (a code bug) is NOT covered.
 */
const PRISMA_ENGINE_UNAVAILABLE_CODES = new Set([
  'P1001',
  'P1002',
  'P1003',
  'P1008',
  'P1011',
  'P2024',
]);

/** pg SQLSTATE class 08 (connection exception) + admin shutdown, and the
 * node net / undici codes a lost database connection surfaces as. */
const DRIVER_UNAVAILABLE_CODES = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '08P01',
  '57P01',
  '57P02',
  '57P03',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ENETDOWN',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

export function isDatabaseUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (
    err instanceof Prisma.PrismaClientInitializationError ||
    err instanceof Prisma.PrismaClientUnknownRequestError ||
    err instanceof Prisma.PrismaClientRustPanicError
  ) {
    return true;
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    return PRISMA_ENGINE_UNAVAILABLE_CODES.has(err.code) || /^P10\d\d$/.test(err.code);
  }
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur && typeof cur === 'object'; i += 1) {
    const code = (cur as { code?: unknown }).code;
    if (
      typeof code === 'string' &&
      (DRIVER_UNAVAILABLE_CODES.has(code) || /^P10\d\d$/.test(code))
    ) {
      return true;
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}
