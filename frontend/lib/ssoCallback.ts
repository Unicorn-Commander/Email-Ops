import { approvalReturnPath } from './approvalsApi';
import { dropLegacyToken, fetchProfile, setStoredUser } from './api';

/** The backend has already set the HttpOnly cookie; URL parameters are untrusted. */
export async function completeSsoCallback(
  replace: (path: string) => void,
  isCancelled: () => boolean = () => false,
): Promise<void> {
  try {
    dropLegacyToken(); // the profile below is the cookie's, never a pinned token's
    const user = await fetchProfile();
    if (isCancelled()) return;
    setStoredUser(user);
    replace(approvalReturnPath());
  } catch {
    if (!isCancelled()) replace('/auth/login');
  }
}
