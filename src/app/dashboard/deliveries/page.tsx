import { DeliveriesViewer } from "@/components/dashboard/deliveries-viewer";
import { PageHeader } from "@/components/ui/primitives";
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
      <PageHeader
        eyebrow="Observability"
        title="Deliveries & Attempts"
        description="Filter deliveries by status, endpoint, or event type and inspect per-attempt HTTP statuses, latencies, and failure reasons."
      />

      <DeliveriesViewer
        initialDeliveries={deliveriesPage.deliveries}
        initialNextCursor={deliveriesPage.nextCursor}
        endpoints={endpoints.map((ep) => ({ id: ep.id, name: ep.name }))}
        readOnly={user.isDemo}
      />
    </div>
  );
}
