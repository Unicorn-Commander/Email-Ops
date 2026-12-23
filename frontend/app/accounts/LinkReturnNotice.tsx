'use client';

import { Button } from '@/components/ui';
import { providerMeta } from '@/lib/cleaner-model';
import type { ConnectedProvider } from '@/lib/api';

/**
 * EO-CONNECT-SAYS-1: the accounts page can come back from a provider-link
 * round-trip with `?linked=<provider>&link_error=<value>`. The value is input
 * from outside: it is NEVER rendered raw. A closed map decides the words and
 * anything unknown gets one general sentence.
 */

const CONNECT_PROVIDERS: readonly ConnectedProvider[] = ['gmail', 'microsoft'];

/** Only a provider name from the fixed list is ever trusted from storage or
 *  from the `linked` query value. */
export function providerFromFixedList(value: string | null | undefined): ConnectedProvider | null {
  return CONNECT_PROVIDERS.find((provider) => provider === value) ?? null;
}

// ---- connect intent (sessionStorage, short life, used once) ----------------

export const CONNECT_INTENT_KEY = 'email-ops:connect-intent';
export const CONNECT_ATTEMPT_KEY = 'email-ops:connect-intent-attempt';
export const CONNECT_INTENT_TTL_MS = 10 * 60 * 1000;

type IntentStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

interface IntentRecord {
  provider: ConnectedProvider;
  exp: number;
}

function parseIntentRecord(raw: string | null): IntentRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<IntentRecord>;
    const provider = providerFromFixedList(parsed.provider ?? null);
    if (!provider || typeof parsed.exp !== 'number') return null;
    return { provider, exp: parsed.exp };
  } catch {
    return null;
  }
}

/** Remember that this person wants to connect `provider` after the normal
 *  sign-in. Only a fixed-list provider name is stored, never a URL. A previous
 *  in-flight attempt marker is dropped: this click starts a fresh round. */
export function saveConnectIntent(
  provider: ConnectedProvider,
  storage: IntentStorage,
  now: number = Date.now(),
): void {
  storage.removeItem(CONNECT_ATTEMPT_KEY);
  storage.setItem(CONNECT_INTENT_KEY, JSON.stringify({ provider, exp: now + CONNECT_INTENT_TTL_MS }));
}

/** Used ONCE and removed before use, so a second round cannot re-enter the
 *  link automatically. When it hands the provider back it leaves a short-lived
 *  attempt marker so the next `not_logged_in` return is recognised as the
 *  second round and stops with words instead of looping. */
export function consumeConnectIntent(
  storage: IntentStorage,
  now: number = Date.now(),
): ConnectedProvider | null {
  const record = parseIntentRecord(storage.getItem(CONNECT_INTENT_KEY));
  storage.removeItem(CONNECT_INTENT_KEY);
  if (!record || record.exp <= now) return null;
  storage.setItem(CONNECT_ATTEMPT_KEY, JSON.stringify(record));
  return record.provider;
}

/** Take the in-flight attempt marker (removed on read, expiry honoured). */
export function takeConnectAttempt(
  storage: IntentStorage,
  now: number = Date.now(),
): ConnectedProvider | null {
  const record = parseIntentRecord(storage.getItem(CONNECT_ATTEMPT_KEY));
  storage.removeItem(CONNECT_ATTEMPT_KEY);
  if (!record || record.exp <= now) return null;
  return record.provider;
}

/** The person acted (a manual Connect click) or the link succeeded: no intent,
 *  no attempt marker. */
export function clearConnectIntentKeys(storage: IntentStorage): void {
  storage.removeItem(CONNECT_INTENT_KEY);
  storage.removeItem(CONNECT_ATTEMPT_KEY);
}

// ---- reading the return ------------------------------------------------------

export type LinkNotice =
  | { kind: 'not_logged_in'; provider: ConnectedProvider | null }
  | { kind: 'not_logged_in_again'; provider: ConnectedProvider | null }
  // EO-CONNECT-LINK-2: the browser is signed in at the sign-in service as
  // somebody else; the person stopped at the provider's consent step.
  | { kind: 'other_person' }
  | { kind: 'cancelled' }
  | { kind: 'other_error' };

