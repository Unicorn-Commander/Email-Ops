'use client';

import { Button } from '@/components/ui';
import {
  clearSession,
  ssoLoginUrl,
  type LinkedAccountView,
  type NeedsReconnectWord,
} from '@/lib/api';

/**
 * EO-REFRESH-RECONNECT-2: the app's EXISTING sign-out-and-sign-in path, the
 * same two calls the rest of the app already uses: clearSession() (the Sign
 * out menu item, components/account/AccountMenu.tsx:119) then ssoLoginUrl()
 * (the login page's SSO button, app/auth/login/page.tsx:72). The fresh
 * Keycloak sign-in stores a new refresh token (auth/strategies/
 * keycloak.strategy.ts:94 -> AuthService.storeKcRefreshToken), which clears
 * the mailbox's needs-reconnect mark (clearNeedsReconnectForUser). No new
 * sign-in flow is written here; the account-link Reconnect path does not
 * clear the mark, so this notice does not reuse it.
 */
export function signInAgainWithExistingFlow(
  navigate: (url: string) => void = (url) => {
    window.location.href = url;
  },
): void {
  clearSession();
  navigate(ssoLoginUrl());
}

const SIGN_IN_NOTICE_TEXT =
  'Sign in again to resume this mailbox and its calendar. New mail stopped arriving here because your sign-in ended.';

// Send-back P1-1: reason not_linked says a fresh sign-in cannot help (the
// provider link itself is gone), so the notice asks for a new CONNECT and its
// button runs the SAME connect flow the page already uses for that provider
// (AccountCard's connect() -> linkProvider, app/accounts/page.tsx:653/872).
const RELINK_NOTICE_TEXT =
  'Connect this mailbox again to resume it and its calendar. New mail stopped arriving here because the link between this mailbox and its provider ended.';

/** EO-REFRESH-RECONNECT-2 (send-back P1-1): only the two closed words show a
 *  notice, each in its own mode. false, null (the server read failed), a
 *  missing field and any other value keep the card exactly as today. */
export function needsReconnectModeOf(account: LinkedAccountView): NeedsReconnectWord | null {
  return account.needsReconnect === 'sign_in' || account.needsReconnect === 'relink'
    ? account.needsReconnect
    : null;
}

/**
 * EO-REFRESH-RECONNECT-2: shown on an account card whose needsReconnect is a
 * closed word: sign_in = the owner's stored sign-in for this provider is gone;
 * relink = the provider link itself is gone and the mailbox must be connected
 * again. Renders nothing otherwise.
 */
export function NeedsReconnectNotice({
  mode = 'sign_in',
  signInAgain = signInAgainWithExistingFlow,
  reconnect,
  reconnectDisabled = false,
}: {
  mode?: NeedsReconnectWord;
  /** Test seam. Production uses the app's existing sign-out-and-sign-in path. */
  signInAgain?: (navigate?: (url: string) => void) => void;
  /** Test seam. Production runs the page's existing connect flow for the provider. */
  reconnect?: () => void;
  /** EO-REFRESH-RECONNECT-3: while a connect is already in flight the button
   *  stays disabled, exactly like the card's own Connect button. */
  reconnectDisabled?: boolean;
}) {
  if (mode === 'relink') {
    return (
      <div
        role="status"
        className="flex flex-wrap items-center gap-3 rounded-token border border-warning/30 bg-warning-subtle px-3 py-2.5"
      >
        <p className="min-w-0 flex-1 text-sm leading-6 text-secondary">{RELINK_NOTICE_TEXT}</p>
        <Button
          size="sm"
          className="shrink-0"
          disabled={reconnectDisabled}
          onClick={() => reconnect?.()}
        >
          Connect again
        </Button>
      </div>
    );
  }
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 rounded-token border border-warning/30 bg-warning-subtle px-3 py-2.5"
    >
      <p className="min-w-0 flex-1 text-sm leading-6 text-secondary">{SIGN_IN_NOTICE_TEXT}</p>
      <Button size="sm" className="shrink-0" onClick={() => signInAgain()}>
        Sign in again
      </Button>
    </div>
  );
}
