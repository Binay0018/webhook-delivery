"use client";

import { useState } from "react";

export interface SecretRevealProps {
  title: string;
  secret: string;
  note: string;
  onDismiss: () => void;
}

/** Shows a newly created API key or signing secret exactly once. */
export function SecretReveal({ title, secret, note, onDismiss }: SecretRevealProps) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section
      aria-label={title}
      className="rounded-2xl border border-amber-300/40 bg-amber-300/10 p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold tracking-wide text-amber-100 uppercase">
            {title}
          </h2>
          <p className="mt-1 text-sm text-amber-100/80">{note}</p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="rounded-lg border border-amber-200/40 px-2.5 py-1 text-xs font-medium text-amber-100 transition hover:bg-amber-200/10"
        >
          Dismiss
        </button>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <code
          data-testid="revealed-secret"
          className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-amber-200/30 bg-slate-950/80 px-3 py-2 font-mono text-sm break-all text-amber-50"
        >
          {secret}
        </code>
        <button
          type="button"
          onClick={handleCopy}
          className="rounded-lg bg-amber-200 px-3 py-2 text-sm font-semibold text-slate-950 transition hover:bg-amber-100"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </section>
  );
}
