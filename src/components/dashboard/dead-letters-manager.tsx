"use client";

import { useState } from "react";
import { requestJson } from "@/lib/client-api";
import type { DeadLetterDto } from "@/lib/dead-letters/service";

interface DeadLettersManagerProps {
  initialDeadLetters: DeadLetterDto[];
  readOnly?: boolean;
}

export function DeadLettersManager({
  initialDeadLetters,
  readOnly = false,
}: DeadLettersManagerProps) {
  const [items, setItems] = useState<DeadLetterDto[]>(initialDeadLetters);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [replayingAll, setReplayingAll] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleReplayOne(id: string) {
    if (readOnly) return;
    setBusyId(id);
    setError(null);
    setNotice(null);

    const res = await requestJson<{ replay: { deliveryId: string; newRunNumber: number } }>(
      `/api/dead-letters/${id}/replay`,
      { method: "POST" },
    );
    setBusyId(null);

    if (!res.ok) {
      setError(res.message);
      return;
    }

    setItems((prev) => prev.filter((item) => item.id !== id));
    setNotice(
      `Queued replay for delivery ${res.data.replay.deliveryId} (run ${res.data.replay.newRunNumber}).`,
    );
  }

  async function handleReplayAll() {
    if (readOnly) return;
    setReplayingAll(true);
    setError(null);
    setNotice(null);

    const res = await requestJson<{
      replay: { replayedCount: number; skippedPausedCount: number };
    }>("/api/dead-letters/replay-all", { method: "POST" });
    setReplayingAll(false);

    if (!res.ok) {
      setError(res.message);
      return;
    }

    const refreshed = await requestJson<{ deadLetters: DeadLetterDto[] }>("/api/dead-letters");
    if (refreshed.ok) {
      setItems(refreshed.data.deadLetters);
    }

    setNotice(
      `Replayed ${res.data.replay.replayedCount} dead letter(s)` +
        (res.data.replay.skippedPausedCount > 0
          ? ` (${res.data.replay.skippedPausedCount} skipped on disabled endpoints).`
          : "."),
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">
          {items.length} open dead letter(s). Replay is allowed only for ACTIVE endpoints.
        </p>
        <button
          type="button"
          disabled={readOnly || replayingAll || items.length === 0}
          onClick={() => void handleReplayAll()}
          className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-white transition hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-40"
        >
          {replayingAll ? "Replaying..." : "Replay all active"}
        </button>
      </div>

      {notice ? (
        <p className="rounded-lg border border-success/40 bg-success/10 p-3 text-sm text-success">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className="rounded-lg border border-danger/25 bg-danger/10 p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}

      <div className="overflow-hidden rounded-2xl border border-line bg-panel">
        {items.length === 0 ? (
          <p className="p-6 text-sm text-muted">No open dead letters.</p>
        ) : (
          <ul className="divide-y divide-line">
            {items.map((item) => {
              const isEndpointActive = item.endpointStatus === "ACTIVE";
              return (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-4 p-4"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-medium text-white">
                        {item.eventType}
                      </span>
                      <span className="rounded-full bg-danger/10 px-2 py-0.5 text-xs text-danger">
                        {item.reason ?? "DEAD_LETTER"}
                      </span>
                      <span className="text-xs text-muted">
                        Endpoint: {item.endpointName} ({item.endpointStatus})
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-muted">
                      Run {item.runNumber} · Last status:{" "}
                      <span className="font-mono">{item.lastResponseStatus ?? "—"}</span>
                      {item.lastError ? ` · ${item.lastError}` : ""}
                    </p>
                  </div>

                  <button
                    type="button"
                    disabled={readOnly || !isEndpointActive || busyId === item.id}
                    onClick={() => void handleReplayOne(item.id)}
                    className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-foreground transition hover:border-accent-strong hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {busyId === item.id ? "Replaying..." : "Replay"}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
