import type { TenantMetricsDto } from "@/lib/observability/service";

export function MetricsGrid({ metrics }: { metrics: TenantMetricsDto }) {
  const successRateDisplay =
    metrics.successRate === null
      ? "—"
      : `${(metrics.successRate * 100).toFixed(1)}%`;

  const p95Display =
    metrics.p95LatencyMs === null ? "—" : `${metrics.p95LatencyMs} ms`;

  const cards = [
    {
      label: "Success rate",
      value: successRateDisplay,
      detail: `${metrics.succeededCount} succeeded · ${metrics.deadLetterCount} dead-lettered`,
    },
    {
      label: "p95 latency",
      value: p95Display,
      detail: "Across recorded delivery attempts",
    },
    {
      label: "Queue depth",
      value: metrics.queueDepth,
      detail: "Pending on active endpoints",
    },
    {
      label: "Paused deliveries",
      value: metrics.pausedCount,
      detail: "Pending on disabled endpoints",
    },
    {
      label: "Open dead letters",
      value: metrics.openDeadLetterCount,
      detail: "Awaiting manual replay",
    },
  ];

  return (
    <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
      {cards.map((card) => (
        <div
          key={card.label}
          className="rounded-2xl border border-slate-700/70 bg-slate-900/60 p-5"
        >
          <p className="text-xs font-semibold tracking-[0.16em] text-slate-400 uppercase">
            {card.label}
          </p>
          <p className="mt-3 text-2xl font-semibold text-white">{card.value}</p>
          <p className="mt-1 text-xs text-slate-400">{card.detail}</p>
        </div>
      ))}
    </section>
  );
}
