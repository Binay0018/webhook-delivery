import { EndpointsManager } from "@/components/dashboard/endpoints-manager";
import { PageHeader } from "@/components/ui/primitives";
import { requireDashboardUser } from "@/lib/auth-session";
import { getPrisma } from "@/lib/db";
import { listEndpoints } from "@/lib/endpoints/service";

export const dynamic = "force-dynamic";

export default async function EndpointsPage() {
  const user = await requireDashboardUser();
  const endpoints = await listEndpoints(getPrisma(), user.id);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Delivery targets"
        title="Endpoints"
        description="Add HTTPS destinations, rotate signing secrets with an overlap window, and pause or resume delivery. Disabling never deletes pending deliveries."
      />
      <EndpointsManager initialEndpoints={endpoints} />
    </div>
  );
}
