"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { buttonClassName } from "@/components/ui/primitives";
import { SignOutIcon } from "@/components/ui/icons";
import { authClient } from "@/lib/auth-client";

export function SignOutButton({ className = "" }: { className?: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSignOut() {
    setPending(true);
    setError(null);
    try {
      const result = await authClient.signOut();
      if (result.error) {
        setError(result.error.message ?? "Sign out failed.");
        return;
      }
      router.push("/sign-in");
      router.refresh();
    } catch {
      setError("Sign out failed. Please try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-1">
      <button
        type="button"
        onClick={handleSignOut}
        disabled={pending}
        className={`${buttonClassName("ghost", "sm")} w-full justify-start px-3 py-2.5 text-sm ${className}`}
      >
        <SignOutIcon className="h-[18px] w-[18px]" />
        {pending ? "Signing out..." : "Sign out"}
      </button>
      {error ? (
        <p role="alert" className="px-3 text-xs text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}
