'use client';

import { Button } from '@/components/ui';
import { clearSession, ssoLoginUrl, type LinkedAccountView } from '@/lib/api';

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
export function signInAgainWithExistingFlow(): void {
  clearSession();
  window.location.href = ssoLoginUrl();
}

const RECONNECT_NOTICE_TEXT =
  'Sign in again to resume this mailbox and its calendar. New mail stopped arriving here because your sign-in ended.';

/** EO-REFRESH-RECONNECT-2: strict true. false, null (the server read
 *  failed) and a missing field all keep the card exactly as today. */
export function showsNeedsReconnectNotice(account: LinkedAccountView): boolean {
  return account.needsReconnect === true;
}

/**
 * EO-REFRESH-RECONNECT-2: shown on an account card whose needsReconnect is
 * true: the owner's stored sign-in for this provider is gone, so the inbound
 * poll stopped and new mail is not arriving. Renders nothing otherwise.
 */
export function NeedsReconnectNotice({
  signInAgain = signInAgainWithExistingFlow,
}: {
  /** Test seam. Production uses the app's existing sign-out-and-sign-in path. */
  signInAgain?: () => void;
}) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 rounded-token border border-warning/30 bg-warning-subtle px-3 py-2.5"
    >
      <p className="min-w-0 flex-1 text-sm leading-6 text-secondary">{RECONNECT_NOTICE_TEXT}</p>
      <Button size="sm" className="shrink-0" onClick={() => signInAgain()}>
        Sign in again
      </Button>
    </div>
  );
}
