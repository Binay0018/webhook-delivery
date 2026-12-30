import { DeliveriesViewer } from "@/components/dashboard/deliveries-viewer";
import { requireDashboardUser } from "@/lib/auth-session";
import { getPrisma } from "@/lib/db";
import { listEndpoints } from "@/lib/endpoints/service";
import { listTenantDeliveriesPage } from "@/lib/observability/service";

export const dynamic = "force-dynamic";

export default async function DeliveriesPage() {
  const user = await requireDashboardUser();
  const prisma = getPrisma();

  const [deliveriesPage, endpoints] = await Promise.all([
    listTenantDeliveriesPage(prisma, user.id, { limit: 50 }),
    listEndpoints(prisma, user.id),
  ]);

  return (
    <div className="space-y-6">
      <div>
        <p className="text-xs font-semibold tracking-[0.18em] text-indigo-300 uppercase">
          Observability
        </p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight text-white">
          Deliveries &amp; Attempts
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Filter deliveries by status, endpoint, or event type and inspect per-attempt
          HTTP statuses, latencies, and failure reasons.
        </p>
      </div>

      <DeliveriesViewer
        initialDeliveries={deliveriesPage.deliveries}
        initialNextCursor={deliveriesPage.nextCursor}
        endpoints={endpoints.map((ep) => ({ id: ep.id, name: ep.name }))}
        readOnly={user.isDemo}
      />
    </div>
  );
}
