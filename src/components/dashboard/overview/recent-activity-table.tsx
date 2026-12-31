import Link from "next/link";
import { Badge, Card, EmptyState } from "@/components/ui/primitives";
import {
  deliveryStatusLabel,
  formatLatencyMs,
  formatRelativeTime,
} from "@/lib/observability/overview-format";
import type { DeliveryListItemDto } from "@/lib/observability/service";

const HTTP_CLASS: Record<string, string> = {
  success: "text-success",
  danger: "text-danger",
  neutral: "text-muted",
};

function httpClass(status: number | null | undefined): string {
  if (status === null || status === undefined) return HTTP_CLASS.neutral!;
  if (status >= 200 && status < 300) return HTTP_CLASS.success!;
  return HTTP_CLASS.danger!;
}

export function RecentActivityTable({
  deliveries,
  nowIso,
  maxAttempts,
  href,
}: {
  deliveries: DeliveryListItemDto[];
  nowIso: string;
  maxAttempts: number;
  href?: string;
}) {
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center justify-between gap-3 px-5 py-5 sm:px-6">
        <div>
          <h2 className="text-[15px] font-semibold text-foreground">Recent delivery activity</h2>
          <p className="mt-1 text-xs text-muted">Latest deliveries across all endpoints</p>
        </div>
        {href ? (
          <Link href={href} className="text-xs font-medium text-muted-strong transition hover:text-foreground">
            View all deliveries
          </Link>
        ) : null}
      </div>

      {deliveries.length === 0 ? (
        <div className="px-5 pb-6 sm:px-6">
          <EmptyState
            title="No deliveries yet"
            description="Send an event with POST /api/events to see delivery activity here."
          />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] text-left text-xs">
            <thead className="border-y border-line bg-panel-muted/60 text-[11px] font-medium tracking-wide text-muted uppercase">
              <tr>
                <th className="px-5 py-3 font-medium sm:px-6">Event ID</th>
                <th className="px-4 py-3 font-medium">Event type</th>
                <th className="px-4 py-3 font-medium">Endpoint</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Attempt</th>
                <th className="px-4 py-3 font-medium">HTTP</th>
                <th className="px-4 py-3 font-medium">Latency</th>
                <th className="px-5 py-3 font-medium sm:px-6">Timestamp</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {deliveries.map((delivery) => {
                const status = deliveryStatusLabel(delivery);
                const http = delivery.latestAttempt?.responseStatus ?? null;
                return (
                  <tr key={delivery.id} className="transition hover:bg-panel-raised/40">
                    <td className="max-w-[170px] truncate px-5 py-4 font-mono text-foreground sm:px-6" title={delivery.eventId}>
                      {delivery.eventId}
                    </td>
                    <td className="px-4 py-4 font-mono text-foreground">{delivery.eventType}</td>
                    <td className="px-4 py-4 text-muted-strong">{delivery.endpointName}</td>
                    <td className="px-4 py-4">
                      <Badge tone={status.tone}>
                        <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
                        {status.label}
                      </Badge>
                    </td>
                    <td className="px-4 py-4 font-mono text-muted-strong">
                      {`${delivery.attemptCount} / ${maxAttempts}`}
                    </td>
                    <td className={`px-4 py-4 font-mono font-semibold ${httpClass(http)}`}>
                      {http ?? "—"}
                    </td>
                    <td className="px-4 py-4 font-mono text-muted-strong">
                      {formatLatencyMs(delivery.latestAttempt?.latencyMs ?? null)}
                    </td>
                    <td className="px-5 py-4 whitespace-nowrap text-muted sm:px-6">
                      {formatRelativeTime(delivery.createdAt, nowIso)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
