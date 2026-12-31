"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { SecretReveal } from "@/components/dashboard/secret-reveal";
import type { ApiKeyDto, CreatedApiKey } from "@/lib/api-keys";
import { requestJson } from "@/lib/client-api";
import { formatDateTime } from "@/lib/format";

export interface ApiKeysManagerProps {
  initialApiKeys: ApiKeyDto[];
}

export function ApiKeysManager({ initialApiKeys }: ApiKeysManagerProps) {
  const router = useRouter();
  const [apiKeys, setApiKeys] = useState<ApiKeyDto[]>(initialApiKeys);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<{ name: string; secret: string } | null>(null);

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCreating(true);
    setError(null);

    const result = await requestJson<CreatedApiKey>("/api/api-keys", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    setCreating(false);

    if (!result.ok) {
      if (result.status === 401) {
        router.push("/sign-in");
        return;
      }
      setError(result.message);
      return;
    }

    setApiKeys((current) => [result.data.apiKey, ...current]);
    setRevealed({ name: result.data.apiKey.name, secret: result.data.secret });
    setName("");
  }

  async function handleRevoke(apiKey: ApiKeyDto) {
    const confirmed = window.confirm(
      `Revoke “${apiKey.name}”? Requests using this key will be rejected immediately.`,
    );
    if (!confirmed) return;

    setBusyId(apiKey.id);
    setError(null);

    const result = await requestJson<{ apiKey: ApiKeyDto }>(
      `/api/api-keys/${apiKey.id}/revoke`,
      { method: "POST" },
    );
    setBusyId(null);

    if (!result.ok) {
      if (result.status === 401) {
        router.push("/sign-in");
        return;
      }
      setError(result.message);
      return;
    }

    setApiKeys((current) =>
      current.map((item) => (item.id === apiKey.id ? result.data.apiKey : item)),
    );
  }

  return (
    <div className="space-y-8">
      {revealed ? (
        <SecretReveal
          title="New API key"
          secret={revealed.secret}
          note={`Copy “${revealed.name}” now. It is shown once; only its prefix and SHA-256 hash are stored.`}
          onDismiss={() => setRevealed(null)}
        />
      ) : null}

      <section className="rounded-2xl border border-line bg-panel p-6">
        <h2 className="text-lg font-semibold text-white">Create an API key</h2>
        <p className="mt-1 text-sm leading-6 text-muted">
          API keys authenticate event ingestion at <code className="font-mono text-accent-strong">POST /api/events</code>.
          Use a separate key per environment or integration so each one can be revoked
          independently.
        </p>
        <form onSubmit={handleCreate} className="mt-5 flex flex-col gap-3 sm:flex-row">
          <label htmlFor="api-key-name" className="sr-only">
            API key name
          </label>
          <input
            id="api-key-name"
            name="name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            maxLength={80}
            placeholder="e.g. Production ingestion"
            className="min-w-0 flex-1 rounded-xl border border-line bg-panel-muted px-3 py-2.5 text-sm text-white outline-none placeholder:text-muted focus:border-accent-strong"
          />
          <button
            type="submit"
            disabled={creating}
            className="rounded-xl bg-accent px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-60"
          >
            {creating ? "Creating…" : "Create API key"}
          </button>
        </form>
        {error ? (
          <p role="alert" className="mt-3 text-sm text-danger">
            {error}
          </p>
        ) : null}
      </section>

      <section aria-label="API keys" className="space-y-3">
        <div className="flex items-baseline justify-between gap-4">
          <h2 className="text-lg font-semibold text-white">Your API keys</h2>
          <span className="text-xs text-muted">
            {apiKeys.filter((key) => !key.revokedAt).length} active
          </span>
        </div>

        {apiKeys.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-line p-8 text-center text-sm text-muted">
            No API keys yet. Create your first key above.
          </div>
        ) : (
          <ul className="space-y-3">
            {apiKeys.map((apiKey) => {
              const revoked = apiKey.revokedAt !== null;
              return (
                <li
                  key={apiKey.id}
                  className="flex flex-col gap-4 rounded-2xl border border-line bg-panel p-5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="font-medium text-white">{apiKey.name}</h3>
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                          revoked
                            ? "bg-panel-raised text-muted-strong"
                            : "bg-success/10 text-success"
                        }`}
                      >
                        {revoked ? "Revoked" : "Active"}
                      </span>
                    </div>
                    <p className="mt-1 font-mono text-xs text-accent-strong">
                      {apiKey.keyPrefix}…<span className="text-muted"> (prefix only)</span>
                    </p>
                    <p className="mt-1 text-xs text-muted">
                      Created {formatDateTime(apiKey.createdAt)} · Last used{" "}
                      {formatDateTime(apiKey.lastUsedAt)}
                      {apiKey.revokedAt ? ` · Revoked ${formatDateTime(apiKey.revokedAt)}` : ""}
                    </p>
                  </div>
                  {!revoked ? (
                    <button
                      type="button"
                      onClick={() => handleRevoke(apiKey)}
                      disabled={busyId === apiKey.id}
                      className="self-start rounded-lg border border-danger/40 px-3 py-1.5 text-sm font-medium text-danger transition hover:bg-danger/10 disabled:cursor-not-allowed disabled:opacity-60 sm:self-auto"
                    >
                      {busyId === apiKey.id ? "Revoking…" : "Revoke"}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
