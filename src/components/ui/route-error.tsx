"use client";

import { buttonClassName } from "@/components/ui/primitives";

export function RouteError({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  const digest =
    error instanceof Error && "digest" in error && typeof error.digest === "string"
      ? error.digest
      : null;

  return (
    <div className="flex min-h-[50vh] items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl border border-danger/25 bg-panel p-6 text-center shadow-[0_18px_50px_rgba(2,6,23,0.25)]">
        <p className="text-[11px] font-semibold tracking-[0.18em] text-danger uppercase">
          Something went wrong
        </p>
        <h1 className="mt-2 text-xl font-semibold text-foreground">
          This view could not be loaded
        </h1>
        <p className="mt-2 text-sm leading-6 text-muted">
          The request failed before the page could finish rendering. No data was changed.
        </p>
        {digest ? (
          <p className="mt-2 font-mono text-xs text-muted">Reference: {digest}</p>
        ) : null}
        <button type="button" onClick={() => retry()} className={`${buttonClassName("primary")} mt-5`}>
          Try again
        </button>
      </div>
    </div>
  );
}
