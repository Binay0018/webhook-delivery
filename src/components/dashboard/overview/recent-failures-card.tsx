import Link from "next/link";
import { Card, EmptyState } from "@/components/ui/primitives";
import { failureLabel } from "@/lib/observability/overview-format";
import type { DeliveryListItemDto } from "@/lib/observability/service";

export function RecentFailuresCard({
  deliveries,
  href,
}: {
  deliveries: DeliveryListItemDto[];
  href?: string;
}) {
  return (
    <Card className="flex h-full flex-col p-5 sm:p-6">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-[15px] font-semibold text-foreground">Recent failed deliveries</h2>
        {href ? (
          <Link href={href} className="text-xs font-medium text-muted-strong transition hover:text-foreground">
            Open DLQ
          </Link>
        ) : null}
      </div>

      {deliveries.length === 0 ? (
        <div className="mt-5 flex flex-1 items-center">
          <EmptyState
            title="No failed deliveries"
            description="Deliveries that exhaust retries and enter the dead-letter queue appear here."
          />
        </div>
      ) : (
        <ul className="mt-4 flex-1 divide-y divide-line">
          {deliveries.map((delivery) => {
            const code = failureLabel(delivery.latestAttempt);
            return (
              <li key={delivery.id} className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0">
                  <p className="truncate font-mono text-xs font-medium text-foreground" title={delivery.eventId}>
                    {delivery.eventId}
                  </p>
                  <p className="mt-1 truncate text-xs text-muted">
                    {delivery.eventType} · {delivery.endpointName}
                  </p>
                </div>
                <span className="shrink-0 font-mono text-xs font-semibold text-danger">{code}</span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
