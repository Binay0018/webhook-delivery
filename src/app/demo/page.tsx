import Link from "next/link";
import { DeadLettersManager } from "@/components/dashboard/dead-letters-manager";
import { DeliveriesViewer } from "@/components/dashboard/deliveries-viewer";
import { MetricsGrid } from "@/components/dashboard/metrics-grid";
import { getPrisma } from "@/lib/db";
import { listOpenDeadLetters } from "@/lib/dead-letters/service";
import { DEMO_USER_ID } from "@/lib/demo-seed";
import { listEndpoints } from "@/lib/endpoints/service";
import {
  getTenantDeliveryDetail,
  getTenantMetrics,
  listTenantDeliveriesPage,
  type DeliveryDetailDto,
} from "@/lib/observability/service";

export const dynamic = "force-dynamic";

export default async function DemoDashboardPage() {
  const prisma = getPrisma();

  const [metrics, deliveriesPage, endpoints, deadLetters] = await Promise.all([
    getTenantMetrics(prisma, DEMO_USER_ID),
    listTenantDeliveriesPage(prisma, DEMO_USER_ID, { limit: 50 }),
    listEndpoints(prisma, DEMO_USER_ID),
    listOpenDeadLetters(prisma, DEMO_USER_ID),
  ]);
  const deliveries = deliveriesPage.deliveries;

  const detailEntries = await Promise.all(
    deliveries.map(async (item) => {
      const detail = await getTenantDeliveryDetail(prisma, DEMO_USER_ID, item.id);
      return [item.id, detail] as const;
    }),
  );
  const preloadedDetails: Record<string, DeliveryDetailDto> =
    Object.fromEntries(detailEntries);

  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-800/80 bg-slate-950/50 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-6 py-4">
          <div className="flex items-center gap-4">
            <Link href="/" className="text-sm font-semibold tracking-tight text-white">
              Webhook Delivery
            </Link>
            <span className="rounded-full border border-amber-300/40 bg-amber-300/10 px-2.5 py-0.5 text-xs font-medium text-amber-200">
              Read-only Demo
            </span>
          </div>
          <Link
            href="/sign-in"
            className="rounded-lg bg-sky-400 px-3 py-1.5 text-xs font-semibold text-slate-950 transition hover:bg-sky-300"
          >
            Sign in for your own workspace
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-10 px-6 py-10">
        <div className="rounded-xl border border-amber-300/40 bg-amber-300/10 p-4 text-sm text-amber-100">
          You are viewing seeded read-only demo data (<code className="font-mono">demo-user</code>).
          Mutations and dead-letter replays are disabled in demo mode.
        </div>

        <section className="space-y-4">
          <h1 className="text-2xl font-semibold tracking-tight text-white">
            Demo Metrics &amp; Queue Health
          </h1>
          <MetricsGrid metrics={metrics} />
        </section>

        <section className="space-y-4">
          <h2 className="text-xl font-semibold text-white">Deliveries &amp; Attempts</h2>
          <DeliveriesViewer
            initialDeliveries={deliveries}
            initialNextCursor={deliveriesPage.nextCursor}
            endpoints={endpoints.map((ep) => ({ id: ep.id, name: ep.name }))}
            readOnly
            preloadedDetails={preloadedDetails}
          />
        </section>

        <section className="space-y-4">
          <h2 className="text-xl font-semibold text-white">Open Dead Letters</h2>
          <DeadLettersManager initialDeadLetters={deadLetters} readOnly />
        </section>
      </main>
    </div>
  );
}
