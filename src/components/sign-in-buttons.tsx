"use client";

import { useState } from "react";
import { authClient } from "@/lib/auth-client";

export type OAuthProvider = "github" | "google";

export interface SignInButtonsProps {
  providers: OAuthProvider[];
}

const providerLabels: Record<OAuthProvider, string> = {
  github: "Continue with GitHub",
  google: "Continue with Google",
};

export function SignInButtons({ providers }: SignInButtonsProps) {
  const [pendingProvider, setPendingProvider] = useState<OAuthProvider | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (providers.length === 0) {
    return (
      <div className="rounded-xl border border-line bg-panel p-5 text-sm leading-6 text-muted-strong">
        <p className="font-medium text-foreground">No OAuth provider is configured.</p>
        <p className="mt-2">
          Add <code className="font-mono text-accent-strong">GITHUB_CLIENT_ID</code> /{" "}
          <code className="font-mono text-accent-strong">GITHUB_CLIENT_SECRET</code> or the Google
          equivalents to <code className="font-mono text-accent-strong">.env</code>, then restart
          the dev server.
        </p>
      </div>
    );
  }

  async function handleSignIn(provider: OAuthProvider) {
    setPendingProvider(provider);
    setError(null);
    try {
      const result = await authClient.signIn.social({
        provider,
        callbackURL: "/dashboard",
        errorCallbackURL: "/sign-in",
      });
      if (result.error) {
        setError(result.error.message ?? "Sign in failed.");
        setPendingProvider(null);
      }
    } catch {
      setError("Sign in failed. Please try again.");
      setPendingProvider(null);
    }
  }

  return (
    <div className="space-y-3">
      {providers.map((provider) => (
        <button
          key={provider}
          type="button"
          onClick={() => handleSignIn(provider)}
          disabled={pendingProvider !== null}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 py-3 text-sm font-semibold text-white transition hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-60"
        >
          {pendingProvider === provider ? "Redirecting…" : providerLabels[provider]}
        </button>
      ))}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}
