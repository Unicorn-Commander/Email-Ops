import { categorizeTransportError, fixedTransportErrorText } from './error-category';

describe('categorizeTransportError', () => {
  it('classifies a DNS failure by code', () => {
    expect(categorizeTransportError({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND mail.internal.example' })).toBe('dns');
    expect(categorizeTransportError({ code: 'EAI_AGAIN', message: 'getaddrinfo EAI_AGAIN engine.internal' })).toBe('dns');
  });

  it('classifies a DNS failure from the message text', () => {
    expect(categorizeTransportError(new Error('getaddrinfo ENOTFOUND mail.internal.example'))).toBe('dns');
    expect(
      categorizeTransportError(new Error('getaddrinfo EAI_AGAIN engine.internal.example 10.0.0.9:5432')),
    ).toBe('dns');
  });

  it('classifies connection refusal by code and by text', () => {
    expect(categorizeTransportError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 10.4.0.11:443' })).toBe('refused');
    expect(categorizeTransportError(new Error('connect ECONNREFUSED 192.168.7.4:587'))).toBe('refused');
  });

  it('classifies TLS failures', () => {
    expect(categorizeTransportError({ code: 'EPROTO', message: 'wrong version number' })).toBe('tls');
    expect(categorizeTransportError(new Error('self signed certificate'))).toBe('tls');
  });

  it('classifies timeouts', () => {
    expect(categorizeTransportError({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT 10.9.9.9:587' })).toBe('timeout');
    expect(categorizeTransportError(new Error('operation timed out'))).toBe('timeout');
  });

  it('classifies network-level failures', () => {
    expect(categorizeTransportError({ code: 'EHOSTUNREACH', message: 'connect EHOSTUNREACH 10.1.1.1:25' })).toBe('network');
  });

  it('EO167-F-17: reads the socket error from an undici fetch cause chain', () => {
    const err = new TypeError('fetch failed');
    (err as any).cause = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 10.4.0.11:443' };
    expect(categorizeTransportError(err)).toBe('refused');
    const tls = new TypeError('fetch failed');
    (tls as any).cause = new Error('self-signed certificate in certificate chain');
    expect(categorizeTransportError(tls)).toBe('tls');
  });

  it('EO167-F-17: does not reclassify text that merely contains tls/ssl/timeout', () => {
    expect(categorizeTransportError(new Error('Postmark 422: settlsmentId is invalid'))).toBeNull();
    expect(categorizeTransportError(new Error('HTTP 400: timeoutSeconds must be positive'))).toBeNull();
    expect(categorizeTransportError(new Error('sslMode=require is not supported'))).toBeNull();
    expect(categorizeTransportError({ code: 'ENETRESETX', message: 'x' })).toBeNull();
  });

  it('returns null for errors outside the transport categories', () => {
    expect(categorizeTransportError({ code: 'P2002', message: 'Unique constraint failed' })).toBeNull();
    expect(categorizeTransportError(new Error('HTTP 502'))).toBeNull();
    expect(categorizeTransportError(null)).toBeNull();
    expect(categorizeTransportError('a string error')).toBeNull();
  });
});

describe('fixedTransportErrorText', () => {
  it('never leaks the host name from a DNS failure', () => {
    const err = new Error('getaddrinfo ENOTFOUND mail.internal.example');
    const text = fixedTransportErrorText(err, 'mail engine not configured');
    expect(text).not.toContain('mail.internal.example');
    expect(text).toMatch(/name lookup failed/i);
  });

  it('never leaks the internal IP:port from a refused connection', () => {
    const err = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 10.4.0.11:443' };
    const text = fixedTransportErrorText(err, 'mail engine not configured');
    expect(text).not.toContain('10.4.0.11');
    expect(text).toMatch(/refused/i);
  });

  it('keeps the fallback for non-transport errors', () => {
    const text = fixedTransportErrorText(new Error('HTTP 502'), 'mail engine not configured (STALWART_* unset)');
    expect(text).toBe('mail engine not configured (STALWART_* unset)');
  });
});
