import { approvalReturnPath } from './approvalsApi';
import { fetchProfile, setStoredUser } from './api';

/** The backend has already set the HttpOnly cookie; URL parameters are untrusted. */
export async function completeSsoCallback(
  replace: (path: string) => void,
  isCancelled: () => boolean = () => false,
): Promise<void> {
  try {
    const user = await fetchProfile();
    if (isCancelled()) return;
    setStoredUser(user);
    replace(approvalReturnPath());
  } catch {
    if (!isCancelled()) replace('/auth/login');
  }
}
