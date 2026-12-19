'use client';

/**
 * EO-FIRST-RUN-BATCH-1 (E1): at launch, domain binding stays with us. When a
 * workspace has no bound and verified mail domain, the New-mailbox flow and the
 * domains page both point at the same plain sentence instead of the raw
 * backend 403 or an admin-only workflow. "ask us" goes to the app's existing
 * in-app help page; the second sentence goes to /accounts.
 */

import Link from 'next/link';

export function NoVerifiedDomainNotice({ className }: { className?: string }) {
  return (
    <p className={className ?? 'text-sm leading-6 text-tertiary'}>
      To create a new mailbox on your own domain,{' '}
      <Link href="/help" className="text-accent hover:underline">
        ask us
      </Link>{' '}
      to connect the domain for you.{' '}
      <Link href="/accounts" className="text-accent hover:underline">
        Connecting a mailbox you already have (Gmail or Microsoft 365) needs no domain step.
      </Link>
    </p>
  );
}