export type LinkReturnOutcome =
  | { kind: 'notice'; notice: LinkNotice }
  | { kind: 'success' }
  | { kind: 'resume'; provider: ConnectedProvider }
  | { kind: 'none' };

/** The closed list: a link_error value is matched here and never rendered. */
function noticeOfLinkError(
  linkError: string,
  attempt: ConnectedProvider | null,
  provider: ConnectedProvider | null,
): LinkNotice {
  switch (linkError) {
    case 'not_logged_in':
      return { kind: attempt ? 'not_logged_in_again' : 'not_logged_in', provider };
    case 'other_person':
      return { kind: 'other_person' };
    case 'cancelled':
      return { kind: 'cancelled' };
    default:
      return { kind: 'other_error' };
  }
}

/**
 * Decide what the accounts page does on arrival. An error is NEVER treated as
 * a success: when `link_error` is present it wins over `linked`, whatever the
 * `linked` value says. Side effects are limited to the intent markers.
 */
export function readLinkReturn(
  search: string,
  storage: IntentStorage,
  now: number = Date.now(),
): { outcome: LinkReturnOutcome; hadReturnParams: boolean } {
  const params = new URLSearchParams(search);
  const linked = params.get('linked');
  const linkError = params.get('link_error');
  if (linkError) {
    const attempt = takeConnectAttempt(storage);
    storage.removeItem(CONNECT_INTENT_KEY);
    const provider = attempt ?? providerFromFixedList(linked);
    return {
      outcome: {
        kind: 'notice',
        notice: noticeOfLinkError(linkError, attempt, provider),
      },
      hadReturnParams: true,
    };
  }
  if (linked) {
    clearConnectIntentKeys(storage);
    return { outcome: { kind: 'success' }, hadReturnParams: true };
  }
  const resume = consumeConnectIntent(storage);
  if (resume) return { outcome: { kind: 'resume', provider: resume }, hadReturnParams: false };
  return { outcome: { kind: 'none' }, hadReturnParams: false };
}

// ---- the words ----------------------------------------------------------------

export function linkNoticeWords(notice: LinkNotice): string {
  if (notice.kind === 'other_person') {
    return 'Your browser is signed in to the sign-in service as somebody else. Nothing was connected. Sign out there or use a private window, then try again.';
  }
  if (notice.kind === 'cancelled') {
    return 'You stopped before the mailbox was connected. Nothing was changed.';
  }
  const label =
    notice.kind !== 'other_error' && notice.provider
      ? providerMeta(notice.provider).label
      : 'the mailbox';
  if (notice.kind === 'not_logged_in') {
    return notice.provider
      ? `Your sign-in has ended, so ${label} could not be connected. Sign in again, then come back to Accounts: connecting ${label} resumes by itself.`
      : 'Your sign-in has ended, so the mailbox could not be connected. Sign in again and press Connect again.';
  }
  if (notice.kind === 'not_logged_in_again') {
    return `Signing in again did not restore the session, so ${label} is still not connected. Nothing was changed. Try again later, or ask your workspace administrator.`;
  }
  return 'The mailbox could not be connected. Nothing was changed. Please try again.';
}

/**
 * The announced notice for a failed link return. `role="status"` is a live
 * region, so a screen reader reads the words when they appear. The retry button
 * exists only for the first `not_logged_in` return with a known provider; the
 * second round and unknown values stop at the words.
 */
export function LinkReturnNotice({
  notice,
  onSignInAgain,
}: {
  notice: LinkNotice;
  onSignInAgain?: () => void;
}) {
  const showRetry = notice.kind === 'not_logged_in' && notice.provider !== null && !!onSignInAgain;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 rounded-token border border-warning/30 bg-warning-subtle px-3 py-2.5"
    >
      <p className="min-w-0 flex-1 text-sm leading-6 text-secondary">{linkNoticeWords(notice)}</p>
      {showRetry && notice.provider && (
        <Button size="sm" className="shrink-0" onClick={onSignInAgain}>
          {`Sign in again, then connect ${providerMeta(notice.provider).label}`}
        </Button>
      )}
    </div>
  );
}
