import { OverviewView } from "@/components/dashboard/overview/overview-view";
import { Notice } from "@/components/ui/primitives";
import { requireDashboardUser } from "@/lib/auth-session";
import { getPrisma } from "@/lib/db";
import { getServerEnv } from "@/lib/env";
import { getOverviewData } from "@/lib/observability/overview";
import {
  getTenantMetrics,
  listTenantDeliveries,
  listTenantDeliveriesPage,
} from "@/lib/observability/service";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const user = await requireDashboardUser();
  const prisma = getPrisma();
  const now = new Date();
  const maxAttempts = getServerEnv().DELIVERY_MAX_ATTEMPTS;

  const [overview, metrics, recentFailures, recentPage] = await Promise.all([
    getOverviewData(prisma, user.id, now),
    getTenantMetrics(prisma, user.id),
    listTenantDeliveries(prisma, user.id, { status: "DEAD_LETTER", limit: 4 }),
    listTenantDeliveriesPage(prisma, user.id, { limit: 5 }),
  ]);

  return (
    <div className="space-y-6">
      {user.isDemo ? (
        <Notice tone="warning">
          This demo account is read-only. Creating, editing, disabling, rotating, and
          revoking are disabled.
        </Notice>
      ) : null}

      <OverviewView
        data={overview}
        metrics={metrics}
        recentFailures={recentFailures}
        recentActivity={recentPage.deliveries}
        maxAttempts={maxAttempts}
        windowEndIso={overview.summary.windowEnd}
        links={{
          addEndpoint: user.isDemo ? undefined : "/dashboard/endpoints#add-endpoint",
          endpoints: "/dashboard/endpoints",
          deadLetters: "/dashboard/dead-letters",
          deliveries: "/dashboard/deliveries",
        }}
      />
    </div>
  );
}
