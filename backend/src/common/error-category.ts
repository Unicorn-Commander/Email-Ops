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
  const error = err as { code?: unknown; message?: unknown; name?: unknown } | null;
  if (!error || typeof error !== 'object') return null;
  const code = typeof error.code === 'string' ? error.code : null;
  if (code) {
    if (DNS_CODES.has(code)) return 'dns';
    if (REFUSED_CODES.has(code)) return 'refused';
    if (TLS_CODES.has(code)) return 'tls';
    if (TIMEOUT_CODES.has(code)) return 'timeout';
    if (code.startsWith('ENET') || code === 'EHOSTUNREACH' || code === 'EHOSTDOWN') return 'network';
  }
  const text =
    (typeof error.message === 'string' ? error.message : '') +
    (typeof error.name === 'string' ? ` ${error.name}` : '');
  const lower = text.toLowerCase();
  if (
    lower.includes('enotfound') ||
    lower.includes('getaddrinfo') ||
    lower.includes('temporary failure in name resolution') ||
    lower.includes('name or service not known') ||
    lower.includes('no address associated with hostname')
  )
    return 'dns';
  if (
    lower.includes('econnrefused') ||
    lower.includes('connection refused') ||
    lower.includes('econnreset') ||
    lower.includes('socket hang up')
  )
    return 'refused';
  if (
    lower.includes('certificate') ||
    lower.includes('tls') ||
    lower.includes('ssl') ||
    lower.includes('handshake')
  )
    return 'tls';
  if (lower.includes('timed out') || lower.includes('timeout')) return 'timeout';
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
