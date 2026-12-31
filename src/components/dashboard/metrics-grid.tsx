import type { ComponentType, ReactNode } from "react";
import {
  ActivityIcon,
  CheckCircleIcon,
  ClockIcon,
  DeliveriesIcon,
  EndpointIcon,
  LayersIcon,
  XCircleIcon,
  type IconProps,
} from "@/components/ui/icons";
import { Card } from "@/components/ui/primitives";
import {
  deltaTone,
  formatInteger,
  formatLatencyMs,
  formatPercent,
  formatSignedMs,
  formatSignedPercent,
  formatSignedPoints,
  type DeltaTone,
} from "@/lib/observability/overview-format";
import type { OverviewSummaryDto } from "@/lib/observability/overview";

interface MetricCardProps {
  label: string;
  value: string;
  detail: ReactNode;
  delta?: string | null;
  tone?: DeltaTone;
  icon: ComponentType<IconProps>;
}

const deltaToneClass: Record<DeltaTone, string> = {
  positive: "text-success",
  negative: "text-danger",
  neutral: "text-muted",
  none: "text-muted",
};

function MetricCard({ label, value, detail, delta, tone = "none", icon: Icon }: MetricCardProps) {
  return (
    <Card className="p-5">
      <div className="flex items-start justify-between gap-3">
        <p className="text-[13px] font-medium text-muted">{label}</p>
        <Icon className="h-[18px] w-[18px] shrink-0 text-accent-strong" />
      </div>
      <p className="mt-3 text-[28px] leading-none font-semibold tracking-tight text-foreground">
        {value}
      </p>
      <div className="mt-4 flex min-h-5 items-center justify-between gap-2 text-xs">
        <span className="truncate text-muted">{detail}</span>
        {delta ? (
          <span
            className={`shrink-0 font-semibold ${deltaToneClass[tone]}`}
            title="Compared with the previous 24h window"
          >
            {delta}
          </span>
        ) : null}
      </div>
    </Card>
  );
}

export function MetricsGrid({
  summary,
  queueDepth,
}: {
  summary: OverviewSummaryDto;
  queueDepth: number;
}) {
  const primaryCards: MetricCardProps[] = [
    {
      label: "Total deliveries (24h)",
      value: formatInteger(summary.totalDeliveries),
      detail: "Created in window",
      delta: formatSignedPercent(summary.deltas.totalPercent),
      tone: deltaTone(summary.deltas.totalPercent),
      icon: DeliveriesIcon,
    },
    {
      label: "Successful deliveries (24h)",
      value: formatInteger(summary.succeededDeliveries),
      detail: "2xx HTTP responses",
      delta: formatSignedPercent(summary.deltas.succeededPercent),
      tone: deltaTone(summary.deltas.succeededPercent),
      icon: CheckCircleIcon,
    },
    {
      label: "Failed deliveries (24h)",
      value: formatInteger(summary.failedDeliveries),
      detail: "Dead-lettered",
      delta: formatSignedPercent(summary.deltas.failedPercent),
      tone: deltaTone(summary.deltas.failedPercent, true),
      icon: XCircleIcon,
    },
    {
      label: "Success rate (24h)",
      value: formatPercent(summary.successRate),
      detail: "Of completed deliveries",
      delta: formatSignedPoints(summary.deltas.successRatePoints),
      tone: deltaTone(summary.deltas.successRatePoints),
      icon: ActivityIcon,
    },
  ];

  const secondaryCards: MetricCardProps[] = [
    {
      label: "P95 delivery latency (24h)",
      value: formatLatencyMs(summary.p95LatencyMs),
      detail: "Across delivery attempts",
      delta: formatSignedMs(summary.deltas.p95LatencyMs),
      tone: deltaTone(summary.deltas.p95LatencyMs, true),
      icon: ClockIcon,
    },
    {
      label: "Queue depth",
      value: formatInteger(queueDepth),
      detail: "Pending on active endpoints",
      icon: LayersIcon,
    },
    {
      label: "Active endpoints",
      value: `${formatInteger(summary.activeEndpoints)} / ${formatInteger(summary.totalEndpoints)}`,
      detail: `${formatInteger(summary.disabledEndpoints)} disabled`,
      icon: EndpointIcon,
    },
  ];

  return (
    <div className="space-y-4">
      <section aria-label="Delivery summary" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {primaryCards.map((card) => (
          <MetricCard key={card.label} {...card} />
        ))}
      </section>
      <section aria-label="Queue and endpoint summary" className="grid gap-4 md:grid-cols-3">
        {secondaryCards.map((card) => (
          <MetricCard key={card.label} {...card} />
        ))}
      </section>
    </div>
  );
}
