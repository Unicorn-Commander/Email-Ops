import { Logger } from '@nestjs/common';
import { selectMailEngine } from './stalwart.module';
import { StalwartPort } from './stalwart.port';

describe('selectMailEngine', () => {
  const stalwart = { name: 'stalwart', isConfigured: () => false } as unknown as StalwartPort;
  const james = { name: 'james', isConfigured: () => true } as unknown as StalwartPort;

  it('routes the sovereign default to the configured James client', () => {
    expect(selectMailEngine(undefined, stalwart, james)).toBe(james);
    expect(selectMailEngine('', stalwart, james)).toBe(james);
  });

  it('honors an explicit engine override', () => {
    expect(selectMailEngine('james', stalwart, james)).toBe(james);
    expect(selectMailEngine('stalwart', stalwart, james)).toBe(stalwart);
  });

  it('falls back to dormant Stalwart when James is not configured', () => {
    const dormantJames = { name: 'james', isConfigured: () => false } as unknown as StalwartPort;
    expect(selectMailEngine(undefined, stalwart, dormantJames)).toBe(stalwart);
  });

  it('EO-CONFIG-9: an UNKNOWN MAIL_ENGINE logs ONE warning naming MAIL_ENGINE + the picked engine, and returns the same engine as before', () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      expect(selectMailEngine('dovecot', stalwart, james)).toBe(james);
      const mailEngineWarnings = warnSpy.mock.calls.filter(
        (call) => typeof call[0] === 'string' && call[0].includes('MAIL_ENGINE is set to an unknown value'),
      );
      expect(mailEngineWarnings).toHaveLength(1);
      expect(mailEngineWarnings[0][0]).toContain('MAIL_ENGINE');
      expect(mailEngineWarnings[0][0]).toContain('"james"');
      // The engine NAME only: never a URL or credential.
      expect(mailEngineWarnings[0][0]).not.toContain('http');
      // The same unknown value with James dormant picks Stalwart (selection unchanged).
      const dormantJames = { name: 'james', isConfigured: () => false } as unknown as StalwartPort;
      expect(selectMailEngine('dovecot', stalwart, dormantJames)).toBe(stalwart);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('EO-CONFIG-9: an unset or blank MAIL_ENGINE stays quiet (the documented auto-select)', () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      expect(selectMailEngine(undefined, stalwart, james)).toBe(james);
      expect(selectMailEngine('   ', stalwart, james)).toBe(james);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});
