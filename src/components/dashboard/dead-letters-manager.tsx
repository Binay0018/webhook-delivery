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
        <p className="text-sm text-slate-400">
          {items.length} open dead letter(s). Replay is allowed only for ACTIVE endpoints.
        </p>
        <button
          type="button"
          disabled={readOnly || replayingAll || items.length === 0}
          onClick={() => void handleReplayAll()}
          className="rounded-lg bg-sky-400 px-4 py-2 text-sm font-semibold text-slate-950 transition hover:bg-sky-300 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {replayingAll ? "Replaying..." : "Replay all active"}
        </button>
      </div>

      {notice ? (
        <p className="rounded-lg border border-emerald-400/40 bg-emerald-400/10 p-3 text-sm text-emerald-200">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-sm text-rose-200">
          {error}
        </p>
      ) : null}

      <div className="overflow-hidden rounded-2xl border border-slate-700/70 bg-slate-900/50">
        {items.length === 0 ? (
          <p className="p-6 text-sm text-slate-400">No open dead letters.</p>
        ) : (
          <ul className="divide-y divide-slate-800">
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
                      <span className="rounded-full bg-rose-400/15 px-2 py-0.5 text-xs text-rose-200">
                        {item.reason ?? "DEAD_LETTER"}
                      </span>
                      <span className="text-xs text-slate-400">
                        Endpoint: {item.endpointName} ({item.endpointStatus})
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-400">
                      Run {item.runNumber} · Last status:{" "}
                      <span className="font-mono">{item.lastResponseStatus ?? "—"}</span>
                      {item.lastError ? ` · ${item.lastError}` : ""}
                    </p>
                  </div>

                  <button
                    type="button"
                    disabled={readOnly || !isEndpointActive || busyId === item.id}
                    onClick={() => void handleReplayOne(item.id)}
                    className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-sky-400 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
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
