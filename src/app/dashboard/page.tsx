import Link from "next/link";
import {
  AttemptStatus,
  DeliveryStatus,
  EndpointStatus,
} from "@/generated/prisma/client";
import { MetricsGrid } from "@/components/dashboard/metrics-grid";
import {
  OverviewCharts,
  type VolumeBucket,
} from "@/components/dashboard/overview-charts";
import { requireDashboardUser } from "@/lib/auth-session";
import { listOpenDeadLetters } from "@/lib/dead-letters/service";
import { getPrisma } from "@/lib/db";
import { listEndpoints } from "@/lib/endpoints/service";
import { formatDateTime } from "@/lib/format";
import {
  getTenantMetrics,
  listTenantDeliveries,
} from "@/lib/observability/service";

export const dynamic = "force-dynamic";

function buildVolumeBuckets(
  attempts: Array<{ startedAt: Date; status: AttemptStatus }>,
): { buckets: VolumeBucket[]; succeeded: number; failed: number } {
  let succeeded = 0;
  let failed = 0;
  const map = new Map<string, VolumeBucket>();

  for (const attempt of attempts) {
    if (attempt.status === AttemptStatus.SUCCEEDED) succeeded += 1;
    if (attempt.status === AttemptStatus.FAILED) failed += 1;

    const hour = attempt.startedAt.getUTCHours().toString().padStart(2, "0");
    const label = `${hour}:00`;
    const current = map.get(label) ?? { label, total: 0, succeeded: 0, failed: 0 };
    current.total += 1;
    if (attempt.status === AttemptStatus.SUCCEEDED) current.succeeded += 1;
    if (attempt.status === AttemptStatus.FAILED) current.failed += 1;
    map.set(label, current);
  }

  return {
    buckets: Array.from(map.values()).slice(-6),
    succeeded,
    failed,
  };
}

const DELIVERY_STATUS_PILL: Record<DeliveryStatus, string> = {
  SUCCEEDED: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  PENDING: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  DEAD_LETTER: "bg-rose-500/15 text-rose-300 border-rose-500/30",
};

const ENDPOINT_STATUS_TONE: Record<EndpointStatus, string> = {
  ACTIVE: "text-emerald-400",
  DISABLED: "text-amber-300",
  AUTO_DISABLED: "text-rose-400",
};

