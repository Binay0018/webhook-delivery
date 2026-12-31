"use client";

import { useState } from "react";
import { buttonClassName } from "@/components/ui/primitives";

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
      className="rounded-2xl border border-warning/30 bg-warning/10 p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-[11px] font-semibold tracking-[0.16em] text-warning uppercase">
            {title}
          </h2>
          <p className="mt-1 text-sm leading-6 text-foreground">{note}</p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className={buttonClassName("secondary", "sm")}
        >
          Dismiss
        </button>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <code
          data-testid="revealed-secret"
          className="min-w-0 flex-1 overflow-x-auto rounded-xl border border-line bg-panel-muted px-3.5 py-2.5 font-mono text-sm break-all text-foreground"
        >
          {secret}
        </code>
        <button
          type="button"
          onClick={handleCopy}
          className={buttonClassName("primary", "md")}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </section>
  );
}
