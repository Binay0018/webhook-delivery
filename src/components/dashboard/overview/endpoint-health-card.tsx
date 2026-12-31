import Link from "next/link";
import { Card, EmptyState } from "@/components/ui/primitives";
import { formatPercent } from "@/lib/observability/overview-format";
import type { EndpointHealthDto } from "@/lib/observability/overview";

function rateClass(rate: number | null): string {
  if (rate === null) return "text-muted";
  if (rate >= 0.99) return "text-success";
  if (rate >= 0.9) return "text-warning";
  return "text-danger";
}

export function EndpointHealthCard({
  endpoints,
  href,
}: {
  endpoints: EndpointHealthDto[];
  href?: string;
}) {
  return (
    <Card className="flex h-full flex-col p-5 sm:p-6">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-[15px] font-semibold text-foreground">Endpoint health</h2>
        {href ? (
          <Link href={href} className="text-xs font-medium text-muted-strong transition hover:text-foreground">
            View all
          </Link>
        ) : null}
      </div>
      <p className="mt-1 text-xs text-muted">Completed deliveries created in the 24h window</p>

      {endpoints.length === 0 ? (
        <div className="mt-5 flex flex-1 items-center">
          <EmptyState
            title="No endpoints yet"
            description="Create an endpoint to start receiving signed webhook deliveries."
          />
        </div>
      ) : (
        <ul className="mt-4 flex-1 divide-y divide-line">
          {endpoints.map((endpoint) => (
            <li key={endpoint.id} className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground">{endpoint.name}</p>
                <p className="mt-0.5 truncate font-mono text-[11px] text-muted" title={endpoint.url}>
                  {endpoint.url}
                </p>
              </div>
              <span
                className={`shrink-0 text-xs font-semibold tabular-nums ${rateClass(endpoint.successRate)}`}
                title={`${endpoint.succeeded} succeeded, ${endpoint.failed} failed in the last 24h`}
              >
                {endpoint.successRate === null ? "No data" : formatPercent(endpoint.successRate, 2)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
