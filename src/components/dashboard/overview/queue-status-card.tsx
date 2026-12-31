import { Badge, Card } from "@/components/ui/primitives";
import { formatInteger } from "@/lib/observability/overview-format";
import type { TenantMetricsDto } from "@/lib/observability/service";

export function QueueStatusCard({
  metrics,
  maxAttempts,
}: {
  metrics: TenantMetricsDto;
  maxAttempts: number;
}) {
  const rows = [
    {
      label: "Pending deliveries",
      value: formatInteger(metrics.queueDepth),
      valueClass: "text-foreground",
    },
    {
      label: "Paused deliveries",
      value: formatInteger(metrics.pausedCount),
      valueClass: metrics.pausedCount > 0 ? "text-warning" : "text-foreground",
    },
    {
      label: "Retry policy",
      value: `Exp. backoff (max ${maxAttempts})`,
      valueClass: "text-muted-strong",
    },
    {
      label: "Open dead letters",
      value: `${formatInteger(metrics.openDeadLetterCount)} awaiting replay`,
      valueClass: metrics.openDeadLetterCount > 0 ? "text-danger" : "text-success",
    },
  ];

  return (
    <Card className="flex h-full flex-col p-5 sm:p-6">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-[15px] font-semibold text-foreground">Queue status</h2>
        <Badge tone="neutral">PostgreSQL state</Badge>
      </div>
      <dl className="mt-4 flex flex-1 flex-col justify-between divide-y divide-line">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
            <dt className="text-[13px] text-muted">{row.label}</dt>
            <dd className={`text-right text-[13px] font-semibold ${row.valueClass}`}>{row.value}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
