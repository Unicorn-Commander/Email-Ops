"use client";

import { Suspense, useEffect } from "react";
import { useRouter } from "next/navigation";
import { completeSsoCallback } from "@/lib/ssoCallback";
import { Skeleton } from "@/components/ui";

function Callback() {
  const router = useRouter();
  useEffect(() => {
    let cancelled = false;
    void completeSsoCallback((path) => {
      if (!cancelled) router.replace(path);
    }, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [router]);
  return (
    <div className="grid min-h-screen place-items-center bg-surface-base">
      <div className="w-full max-w-sm space-y-4 rounded-token-lg border border-subtle bg-surface-raised p-5">
        <Skeleton w={44} h={44} circle />
        <Skeleton w="55%" h={16} />
        <p className="text-sm text-tertiary">Signing you in...</p>
      </div>
    </div>
  );
}

export default function SsoCallback() {
  return (
    <Suspense
      fallback={
        <div className="grid min-h-screen place-items-center bg-surface-base">
          <Skeleton w={44} h={44} circle />
        </div>
      }
    >
      <Callback />
    </Suspense>
  );
}
