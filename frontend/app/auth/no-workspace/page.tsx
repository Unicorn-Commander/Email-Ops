'use client';

import { useRouter } from 'next/navigation';
import { clearSession } from '@/lib/api';
import { Button, Card } from '@/components/ui';

export default function NoWorkspacePage() {
  const router = useRouter();

  function signOut() {
    clearSession();
    router.replace('/auth/login');
  }

  return (
    <div className="grid min-h-screen place-items-center bg-surface-base px-4">
      <Card padded className="w-full max-w-md">
        <div className="mb-6 flex items-center gap-3">
          <div className="grid h-11 w-11 place-items-center rounded-token-lg bg-accent text-sm font-semibold text-accent-contrast">
            EO
          </div>
          <div>
            <p className="text-sm font-semibold text-primary">Email-Ops</p>
            <p className="text-xs text-tertiary">Unicorn Commander</p>
          </div>
        </div>
        <h1 className="text-3xl font-semibold tracking-[-0.02em] text-primary">No workspace yet</h1>
        <p className="mt-3 text-sm leading-6 text-tertiary">
          You&rsquo;re signed in, but your account isn&rsquo;t a member of an Email-Ops
          workspace. Ask a workspace administrator for an invite, or sign out and try a
          different account.
        </p>
        <Button block className="mt-6" variant="secondary" onClick={signOut}>
          Sign out
        </Button>
      </Card>
    </div>
  );
}
