import packageJson from "../../../package.json";
import { DeadLettersManager } from "@/components/dashboard/dead-letters-manager";
import { DeliveriesViewer } from "@/components/dashboard/deliveries-viewer";
import { OverviewView } from "@/components/dashboard/overview/overview-view";
import { DashboardShell } from "@/components/shell/dashboard-shell";
import { Notice, PageHeader } from "@/components/ui/primitives";
import { getPrisma } from "@/lib/db";
import { listOpenDeadLetters } from "@/lib/dead-letters/service";
import { DEMO_USER_ID } from "@/lib/demo-seed";
import { listEndpoints } from "@/lib/endpoints/service";
import { getServerEnv } from "@/lib/env";
import { formatDateTime } from "@/lib/format";
import {
  getOverviewData,
  getTimeWindowAnchor,
} from "@/lib/observability/overview";
import {
  getTenantDeliveryDetails,
  getTenantMetrics,
  listTenantDeliveries,
  listTenantDeliveriesPage,
} from "@/lib/observability/service";

export const dynamic = "force-dynamic";

export default async function DemoDashboardPage() {
  const prisma = getPrisma();
  const maxAttempts = getServerEnv().DELIVERY_MAX_ATTEMPTS;

  // Old seed data must never look empty. Anchor every demo window to the
  // newest demo delivery instead of the wall clock.
  const anchor = await getTimeWindowAnchor(prisma, DEMO_USER_ID);
  // The overview window is half-open [start, end). Add one millisecond to the
  // anchor so the newest demo delivery itself is included in the anchored window.
  const windowEnd = anchor ? new Date(anchor.getTime() + 1) : new Date();
  const anchorIso = anchor ? anchor.toISOString() : null;

  // Each loader stays bounded or sequential so a small connection pool is not
  // flooded by one page render. Overview queries are capped internally.
  const overview = await getOverviewData(prisma, DEMO_USER_ID, windowEnd);
  const metrics = await getTenantMetrics(prisma, DEMO_USER_ID);
  const recentFailures = await listTenantDeliveries(prisma, DEMO_USER_ID, {
    status: "DEAD_LETTER",
    limit: 4,
  });
  const deliveriesPage = await listTenantDeliveriesPage(prisma, DEMO_USER_ID, {
    limit: 50,
  });
  const deliveries = deliveriesPage.deliveries;
  const endpoints = await listEndpoints(prisma, DEMO_USER_ID);
  const deadLetters = await listOpenDeadLetters(prisma, DEMO_USER_ID);

  // Load all inspect panels for this page in one query instead of N+1.
  const preloadedDetails = await getTenantDeliveryDetails(
    prisma,
    DEMO_USER_ID,
    deliveries.map((item) => item.id),
  );

  return (
    <DashboardShell
      mode="demo"
      user={{ name: "Demo User", email: "demo@example.com" }}
      counts={{ endpoints: endpoints.length, deadLettersOpen: deadLetters.length }}
      version={packageJson.version}
    >
      <div className="space-y-8">
        <Notice tone="warning">
          <strong>Read-only demo.</strong> This page needs no account or session, and
          mutations and dead-letter replays are disabled.{" "}
          {anchorIso
            ? `Time windows are anchored to the newest demo delivery at ${formatDateTime(anchorIso)} instead of the current clock, so seeded data stays visible even when it is old.`
            : "No demo deliveries are available yet; run the demo seed to populate this view."}
        </Notice>

        <section id="overview" className="scroll-mt-24">
          <OverviewView
            data={overview}
            metrics={metrics}
            recentFailures={recentFailures}
            recentActivity={deliveries.slice(0, 5)}
            maxAttempts={maxAttempts}
            windowEndIso={overview.summary.windowEnd}
            links={{
              deadLetters: "#demo-dead-letters",
              deliveries: "#demo-deliveries",
            }}
            windowNote={
              anchorIso
                ? `Demo windows end at the newest demo delivery · ${formatDateTime(anchorIso)}`
                : "Demo windows unavailable until demo deliveries are seeded"
            }
          />
        </section>

        <section id="demo-deliveries" className="scroll-mt-24 space-y-5">
          <PageHeader
            eyebrow="Read-only demo"
            title="Deliveries & Attempts"
            description="Inspect seeded deliveries, attempts, HTTP statuses, and failure reasons. Mutations remain disabled."
          />
          <DeliveriesViewer
            initialDeliveries={deliveries}
            initialNextCursor={deliveriesPage.nextCursor}
            endpoints={endpoints.map((ep) => ({ id: ep.id, name: ep.name }))}
            readOnly
            preloadedDetails={preloadedDetails}
          />
        </section>

        <section id="demo-dead-letters" className="scroll-mt-24 space-y-5">
          <PageHeader
            eyebrow="Read-only demo"
            title="Open Dead Letters"
            description="Seeded deliveries that exhausted retries. Replay is disabled in demo mode."
          />
          <DeadLettersManager initialDeadLetters={deadLetters} readOnly />
        </section>
      </div>
    </DashboardShell>
  );
}
