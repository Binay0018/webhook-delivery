import Link from "next/link";
import { EndpointHealthCard } from "@/components/dashboard/overview/endpoint-health-card";
import { OutcomeChart } from "@/components/dashboard/overview/outcome-chart";
import { QueueStatusCard } from "@/components/dashboard/overview/queue-status-card";
import { RecentActivityTable } from "@/components/dashboard/overview/recent-activity-table";
import { RecentFailuresCard } from "@/components/dashboard/overview/recent-failures-card";
import { VolumeChart } from "@/components/dashboard/overview/volume-chart";
import { MetricsGrid } from "@/components/dashboard/metrics-grid";
import { PlusIcon } from "@/components/ui/icons";
import { buttonClassName } from "@/components/ui/primitives";
import type { OverviewDataDto } from "@/lib/observability/overview";
import type {
  DeliveryListItemDto,
  TenantMetricsDto,
} from "@/lib/observability/service";

export interface OverviewLinks {
  addEndpoint?: string;
  endpoints?: string;
  deadLetters?: string;
  deliveries?: string;
}

export interface OverviewViewProps {
  data: OverviewDataDto;
  metrics: TenantMetricsDto;
  recentFailures: DeliveryListItemDto[];
  recentActivity: DeliveryListItemDto[];
  maxAttempts: number;
  /** The end of the overview window, also used for relative activity times. */
  windowEndIso: string;
  links: OverviewLinks;
  /** Extra context shown under the title (for example, the anchored demo window). */
  windowNote?: string | null;
}

export function OverviewView({
  data,
  metrics,
  recentFailures,
  recentActivity,
  maxAttempts,
  windowEndIso,
  links,
  windowNote,
}: OverviewViewProps) {
  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-[28px]">
            Delivery Overview
          </h1>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-muted">
            Delivery health across your endpoints, retries, and dead-letter recovery.
          </p>
          {windowNote ? (
            <p className="mt-2 text-xs leading-5 text-warning">{windowNote}</p>
          ) : null}
        </div>
        {links.addEndpoint ? (
          <Link href={links.addEndpoint} className={buttonClassName("primary")}>
            <PlusIcon className="h-4 w-4" />
            Add Endpoint
          </Link>
        ) : null}
      </div>

      <MetricsGrid summary={data.summary} queueDepth={metrics.queueDepth} />

      <div className="grid gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <VolumeChart series={data.volume} />
        <OutcomeChart outcomes={data.outcomes} />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <EndpointHealthCard endpoints={data.endpointHealth} href={links.endpoints} />
        <QueueStatusCard metrics={metrics} maxAttempts={maxAttempts} />
        <RecentFailuresCard deliveries={recentFailures} href={links.deadLetters} />
      </div>

      <RecentActivityTable
        deliveries={recentActivity}
        nowIso={windowEndIso}
        maxAttempts={maxAttempts}
        href={links.deliveries}
      />
    </div>
  );
}
