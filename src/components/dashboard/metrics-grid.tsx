import type { TenantMetricsDto } from "@/lib/observability/service";

export interface MetricsGridProps {
  metrics: TenantMetricsDto;
  activeEndpoints?: number;
  totalEndpoints?: number;
}

export function MetricsGrid({
  metrics,
  activeEndpoints,
  totalEndpoints,
}: MetricsGridProps) {
  const totalDeliveries =
    metrics.succeededCount +
    metrics.deadLetterCount +
    metrics.queueDepth +
    metrics.pausedCount;

  const successRateDisplay =
    metrics.successRate === null
      ? "—"
      : `${(metrics.successRate * 100).toFixed(2)}%`;

  const p95Display =
    metrics.p95LatencyMs === null ? "—" : `${metrics.p95LatencyMs}ms`;

  const topCards = [
    {
      label: "Total Deliveries",
      value: totalDeliveries.toLocaleString(),
      meta: `${metrics.queueDepth + metrics.pausedCount} pending`,
      metaTone: "text-slate-400",
    },
    {
      label: "Successful Deliveries",
      value: metrics.succeededCount.toLocaleString(),
      meta: "2xx HTTP",
      metaTone: "text-emerald-400",
    },
    {
      label: "Dead-Lettered",
      value: metrics.deadLetterCount.toLocaleString(),
      meta: `${metrics.openDeadLetterCount} open`,
      metaTone: metrics.openDeadLetterCount > 0 ? "text-rose-400" : "text-slate-400",
    },
    {
      label: "Success Rate",
      value: successRateDisplay,
      meta: metrics.successRate !== null ? "completed runs" : "no completed runs",
      metaTone: "text-emerald-400",
    },
  ];

  const bottomCards = [
    {
      label: "P95 Delivery Latency",
      value: p95Display,
      meta: "recorded attempts",
      metaTone: "text-slate-400",
    },
    {
      label: "Active Queue Depth",
      value: metrics.queueDepth.toLocaleString(),
      meta: `${metrics.pausedCount} paused`,
      metaTone: "text-slate-400",
    },
    typeof activeEndpoints === "number" && typeof totalEndpoints === "number"
      ? {
          label: "Active Endpoints",
          value: `${activeEndpoints} / ${totalEndpoints}`,
          meta: `${totalEndpoints - activeEndpoints} disabled`,
          metaTone: "text-slate-400",
        }
      : {
          label: "Open Dead Letters",
          value: metrics.openDeadLetterCount.toLocaleString(),
          meta: "awaiting replay",
          metaTone: metrics.openDeadLetterCount > 0 ? "text-rose-400" : "text-slate-400",
        },
  ];

  return (
    <div className="space-y-4">
      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {topCards.map((card) => (
          <div
            key={card.label}
            className="rounded-xl border border-slate-800/90 bg-[#0f1624] p-5"
          >
            <p className="text-xs font-medium text-slate-400">{card.label}</p>
            <div className="mt-3 flex items-baseline justify-between gap-2">
              <p className="font-mono text-2xl font-semibold tracking-tight text-white tabular-nums">
                {card.value}
              </p>
              <span className={`font-mono text-xs ${card.metaTone}`}>
                {card.meta}
              </span>
            </div>
          </div>
        ))}
      </section>

      <section className="grid gap-4 sm:grid-cols-3">
        {bottomCards.map((card) => (
          <div
            key={card.label}
            className="rounded-xl border border-slate-800/90 bg-[#0f1624] p-5"
          >
            <p className="text-xs font-medium text-slate-400">{card.label}</p>
            <div className="mt-3 flex items-baseline justify-between gap-2">
              <p className="font-mono text-2xl font-semibold tracking-tight text-white tabular-nums">
                {card.value}
              </p>
              <span className={`font-mono text-xs ${card.metaTone}`}>
                {card.meta}
              </span>
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}
