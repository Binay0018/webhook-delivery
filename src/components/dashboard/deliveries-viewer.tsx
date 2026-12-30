"use client";

import { useMemo, useState } from "react";
import { DeliveryStatus } from "@/generated/prisma/client";
import { requestJson } from "@/lib/client-api";
import type {
  DeliveryAttemptDto,
  DeliveryDetailDto,
  DeliveryListItemDto,
} from "@/lib/observability/service";

interface EndpointOption {
  id: string;
  name: string;
}

interface DeliveriesViewerProps {
  initialDeliveries: DeliveryListItemDto[];
  initialNextCursor?: string | null;
  endpoints: EndpointOption[];
  readOnly?: boolean;
  /** Preloaded details for read-only /demo mode so no authenticated fetch is needed. */
  preloadedDetails?: Record<string, DeliveryDetailDto>;
}

interface AppliedFilters {
  status: string;
  endpointId: string;
  eventType: string;
}

const STATUS_BADGE: Record<DeliveryStatus, string> = {
  PENDING: "bg-amber-400/15 text-amber-200",
  SUCCEEDED: "bg-emerald-400/15 text-emerald-200",
  DEAD_LETTER: "bg-rose-400/15 text-rose-200",
};

function buildDeliveryParams(filters: AppliedFilters, cursor?: string): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.status) params.set("status", filters.status);
  if (filters.endpointId) params.set("endpointId", filters.endpointId);
  if (filters.eventType) params.set("eventType", filters.eventType);
  if (cursor) params.set("cursor", cursor);
  return params;
}

