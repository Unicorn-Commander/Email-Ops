/**
 * EO-CONNECT-SAYS-1 (send-back P1-1): the accounts page can come back from a
 * provider-link round-trip with `?linked=<provider>&link_error=<value>`. The
 * value is input from outside: it is NEVER rendered raw. A closed map decides
 * the words and anything unknown gets one general sentence.
 *
 * EO-CONNECT-LINK-2: the values are a closed list, each one true: `not_logged_in`
 * (our own session is missing, leg a only), `other_person` (leg a only),
 * `cancelled`, `unconfirmed` (the link may exist already), `expired`; anything
 * else, and an empty value, gets the general sentence. History: before that
 * `not_logged_in` gets WORDS ONLY. Measured on the sign-in servers (Keycloak
 * 26.8.2 dogfood, 26.6.3 production): since Keycloak 26.1 a FIRST sign-in that
 * asks for offline_access leaves no normal browser session, and the link step
 * is exactly a broker link onto that browser session
 * (`backend/src/auth/keycloak-broker.service.ts`). So a "sign in again" button
 * on this page would lead in a circle; the real repair is its own lane
 * (EO-CONNECT-LINK-2). No storage is read or written on this path.
 */

import type { ConnectedProvider } from '@/lib/api';

const CONNECT_PROVIDERS: readonly ConnectedProvider[] = ['gmail', 'microsoft'];

/** Only a provider name from the fixed list is ever trusted from the `linked`
 *  query value. */
export function providerFromFixedList(value: string | null | undefined): ConnectedProvider | null {
  return CONNECT_PROVIDERS.find((provider) => provider === value) ?? null;
}

export type LinkNotice = {
  kind: 'not_logged_in' | 'other_person' | 'cancelled' | 'unconfirmed' | 'expired' | 'other_error';
};

export type LinkReturnOutcome =
  | { kind: 'notice'; notice: LinkNotice }
  | { kind: 'success' }
  | { kind: 'none' };

const KNOWN_ERRORS = ['not_logged_in', 'other_person', 'cancelled', 'unconfirmed', 'expired'] as const;

/**
 * Decide what the accounts page does on arrival. An error is NEVER treated as
 * a success: when `link_error` is present (even empty) it wins over `linked`,
 * whatever the `linked` value says. This function reads nothing but the query
 * string.
 */
export function readLinkReturn(search: string): {
  outcome: LinkReturnOutcome;
  hadReturnParams: boolean;
} {
  const params = new URLSearchParams(search);
  if (params.has('link_error')) {
    const value = params.get('link_error');
    const known = KNOWN_ERRORS.find((kind) => kind === value);
    return {
      outcome: { kind: 'notice', notice: { kind: known ?? 'other_error' } },
      hadReturnParams: true,
    };
  }
  if (params.get('linked')) {
    return { outcome: { kind: 'success' }, hadReturnParams: true };
  }
  return { outcome: { kind: 'none' }, hadReturnParams: params.has('linked') };
}

const WORDS: Record<LinkNotice['kind'], string> = {
  not_logged_in:
    'You are not signed in here any more. Nothing was connected. Sign in, then press Connect again.',
  other_person:
    'Your browser is signed in to the sign-in service as somebody else. Nothing was connected. Sign out there or use a private window, then try again.',
  cancelled: 'You stopped before the mailbox was connected. Nothing was changed.',
  unconfirmed:
    'We could not confirm the connection. Look at the list below: if the mailbox is not shown as connected, press Connect again.',
  expired:
    'This attempt to connect is too old. Look at the list below, or press Connect again.',
  other_error: 'The mailbox could not be connected. Nothing was changed. Please try again.',
};

/** The plain words for each outcome. The raw query value never appears. */
export function linkNoticeWords(notice: LinkNotice): string {
  return WORDS[notice.kind];
}
