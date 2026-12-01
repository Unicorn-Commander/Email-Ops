import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StalwartPort } from './stalwart.port';
import { StalwartClient } from './stalwart.client';
import { JamesClient } from './james.client';

const mailEngineLogger = new Logger('MailEngine');

/**
 * Select the sovereign mail data plane without making the mailbox row carry
 * the transport implementation name. Existing rows use provider=stalwart for
 * the sovereign lane, while the current sovereign engine is James.
 *
 * EO-CONFIG-9: a MAIL_ENGINE value other than 'james'/'stalwart' used to
 * auto-select in SILENCE. The selection itself is unchanged; when it is an
 * UNKNOWN word we now log ONE warning at boot naming the setting (MAIL_ENGINE)
 * and the engine that got picked (an engine NAME, never a URL or credential).
 * Unset/empty stays quiet: that is the documented auto-select, not a typo.
 */
export function selectMailEngine(
  configured: string | undefined,
  stalwart: StalwartPort,
  james: StalwartPort,
): StalwartPort {
  const engine = configured?.trim().toLowerCase();
  if (engine === 'james') return james;
  if (engine === 'stalwart') return stalwart;
  const picked = james.isConfigured() ? james : stalwart;
  if (configured?.trim()) {
    mailEngineLogger.warn(
      `MAIL_ENGINE is set to an unknown value; auto-selecting the "${picked.name}" mail engine ` +
        `(expected 'james' or 'stalwart'; unset means auto-select).`,
    );
  }
  return picked;
}

/**
 * The mail-engine seam. Binds the StalwartPort DI token to the concrete engine
 * client selected by `MAIL_ENGINE` (federate-the-engine; Email-Ops is
 * provider-agnostic):
 *   - MAIL_ENGINE=james     → JamesClient   (Apache James, JMAP — the migration target)
 *   - MAIL_ENGINE=stalwart  → StalwartClient (explicit legacy-engine override)
 *   - unset                  → JamesClient when James is configured, otherwise StalwartClient
 *
 * Both are degrade-clean: anything that needs mailbox reads or an outbound send
 * injects `StalwartPort` and gets a client that no-ops when its engine is unset.
 * Flipping the engine at cutover is a single env change — no service-layer churn.
 * A unit test substitutes a fake StalwartPort with no live mail server.
 */
@Module({
  providers: [
    StalwartClient,
    JamesClient,
    {
      provide: StalwartPort,
      inject: [ConfigService, StalwartClient, JamesClient],
      useFactory: (config: ConfigService, stalwart: StalwartClient, james: JamesClient) => {
        return selectMailEngine(config.get<string>('MAIL_ENGINE'), stalwart, james);
      },
    },
  ],
  exports: [StalwartPort],
})
export class StalwartModule {}