export function DeliveriesViewer({
  initialDeliveries,
  initialNextCursor = null,
  endpoints,
  readOnly = false,
  preloadedDetails,
}: DeliveriesViewerProps) {
  const [deliveries, setDeliveries] = useState<DeliveryListItemDto[]>(initialDeliveries);
  const [nextCursor, setNextCursor] = useState<string | null>(initialNextCursor);
  const [appliedFilters, setAppliedFilters] = useState<AppliedFilters>({
    status: "",
    endpointId: "",
    eventType: "",
  });
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [endpointFilter, setEndpointFilter] = useState<string>("");
  const [eventTypeFilter, setEventTypeFilter] = useState<string>("");
  const [loadingList, setLoadingList] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<DeliveryDetailDto | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [attempts, setAttempts] = useState<DeliveryAttemptDto[]>([]);
  const [attemptsNextCursor, setAttemptsNextCursor] = useState<string | null>(null);
  const [attemptStatusFilter, setAttemptStatusFilter] = useState<string>("");
  const [attemptRunFilter, setAttemptRunFilter] = useState<string>("");
  const [loadingAttempts, setLoadingAttempts] = useState(false);
  const [attemptsError, setAttemptsError] = useState<string | null>(null);

  const visibleDeliveries = useMemo(() => {
    if (!readOnly) return deliveries;
    return deliveries.filter((d) => {
      if (statusFilter && d.status !== statusFilter) return false;
      if (endpointFilter && d.endpointId !== endpointFilter) return false;
      if (
        eventTypeFilter.trim() &&
        !d.eventType.toLowerCase().includes(eventTypeFilter.trim().toLowerCase())
      ) {
        return false;
      }
      return true;
    });
  }, [deliveries, readOnly, statusFilter, endpointFilter, eventTypeFilter]);

  const visibleAttempts = useMemo(() => {
    if (!readOnly) return attempts;
    return attempts.filter((a) => {
      if (attemptStatusFilter && a.status !== attemptStatusFilter) return false;
      if (attemptRunFilter.trim() && String(a.runNumber) !== attemptRunFilter.trim()) {
        return false;
      }
      return true;
    });
  }, [attempts, readOnly, attemptStatusFilter, attemptRunFilter]);

  async function applyFilters(e: React.FormEvent) {
    e.preventDefault();
    if (readOnly) return;

    const filters: AppliedFilters = {
      status: statusFilter,
      endpointId: endpointFilter,
      eventType: eventTypeFilter.trim(),
    };
    setAppliedFilters(filters);
    setLoadingList(true);
    setListError(null);
    const qs = buildDeliveryParams(filters).toString();
    const res = await requestJson<{ deliveries: DeliveryListItemDto[]; nextCursor: string | null }>(
      `/api/deliveries${qs ? `?${qs}` : ""}`,
    );
    setLoadingList(false);

    if (!res.ok) {
      setListError(res.message);
      return;
    }
    setDeliveries(res.data.deliveries);
    setNextCursor(res.data.nextCursor ?? null);
  }

  async function loadMoreDeliveries() {
    if (readOnly || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    setListError(null);
    const qs = buildDeliveryParams(appliedFilters, nextCursor).toString();
    const res = await requestJson<{ deliveries: DeliveryListItemDto[]; nextCursor: string | null }>(
      `/api/deliveries?${qs}`,
    );
    setLoadingMore(false);
    if (!res.ok) {
      setListError(res.message);
      return;
    }
    setDeliveries((prev) => [...prev, ...res.data.deliveries]);
    setNextCursor(res.data.nextCursor ?? null);
  }

  async function inspectDelivery(id: string) {
    if (selectedId === id) {
      setSelectedId(null);
      setSelectedDetail(null);
      setAttempts([]);
      setAttemptsNextCursor(null);
      setAttemptsError(null);
      return;
    }
    setSelectedId(id);
    setAttemptStatusFilter("");
    setAttemptRunFilter("");
    setAttemptsError(null);
    setAttemptsNextCursor(null);

    if (preloadedDetails?.[id]) {
      setSelectedDetail(preloadedDetails[id]);
      setAttempts(preloadedDetails[id].attempts);
      setAttemptsNextCursor(preloadedDetails[id].attemptsNextCursor ?? null);
      return;
    }
    if (readOnly) return;

    setLoadingDetail(true);
    const res = await requestJson<{ delivery: DeliveryDetailDto }>(
      `/api/deliveries/${id}`,
    );
    setLoadingDetail(false);
    if (res.ok) {
      setSelectedDetail(res.data.delivery);
      setAttempts(res.data.delivery.attempts);
      setAttemptsNextCursor(res.data.delivery.attemptsNextCursor ?? null);
    }
  }

  async function loadAttempts(cursor?: string) {
    if (!selectedId || readOnly) return;
    const params = new URLSearchParams();
    if (attemptStatusFilter) params.set("status", attemptStatusFilter);
    if (attemptRunFilter.trim()) params.set("runNumber", attemptRunFilter.trim());
    if (cursor) params.set("cursor", cursor);
    const qs = params.toString();
    const res = await requestJson<{ attempts: DeliveryAttemptDto[]; nextCursor: string | null }>(
      `/api/deliveries/${selectedId}/attempts${qs ? `?${qs}` : ""}`,
    );
    return res;
  }

  async function applyAttemptFilters() {
    if (readOnly) return;
    setLoadingAttempts(true);
    setAttemptsError(null);
    const res = await loadAttempts();
    setLoadingAttempts(false);
    if (!res) return;
    if (!res.ok) {
      setAttemptsError(res.message);
      return;
    }
    setAttempts(res.data.attempts);
    setAttemptsNextCursor(res.data.nextCursor ?? null);
  }

  async function loadMoreAttempts() {
    if (readOnly || !attemptsNextCursor || loadingAttempts) return;
    setLoadingAttempts(true);
    setAttemptsError(null);
    const res = await loadAttempts(attemptsNextCursor);
    setLoadingAttempts(false);
    if (!res) return;
    if (!res.ok) {
      setAttemptsError(res.message);
      return;
    }
    setAttempts((prev) => [...prev, ...res.data.attempts]);
    setAttemptsNextCursor(res.data.nextCursor ?? null);
  }

  return (
    <div className="space-y-6">
      <form
        onSubmit={applyFilters}
        className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-800/90 bg-[#0f1624] p-4"
      >
        <div>
          <label className="block text-xs font-medium text-slate-400">Status</label>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="mt-1 rounded-lg border border-slate-800 bg-[#090d16] px-3 py-2 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">All statuses</option>
            <option value="PENDING">PENDING</option>
            <option value="SUCCEEDED">SUCCEEDED</option>
            <option value="DEAD_LETTER">DEAD_LETTER</option>
          </select>
        </div>

        <div>
          <label className="block text-xs font-medium text-slate-400">Endpoint</label>
          <select
            value={endpointFilter}
            onChange={(e) => setEndpointFilter(e.target.value)}
            className="mt-1 rounded-lg border border-slate-800 bg-[#090d16] px-3 py-2 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">All endpoints</option>
            {endpoints.map((ep) => (
              <option key={ep.id} value={ep.id}>
                {ep.name}
              </option>
            ))}
          </select>
        </div>

        <div className="min-w-[200px] flex-1">
          <label className="block text-xs font-medium text-slate-400">Event type</label>
          <input
            type="text"
            value={eventTypeFilter}
            onChange={(e) => setEventTypeFilter(e.target.value)}
            placeholder="e.g. order.created"
            className="mt-1 w-full rounded-lg border border-slate-800 bg-[#090d16] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600 focus:border-indigo-500 focus:outline-none"
          />
        </div>

        {!readOnly ? (
          <button
            type="submit"
            disabled={loadingList}
            className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white transition hover:bg-indigo-400 disabled:opacity-50"
          >
            {loadingList ? "Filtering..." : "Filter"}
          </button>
        ) : null}
      </form>

      {listError ? (
        <p className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-sm text-rose-200">
          {listError}
        </p>
      ) : null}

      <div className="overflow-hidden rounded-xl border border-slate-800/90 bg-[#0f1624]">
        {visibleDeliveries.length === 0 ? (
          <p className="p-6 text-sm text-slate-400">No deliveries match the current filters.</p>
        ) : (
          <ul className="divide-y divide-slate-800">
            {visibleDeliveries.map((item) => {
              const isSelected = selectedId === item.id;
              return (
                <li key={item.id} className="p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-medium text-white">
                          {item.eventType}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_BADGE[item.status]}`}
                        >
                          {item.isPaused ? "PENDING (paused)" : item.status}
                        </span>
                        <span className="text-xs text-slate-400">
                          run {item.runNumber} · {item.attemptCount} attempts
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-400">
                        Endpoint: <span className="text-slate-200">{item.endpointName}</span>
                        {item.lastError ? (
                          <span className="ml-2 text-rose-300">· {item.lastError}</span>
                        ) : null}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => void inspectDelivery(item.id)}
                      className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-slate-500 hover:text-white"
                    >
                      {isSelected ? "Hide attempts" : "Inspect attempts"}
                    </button>
                  </div>

                  {isSelected ? (
                    <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/70 p-4">
                      {loadingDetail ? (
                        <p className="text-xs text-slate-400">Loading attempts...</p>
                      ) : selectedDetail ? (
                        <div className="space-y-3">
                          <div className="flex flex-wrap gap-4 text-xs text-slate-400">
                            <span>
                              Event ID: <code className="text-slate-200">{selectedDetail.eventId}</code>
                            </span>
                            <span>
                              Payload: <code className="text-slate-200">{selectedDetail.payloadSize} B</code>
                            </span>
                            <span>
                              Replays: <code className="text-slate-200">{selectedDetail.replayCount}</code>
                            </span>
                          </div>

                          <div className="flex flex-wrap items-end gap-3">
                            <div>
                              <label className="block text-xs font-medium text-slate-400">
                                Attempt status
                              </label>
                              <select
                                value={attemptStatusFilter}
                                onChange={(e) => setAttemptStatusFilter(e.target.value)}
                                className="mt-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100"
                              >
                                <option value="">All statuses</option>
                                <option value="PENDING">PENDING</option>
                                <option value="SUCCEEDED">SUCCEEDED</option>
                                <option value="FAILED">FAILED</option>
                              </select>
                            </div>
                            <div>
                              <label className="block text-xs font-medium text-slate-400">Run</label>
                              <input
                                type="number"
                                min={1}
                                value={attemptRunFilter}
                                onChange={(e) => setAttemptRunFilter(e.target.value)}
                                placeholder="Any"
                                className="mt-1 w-24 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-600"
                              />
                            </div>
                            {!readOnly ? (
                              <button
                                type="button"
                                disabled={loadingAttempts}
                                onClick={() => void applyAttemptFilters()}
                                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-sky-400 hover:text-white disabled:opacity-50"
                              >
                                {loadingAttempts ? "Filtering..." : "Filter attempts"}
                              </button>
                            ) : null}
                          </div>

                          {attemptsError ? (
                            <p className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-2 text-xs text-rose-200">
                              {attemptsError}
                            </p>
                          ) : null}

                          {visibleAttempts.length === 0 ? (
                            <p className="text-xs text-slate-500">
                              {attempts.length === 0
                                ? "No delivery attempts recorded yet."
                                : "No delivery attempts match the current filters."}
                            </p>
                          ) : (
                            <div className="overflow-x-auto">
                              <table className="w-full text-left text-xs">
                                <thead className="border-b border-slate-800 text-slate-400">
                                  <tr>
                                    <th className="py-2 pr-3">Run</th>
                                    <th className="py-2 pr-3">Attempt</th>
                                    <th className="py-2 pr-3">Status</th>
                                    <th className="py-2 pr-3">HTTP</th>
                                    <th className="py-2 pr-3">Latency</th>
                                    <th className="py-2">Detail</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-800/70 text-slate-300">
                                  {visibleAttempts.map((a) => (
                                    <tr key={a.id}>
                                      <td className="py-2 pr-3 font-mono">{a.runNumber}</td>
                                      <td className="py-2 pr-3 font-mono">#{a.attemptNumber}</td>
                                      <td className="py-2 pr-3">{a.status}</td>
                                      <td className="py-2 pr-3 font-mono">
                                        {a.responseStatus ?? "—"}
                                      </td>
                                      <td className="py-2 pr-3 font-mono">
                                        {a.latencyMs !== null ? `${a.latencyMs} ms` : "—"}
                                      </td>
                                      <td className="py-2 text-slate-400">
                                        {a.failureReason ?? "OK"}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}

                          {!readOnly && attemptsNextCursor ? (
                            <button
                              type="button"
                              disabled={loadingAttempts}
                              onClick={() => void loadMoreAttempts()}
                              className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-slate-500 hover:text-white disabled:opacity-50"
                            >
                              {loadingAttempts ? "Loading..." : "Load more attempts"}
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {!readOnly && nextCursor ? (
        <div className="flex justify-center">
          <button
            type="button"
            disabled={loadingMore}
            onClick={() => void loadMoreDeliveries()}
            className="rounded-lg border border-slate-700 px-4 py-2 text-sm font-medium text-slate-200 transition hover:border-slate-500 hover:text-white disabled:opacity-50"
          >
            {loadingMore ? "Loading..." : "Load more deliveries"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
