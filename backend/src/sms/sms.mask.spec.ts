import { Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TwilioPort } from '../twilio/twilio.port';
import { maskPhoneNumber, SmsService } from './sms.service';

/**
 * EO-LOG-1: an unmatched inbound SMS must never log the full subscriber number.
 * Hermetic (no DB): the privileged resolve is stubbed to find no account, so the
 * unmatched branch runs and we assert exactly what reached the logger.
 */
describe('EO-LOG-1 masked phone in the unmatched inbound-SMS log', () => {
  it('maskPhoneNumber keeps only the last 4 digits', () => {
    expect(maskPhoneNumber('+15551234567')).toBe('****4567');
    expect(maskPhoneNumber('155-512-3456')).toBe('****3456');
    expect(maskPhoneNumber('')).toBe('(none)');
    expect(maskPhoneNumber(null)).toBe('(none)');
  });

  it('logs the masked number, never the full one, when no account matches', async () => {
    const prisma = {
      systemClient: { smsAccount: { findFirst: async () => null } },
    } as unknown as PrismaService;
    const twilio = { isConfigured: () => false } as unknown as TwilioPort;
    const service = new SmsService(prisma, twilio);
    const warn = jest.spyOn((service as unknown as { logger: Logger }).logger, 'warn');

    const res = await service.recordInboundSms({
      provider: 'twilio',
      providerMessageId: `x-${Date.now()}`,
      fromPhoneNumber: '+15550001111',
      toPhoneNumber: '+15551234567',
      body: 'who is this',
    });

    expect(res.outcome).toBe('unmatched');
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('****4567');
    expect(logged).not.toContain('15551234567');
    expect(logged).not.toContain('+15551234567');
  });
});
