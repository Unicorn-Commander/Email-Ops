import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MailEngineAdminPort } from '../mail-engine-admin/mail-engine-admin.port';
import { DeviceConfigService } from './device-config.service';
import { MailAutoconfigController } from './mail-autoconfig.controller';

/**
 * EO-ERRMASK-FIX-1b: the public autoconfig endpoints answer a WebAdmin OUTAGE
 * as a retryable 503, not as 400 "Domain is not hosted here." for a domain
 * that may well be hosted. A genuine empty engine list keeps the 400 (the
 * honest "not hosted here" answer).
 */
describe('MailAutoconfigController hosted-domain honesty (EO-ERRMASK-FIX-1b)', () => {
  function harness(admin: Partial<MailEngineAdminPort>) {
    const deviceConfig = {
      buildThunderbirdAutoconfigXml: jest.fn(
        (domain: string) => `<clientConfig for="${domain}" />`,
      ),
    } as unknown as DeviceConfigService;
    const config = { get: () => '' } as unknown as ConfigService;
    const controller = new MailAutoconfigController(
      deviceConfig,
      admin as MailEngineAdminPort,
      config,
    );
    return { controller, deviceConfig };
  }

  it('an engine outage on the domain list answers 503 (retryable), not 400', async () => {
    const { controller } = harness({
      listDomains: jest.fn().mockRejectedValue(new ServiceUnavailableException('down')),
    });
    await expect(controller.thunderbirdVhost('someone@example.test')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('a genuine empty engine list stays 400 "not hosted here" (unchanged)', async () => {
    const { controller } = harness({ listDomains: jest.fn().mockResolvedValue([]) });
    await expect(controller.thunderbirdVhost('someone@example.test')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('a hosted domain still gets its config XML (unchanged happy path)', async () => {
    const { controller, deviceConfig } = harness({
      listDomains: jest.fn().mockResolvedValue([{ domain: 'example.test' }]),
    });
    await expect(controller.thunderbirdVhost('someone@example.test')).resolves.toContain(
      'clientConfig',
    );
    expect(deviceConfig.buildThunderbirdAutoconfigXml).toHaveBeenCalledWith('example.test');
  });
});
