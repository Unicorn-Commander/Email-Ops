import { apiGet, apiPost } from '@/lib/api';

export interface MailDomainView {
  id: string;
  domain: string;
  verified: boolean;
  verificationRequestedAt: string | null;
  verifiedAt: string | null;
  lastVerificationCheckAt: string | null;
  lastVerificationError: string | null;
  recordName: string | null;
  recordType: 'TXT' | null;
  recordValue: string | null;
}

export interface MailDomainListResponse {
  items: MailDomainView[];
  count: number;
}

export interface MailDomainVerificationChallenge {
  recordName: string;
  recordType: 'TXT';
  recordValue: string;
}

const domainsBase = (workspaceId: string) =>
  `/workspaces/${encodeURIComponent(workspaceId)}/mail-domains`;

/**
 * EO-FIRST-RUN-BATCH-1 (E1): the backend refuses to create a mailbox whose
 * address domain is not bound and verified for the workspace. This predicate
 * recognizes that specific refusal so callers can show the plain
 * NoVerifiedDomainNotice instead of the raw 403 text.
 */
export function isUnboundDomainRefusal(message: string): boolean {
  return /is not bound and verified for this workspace/.test(message);
}

export async function listMailDomains(
  workspaceId: string,
  token?: string,
): Promise<MailDomainListResponse> {
  return apiGet<MailDomainListResponse>(domainsBase(workspaceId), token);
}

export async function requestMailDomainVerification(
  workspaceId: string,
  id: string,
  token?: string,
): Promise<MailDomainVerificationChallenge> {
  return apiPost<MailDomainVerificationChallenge>(
    `${domainsBase(workspaceId)}/${encodeURIComponent(id)}/verification`,
    {},
    token,
  );
}

export async function checkMailDomainVerification(
  workspaceId: string,
  id: string,
  token?: string,
): Promise<MailDomainView> {
  return apiPost<MailDomainView>(
    `${domainsBase(workspaceId)}/${encodeURIComponent(id)}/verification/check`,
    {},
    token,
  );
}
