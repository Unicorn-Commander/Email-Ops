/** Default sovereign mailbox storage limit: 5 GiB. */
export const DEFAULT_MAILBOX_QUOTA_BYTES = 5_368_709_120;

/**
 * Fixed fail-closed error code of revokeJmapDelegation (EO-ADOPT-ENGINE-ACCOUNT-1):
 * a revoke that did NOT complete (non-2xx other than 404, or transport error)
 * reports exactly this reason — never engine response body text, so the reason
 * stays safe to surface even if an engine error page carried user data.
 */
export const JMAP_DELEGATION_REVOKE_FAILED = 'JMAP_DELEGATION_REVOKE_FAILED';