export default async function DashboardPage() {
  const user = await requireDashboardUser();
  const prisma = getPrisma();

  const [
    endpointCount,
    activeEndpointCount,
    activeApiKeyCount,
    recentEndpoints,
    metrics,
    recentDeliveries,
    openDeadLetters,
    recentAttempts,
  ] = await Promise.all([
    prisma.endpoint.count({ where: { userId: user.id } }),
    prisma.endpoint.count({
      where: { userId: user.id, status: EndpointStatus.ACTIVE },
    }),
    prisma.apiKey.count({ where: { userId: user.id, revokedAt: null } }),
    listEndpoints(prisma, user.id),
    getTenantMetrics(prisma, user.id),
    listTenantDeliveries(prisma, user.id, { limit: 6 }),
    listOpenDeadLetters(prisma, user.id),
    prisma.deliveryAttempt.findMany({
      where: { delivery: { event: { userId: user.id } } },
      orderBy: { startedAt: "asc" },
      take: 200,
      select: { startedAt: true, status: true },
    }),
  ]);

  const volume = buildVolumeBuckets(recentAttempts);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">
            Delivery Overview
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Real-time webhook throughput, retry health, and outbox telemetry.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-2 rounded-lg border border-slate-800 bg-[#0f1624] px-3 py-1.5 text-xs font-medium text-slate-300">
            <span className="h-2 w-2 rounded-full bg-emerald-400" />
            Outbox &amp; Postgres Operational
          </span>
          <Link
            href="/dashboard/endpoints"
            className="rounded-lg bg-indigo-500 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-indigo-400"
          >
            + Add Endpoint
          </Link>
        </div>
      </div>

      {user.isDemo ? (
        <div className="rounded-xl border border-amber-400/30 bg-amber-400/10 p-4 text-sm text-amber-100">
          This demo account is read-only. Creating, editing, disabling, rotating, and
          revoking are disabled.
        </div>
      ) : null}

      <MetricsGrid
        metrics={metrics}
        activeEndpoints={activeEndpointCount}
        totalEndpoints={endpointCount}
      />

      <OverviewCharts
        buckets={volume.buckets}
        totalSucceededAttempts={volume.succeeded}
        totalFailedAttempts={volume.failed}
      />

      {/* 3-Column Operational Row */}
      <section className="grid gap-4 lg:grid-cols-3">
        {/* Endpoint Health */}
        <div className="rounded-xl border border-slate-800/90 bg-[#0f1624] p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">Endpoint Health</h2>
            <Link
              href="/dashboard/endpoints"
              className="text-xs font-medium text-slate-400 hover:text-white"
            >
              View all
            </Link>
          </div>

          {recentEndpoints.length === 0 ? (
            <p className="mt-5 text-xs text-slate-500">
              No endpoints configured yet.
            </p>
          ) : (
            <ul className="mt-4 divide-y divide-slate-800/70">
              {recentEndpoints.slice(0, 4).map((ep) => (
                <li
                  key={ep.id}
                  className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0">
                    <p className="truncate text-xs font-medium text-slate-200">
                      {ep.name}
                    </p>
                    <p className="truncate font-mono text-[11px] text-slate-500">
                      {ep.url}
                    </p>
                  </div>
                  <span
                    className={`shrink-0 font-mono text-[11px] font-medium ${ENDPOINT_STATUS_TONE[ep.status]}`}
                  >
                    {ep.status}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Queue Status */}
        <div className="rounded-xl border border-slate-800/90 bg-[#0f1624] p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">Queue Status</h2>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
              Healthy
            </span>
          </div>

          <dl className="mt-4 divide-y divide-slate-800/70 text-xs">
            <div className="flex items-center justify-between py-2.5 first:pt-0">
              <dt className="text-slate-400">Active Queue Depth</dt>
              <dd className="font-mono font-medium text-white">
                {metrics.queueDepth} pending
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-slate-400">Paused Deliveries</dt>
              <dd className="font-mono font-medium text-amber-300">
                {metrics.pausedCount} paused
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5">
              <dt className="text-slate-400">Active API Keys</dt>
              <dd className="font-mono font-medium text-slate-200">
                {activeApiKeyCount}
              </dd>
            </div>
            <div className="flex items-center justify-between py-2.5 last:pb-0">
              <dt className="text-slate-400">Dead Letter Queue</dt>
              <dd
                className={`font-mono font-medium ${
                  metrics.openDeadLetterCount > 0 ? "text-rose-400" : "text-slate-200"
                }`}
              >
                {metrics.openDeadLetterCount} awaiting replay
              </dd>
            </div>
          </dl>
        </div>

        {/* Recent Failed Deliveries */}
        <div className="rounded-xl border border-slate-800/90 bg-[#0f1624] p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">
              Recent Failed Deliveries
            </h2>
            <Link
              href="/dashboard/dead-letters"
              className="text-xs font-medium text-slate-400 hover:text-white"
            >
              Open DLQ
            </Link>
          </div>

          {openDeadLetters.length === 0 ? (
            <p className="mt-5 text-xs text-slate-500">
              No open dead letters. All active deliveries are healthy.
            </p>
          ) : (
            <ul className="mt-4 divide-y divide-slate-800/70">
              {openDeadLetters.slice(0, 4).map((dl) => (
                <li
                  key={dl.id}
                  className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0">
                    <p className="truncate font-mono text-xs text-slate-200">
                      {dl.eventId.slice(0, 14)}…
                    </p>
                    <p className="truncate text-[11px] text-slate-500">
                      {dl.eventType} · {dl.endpointName}
                    </p>
                  </div>
                  <span className="shrink-0 font-mono text-xs font-medium text-rose-400">
                    {dl.lastResponseStatus ?? dl.reason ?? "ERR"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* Recent Delivery Activity Table */}
      <section className="rounded-xl border border-slate-800/90 bg-[#0f1624]">
        <div className="flex items-center justify-between border-b border-slate-800/80 px-5 py-4">
          <h2 className="text-sm font-semibold text-white">Recent Delivery Activity</h2>
          <Link
            href="/dashboard/deliveries"
            className="text-xs font-medium text-slate-400 hover:text-white"
          >
            View all deliveries
          </Link>
        </div>

        {recentDeliveries.length === 0 ? (
          <p className="p-6 text-xs text-slate-500">
            No deliveries yet. Send an event to <code className="font-mono">POST /api/events</code> to start delivering.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800/80 text-[11px] font-medium text-slate-400">
                <tr>
                  <th className="px-5 py-3">Event ID</th>
                  <th className="px-4 py-3">Event Type</th>
                  <th className="px-4 py-3">Endpoint</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Attempt</th>
                  <th className="px-4 py-3">HTTP</th>
                  <th className="px-4 py-3">Latency</th>
                  <th className="px-5 py-3 text-right">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {recentDeliveries.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-800/20">
                    <td className="px-5 py-3 font-mono text-slate-300">
                      {item.eventId.slice(0, 14)}…
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-200">
                      {item.eventType}
                    </td>
                    <td className="px-4 py-3 text-slate-300">{item.endpointName}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${DELIVERY_STATUS_PILL[item.status]}`}
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-current" />
                        {item.isPaused ? "Paused" : item.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-400">
                      {item.attemptCount}
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-300">
                      {item.latestAttempt?.responseStatus ?? "—"}
                    </td>
                    <td className="px-4 py-3 font-mono text-slate-400">
                      {item.latestAttempt?.latencyMs !== null &&
                      item.latestAttempt?.latencyMs !== undefined
                        ? `${item.latestAttempt.latencyMs}ms`
                        : "—"}
                    </td>
                    <td className="px-5 py-3 text-right font-mono text-slate-500">
                      {formatDateTime(item.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
