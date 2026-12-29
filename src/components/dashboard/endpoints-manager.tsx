"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { SecretReveal } from "@/components/dashboard/secret-reveal";
import { requestJson } from "@/lib/client-api";
import type {
  CreatedEndpoint,
  EndpointDto,
  RotatedEndpointSecret,
} from "@/lib/endpoints/service";
import { formatDateTime } from "@/lib/format";

export interface EndpointsManagerProps {
  initialEndpoints: EndpointDto[];
}

const statusStyles: Record<EndpointDto["status"], string> = {
  ACTIVE: "bg-emerald-400/15 text-emerald-200",
  DISABLED: "bg-amber-300/15 text-amber-200",
  AUTO_DISABLED: "bg-rose-400/15 text-rose-200",
};

const statusLabels: Record<EndpointDto["status"], string> = {
  ACTIVE: "Active",
  DISABLED: "Disabled",
  AUTO_DISABLED: "Auto-disabled",
};

function parseEventTypesInput(value: string): string[] {
  return Array.from(
    new Set(
      value
        .split(/[\s,]+/)
        .map((eventType) => eventType.trim())
        .filter((eventType) => eventType.length > 0),
    ),
  );
}

interface RevealedSecret {
  title: string;
  secret: string;
  note: string;
}

export function EndpointsManager({ initialEndpoints }: EndpointsManagerProps) {
  const router = useRouter();
  const [endpoints, setEndpoints] = useState<EndpointDto[]>(initialEndpoints);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [eventTypesInput, setEventTypesInput] = useState("");
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<RevealedSecret | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editUrl, setEditUrl] = useState("");
  const [editEventTypes, setEditEventTypes] = useState("");

  function replaceEndpoint(updated: EndpointDto) {
    setEndpoints((current) =>
      current.map((endpoint) => (endpoint.id === updated.id ? updated : endpoint)),
    );
  }

  async function handleApiError(result: { status: number; message: string }): Promise<void> {
    if (result.status === 401) {
      router.push("/sign-in");
      return;
    }
    setError(result.message);
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCreating(true);
    setError(null);

    const result = await requestJson<CreatedEndpoint>("/api/endpoints", {
      method: "POST",
      body: JSON.stringify({
        name,
        url,
        eventTypes: parseEventTypesInput(eventTypesInput),
      }),
    });
    setCreating(false);

    if (!result.ok) {
      await handleApiError(result);
      return;
    }

    setEndpoints((current) => [result.data.endpoint, ...current]);
    setRevealed({
      title: "New endpoint signing secret",
      secret: result.data.signingSecret,
      note: `Copy the whsec_ secret for “${result.data.endpoint.name}” now. It is encrypted at rest and cannot be displayed again. Use it to verify X-Webhook-Signature.`,
    });
    setName("");
    setUrl("");
    setEventTypesInput("");
  }

  function beginEdit(endpoint: EndpointDto) {
    setEditingId(endpoint.id);
    setEditName(endpoint.name);
    setEditUrl(endpoint.url);
    setEditEventTypes(endpoint.eventTypes.join(", "));
    setError(null);
  }

  async function handleUpdate(endpointId: string) {
    setBusyId(endpointId);
    setError(null);

    const result = await requestJson<{ endpoint: EndpointDto }>(
      `/api/endpoints/${endpointId}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          name: editName,
          url: editUrl,
          eventTypes: parseEventTypesInput(editEventTypes),
        }),
      },
    );
    setBusyId(null);

    if (!result.ok) {
      await handleApiError(result);
      return;
    }

    replaceEndpoint(result.data.endpoint);
    setEditingId(null);
  }

  async function handleDisable(endpoint: EndpointDto) {
    setBusyId(endpoint.id);
    setError(null);

    const result = await requestJson<{ endpoint: EndpointDto }>(
      `/api/endpoints/${endpoint.id}/disable`,
      { method: "POST" },
    );
    setBusyId(null);

    if (!result.ok) {
      await handleApiError(result);
      return;
    }
    replaceEndpoint(result.data.endpoint);
  }

  async function handleEnable(endpoint: EndpointDto) {
    setBusyId(endpoint.id);
    setError(null);

    const result = await requestJson<{ endpoint: EndpointDto }>(
      `/api/endpoints/${endpoint.id}/enable`,
      { method: "POST" },
    );
    setBusyId(null);

    if (!result.ok) {
      await handleApiError(result);
      return;
    }
    replaceEndpoint(result.data.endpoint);
  }

  async function handleRotate(endpoint: EndpointDto) {
    const confirmed = window.confirm(
      `Rotate the signing secret for “${endpoint.name}”? The previous secret stays valid only for the configured overlap window.`,
    );
    if (!confirmed) return;

    setBusyId(endpoint.id);
    setError(null);

    const result = await requestJson<RotatedEndpointSecret>(
      `/api/endpoints/${endpoint.id}/secrets/rotate`,
      { method: "POST" },
    );
    setBusyId(null);

    if (!result.ok) {
      await handleApiError(result);
      return;
    }

    replaceEndpoint(result.data.endpoint);
    setRevealed({
      title: "Rotated signing secret",
      secret: result.data.signingSecret,
      note: `Copy the new whsec_ secret for “${endpoint.name}” now. The previous secret expires at ${formatDateTime(result.data.overlapUntil)}; deliveries during the overlap include both signatures.`,
    });
  }

  return (
    <div className="space-y-8">
      {revealed ? (
        <SecretReveal
          title={revealed.title}
          secret={revealed.secret}
          note={revealed.note}
          onDismiss={() => setRevealed(null)}
        />
      ) : null}

      <section className="rounded-2xl border border-slate-700/70 bg-slate-900/60 p-6">
        <h2 className="text-lg font-semibold text-white">Add an endpoint</h2>
        <p className="mt-1 text-sm leading-6 text-slate-400">
          HTTPS URLs only; embedded credentials and private/reserved targets are rejected.
          Loopback targets are allowed only in non-production when{" "}
          <code className="font-mono text-sky-300">ALLOW_LOCALHOST_WEBHOOKS=true</code>.
        </p>
        <form onSubmit={handleCreate} className="mt-5 grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_minmax(0,1fr)_auto]">
          <div>
            <label htmlFor="endpoint-name" className="sr-only">
              Endpoint name
            </label>
            <input
              id="endpoint-name"
              name="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              maxLength={80}
              placeholder="Endpoint name"
              className="w-full rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2.5 text-sm text-white outline-none placeholder:text-slate-500 focus:border-sky-400"
            />
          </div>
          <div>
            <label htmlFor="endpoint-url" className="sr-only">
              Endpoint URL
            </label>
            <input
              id="endpoint-url"
              name="url"
              type="url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              required
              maxLength={2048}
              placeholder="https://example.com/webhooks"
              className="w-full rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2.5 font-mono text-sm text-white outline-none placeholder:text-slate-500 focus:border-sky-400"
            />
          </div>
          <div>
            <label htmlFor="endpoint-event-types" className="sr-only">
              Event types
            </label>
            <input
              id="endpoint-event-types"
              name="eventTypes"
              value={eventTypesInput}
              onChange={(event) => setEventTypesInput(event.target.value)}
              maxLength={2048}
              placeholder="Event types (blank = all events)"
              className="w-full rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2.5 font-mono text-sm text-white outline-none placeholder:text-slate-500 focus:border-sky-400"
            />
          </div>
          <button
            type="submit"
            disabled={creating}
            className="rounded-xl bg-sky-400 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-sky-300 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {creating ? "Creating…" : "Create endpoint"}
          </button>
        </form>
        <p className="mt-3 text-xs leading-5 text-slate-500">
          Event types are comma- or space-separated (for example,{" "}
          <code className="font-mono text-sky-300">order.created, invoice.paid</code>
          ). Leave blank to receive every event type.
        </p>
        {error ? (
          <p role="alert" className="mt-3 text-sm text-rose-300">
            {error}
          </p>
        ) : null}
      </section>

      <section aria-label="Endpoints" className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg font-semibold text-white">Your endpoints</h2>
          <span className="text-xs text-slate-500">
            Disabling pauses deliveries without cancelling PENDING rows. Enabling resets
            failures and returns paused rows to the worker outbox.
          </span>
        </div>

        {endpoints.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-700 p-8 text-center text-sm text-slate-400">
            No endpoints yet. Add one above, then use its signing secret to verify
            deliveries.
          </div>
        ) : (
          <ul className="space-y-4">
            {endpoints.map((endpoint) => {
              const busy = busyId === endpoint.id;
              const editing = editingId === endpoint.id;
              return (
                <li
                  key={endpoint.id}
                  className="rounded-2xl border border-slate-700/70 bg-slate-900/50 p-5"
                >
                  {editing ? (
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        void handleUpdate(endpoint.id);
                      }}
                      className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_minmax(0,1fr)_auto_auto]"
                    >
                      <input
                        aria-label="Edit endpoint name"
                        value={editName}
                        onChange={(event) => setEditName(event.target.value)}
                        required
                        maxLength={80}
                        className="rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2 text-sm text-white outline-none focus:border-sky-400"
                      />
                      <input
                        aria-label="Edit endpoint URL"
                        type="url"
                        value={editUrl}
                        onChange={(event) => setEditUrl(event.target.value)}
                        required
                        maxLength={2048}
                        className="rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2 font-mono text-sm text-white outline-none focus:border-sky-400"
                      />
                      <input
                        aria-label="Edit endpoint event types"
                        value={editEventTypes}
                        onChange={(event) => setEditEventTypes(event.target.value)}
                        maxLength={2048}
                        placeholder="Event types (blank = all events)"
                        className="rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2 font-mono text-sm text-white outline-none focus:border-sky-400"
                      />
                      <button
                        type="submit"
                        disabled={busy}
                        className="rounded-lg bg-sky-400 px-3 py-2 text-sm font-semibold text-slate-950 hover:bg-sky-300 disabled:opacity-60"
                      >
                        {busy ? "Saving…" : "Save"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-300 hover:text-white"
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="font-medium text-white">{endpoint.name}</h3>
                          <span
                            className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                              statusStyles[endpoint.status]
                            }`}
                          >
                            {statusLabels[endpoint.status]}
                          </span>
                          {endpoint.consecutiveFailures > 0 ? (
                            <span className="rounded-full bg-slate-700/70 px-2 py-0.5 text-xs text-slate-300">
                              {endpoint.consecutiveFailures} consecutive failure
                              {endpoint.consecutiveFailures === 1 ? "" : "s"}
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-2 font-mono text-sm break-all text-sky-200">
                          {endpoint.url}
                        </p>
                        <p className="mt-2 text-xs leading-5 text-slate-400">
                          {endpoint.eventTypes.length === 0 ? (
                            "Subscribes to all event types"
                          ) : (
                            <>
                              Subscribes to{" "}
                              <span className="font-mono text-sky-200">
                                {endpoint.eventTypes.join(", ")}
                              </span>
                            </>
                          )}
                        </p>
                        <p className="mt-2 text-xs text-slate-500">
                          Signing secret created{" "}
                          {formatDateTime(endpoint.currentSecretCreatedAt)} · Endpoint created{" "}
                          {formatDateTime(endpoint.createdAt)}
                        </p>
                        {endpoint.disabledAt ? (
                          <p className="mt-1 text-xs text-amber-200/80">
                            Disabled {formatDateTime(endpoint.disabledAt)}
                            {endpoint.disabledReason ? ` — ${endpoint.disabledReason}` : ""}
                          </p>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => beginEdit(endpoint)}
                          disabled={busy}
                          className="rounded-lg border border-slate-700 px-3 py-1.5 text-sm font-medium text-slate-200 transition hover:border-slate-500 hover:text-white disabled:opacity-60"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRotate(endpoint)}
                          disabled={busy}
                          className="rounded-lg border border-sky-400/40 px-3 py-1.5 text-sm font-medium text-sky-200 transition hover:bg-sky-400/10 disabled:opacity-60"
                        >
                          Rotate secret
                        </button>
                        {endpoint.status === "ACTIVE" ? (
                          <button
                            type="button"
                            onClick={() => handleDisable(endpoint)}
                            disabled={busy}
                            className="rounded-lg border border-amber-300/40 px-3 py-1.5 text-sm font-medium text-amber-200 transition hover:bg-amber-300/10 disabled:opacity-60"
                          >
                            {busy ? "Working…" : "Disable"}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleEnable(endpoint)}
                            disabled={busy}
                            className="rounded-lg border border-emerald-400/40 px-3 py-1.5 text-sm font-medium text-emerald-200 transition hover:bg-emerald-400/10 disabled:opacity-60"
                          >
                            {busy ? "Working…" : "Enable"}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
