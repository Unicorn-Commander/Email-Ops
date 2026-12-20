/**
 * Fixed failure categories for transport-level errors.
 *
 * A transport error message (a fetch/IMAP/SMTP exception) may carry internal
 * topology that must never reach a client: the engine host name (a DNS failure
 * text names the unresolvable host), an internal IP:port (a connection-refused
 * text names the private target), or driver text. `categorizeTransportError`
 * collapses any such error to one of the fixed categories below; the FULL text
 * belongs in the server log only (the clients already log at the site).
 */
export type TransportErrorCategory = 'dns' | 'refused' | 'tls' | 'timeout' | 'network';

const DNS_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_FAIL',
  'EAI_NONAME',
  'ENODATA',
  'ENOTIMP',
]);

const REFUSED_CODES = new Set(['ECONNREFUSED', 'ECONNRESET']);

const TLS_CODES = new Set([
  'EPROTO',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_SSL_SSLV3_ALERT_BAD_RECORD_MAC',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'CERT_REJECTED',
  'ERR_OSSL_EVP_FAILED',
]);

const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * The fixed, client-safe category for a transport error, or null when the error
 * is not a transport failure the categories describe (an HTTP-status refusal, a
 * domain-level rejection, or already-fixed text stays as is).
 */
export function categorizeTransportError(err: unknown): TransportErrorCategory | null {
  // undici's fetch throws `TypeError: fetch failed` with the socket error in
  // `cause` (EO167-F-17): walk a short cause chain, codes first.
  const chain: Array<{ code?: unknown; message?: unknown; name?: unknown }> = [];
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur && typeof cur === 'object'; i += 1) {
    chain.push(cur as { code?: unknown; message?: unknown; name?: unknown });
    cur = (cur as { cause?: unknown }).cause;
  }
  if (chain.length === 0) return null;
  for (const e of chain) {
    const byCode = categoryOfCode(typeof e.code === 'string' ? e.code : null);
    if (byCode) return byCode;
  }
  for (const e of chain) {
    const byText = categoryOfText(typeof e.message === 'string' ? e.message : '');
    if (byText) return byText;
  }
  return null;
}

function categoryOfCode(code: string | null): TransportErrorCategory | null {
  if (!code) return null;
  if (DNS_CODES.has(code)) return 'dns';
  if (REFUSED_CODES.has(code)) return 'refused';
  if (TLS_CODES.has(code)) return 'tls';
  if (TIMEOUT_CODES.has(code)) return 'timeout';
  if (
    code === 'ENETUNREACH' ||
    code === 'ENETDOWN' ||
    code === 'EHOSTUNREACH' ||
    code === 'EHOSTDOWN'
  )
    return 'network';
  return null;
}

/**
 * Text fallback, anchored on whole words / the socket-error shapes Node prints,
 * so an unrelated message that merely contains "tls" or "timeout" inside another
 * word (or a provider's own HTTP-level text) is not reclassified.
 */
const DNS_TEXT =
  /\b(?:getaddrinfo|ENOTFOUND|EAI_AGAIN)\b|temporary failure in name resolution|name or service not known|no address associated with hostname/i;
const REFUSED_TEXT = /\b(?:ECONNREFUSED|ECONNRESET)\b|\bconnection refused\b|\bsocket hang up\b/i;
const TLS_TEXT =
  /\b(?:self[- ]signed certificate|certificate has expired|unable to verify the first certificate|wrong version number|(?:tls|ssl) handshake|ERR_TLS_\w+|ERR_SSL_\w+)\b/i;
const TIMEOUT_TEXT = /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_\w*TIMEOUT|timed out)\b/i;

function categoryOfText(text: string): TransportErrorCategory | null {
  if (!text) return null;
  if (DNS_TEXT.test(text)) return 'dns';
  if (REFUSED_TEXT.test(text)) return 'refused';
  if (TLS_TEXT.test(text)) return 'tls';
  if (TIMEOUT_TEXT.test(text)) return 'timeout';
  return null;
}

/** The client-safe fixed text for a transport error, or the original when none. */
export function fixedTransportErrorText(err: unknown, fallback: string): string {
  const category = categorizeTransportError(err);
  if (category === 'dns') return 'the mail engine could not be reached (name lookup failed)';
  if (category === 'refused') return 'the mail engine connection was refused';
  if (category === 'tls') return 'the secure connection to the mail engine failed';
  if (category === 'timeout') return 'the mail engine request timed out';
  if (category === 'network') return 'the mail engine network is unreachable';
  return fallback;
}
