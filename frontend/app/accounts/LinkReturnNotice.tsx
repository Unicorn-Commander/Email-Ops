/**
 * EO-CONNECT-SAYS-1 (send-back P1-1): the accounts page can come back from a
 * provider-link round-trip with `?linked=<provider>&link_error=<value>`. The
 * value is input from outside: it is NEVER rendered raw. A closed map decides
 * the words and anything unknown gets one general sentence.
 *
 * `not_logged_in` gets WORDS ONLY. Measured on the sign-in servers (Keycloak
 * 26.8.2 dogfood, 26.6.3 production): since Keycloak 26.1 a FIRST sign-in that
 * asks for offline_access leaves no normal browser session, and the link step
 * is exactly a broker link onto that browser session
 * (`backend/src/auth/keycloak-broker.service.ts`). So a "sign in again" button
 * on this page would lead in a circle; the real repair is its own lane
 * (EO-CONNECT-LINK-2). No storage is read or written on this path.
 */

import { providerMeta } from '@/lib/cleaner-model';
import type { ConnectedProvider } from '@/lib/api';

const CONNECT_PROVIDERS: readonly ConnectedProvider[] = ['gmail', 'microsoft'];

/** Only a provider name from the fixed list is ever trusted from the `linked`
 *  query value. */
export function providerFromFixedList(value: string | null | undefined): ConnectedProvider | null {
  return CONNECT_PROVIDERS.find((provider) => provider === value) ?? null;
}

export type LinkNotice =
  | { kind: 'not_logged_in'; provider: ConnectedProvider | null }
  | { kind: 'other_error' };

export type LinkReturnOutcome =
  | { kind: 'notice'; notice: LinkNotice }
  | { kind: 'success' }
  | { kind: 'none' };

/**
 * Decide what the accounts page does on arrival. An error is NEVER treated as
 * a success: when `link_error` is present it wins over `linked`, whatever the
 * `linked` value says. This function reads nothing but the query string.
 */
export function readLinkReturn(search: string): {
  outcome: LinkReturnOutcome;
  hadReturnParams: boolean;
} {
  const params = new URLSearchParams(search);
  const linked = params.get('linked');
  const linkError = params.get('link_error');
  if (linkError) {
    const provider = providerFromFixedList(linked);
    return {
      outcome: {
        kind: 'notice',
        notice:
          linkError === 'not_logged_in'
            ? { kind: 'not_logged_in', provider }
            : { kind: 'other_error' },
      },
      hadReturnParams: true,
    };
  }
  if (linked) {
    return { outcome: { kind: 'success' }, hadReturnParams: true };
  }
  return { outcome: { kind: 'none' }, hadReturnParams: false };
}

/** The plain words for each outcome. The raw query value never appears. */
export function linkNoticeWords(notice: LinkNotice): string {
  if (notice.kind === 'not_logged_in') {
    const label = notice.provider ? providerMeta(notice.provider).label : 'The mailbox';
    return `${label} could not be connected, because the sign-in service did not recognise your browser. Nothing was changed. This is a fault on our side, not in your mailbox.`;
  }
  return 'The mailbox could not be connected. Nothing was changed. Please try again.';
}
