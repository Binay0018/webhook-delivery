import { EndpointsManager } from "@/components/dashboard/endpoints-manager";
import { requireDashboardUser } from "@/lib/auth-session";
import { getPrisma } from "@/lib/db";
import { listEndpoints } from "@/lib/endpoints/service";

export const dynamic = "force-dynamic";

export default async function EndpointsPage() {
  const user = await requireDashboardUser();
  const endpoints = await listEndpoints(getPrisma(), user.id);

  return (
    <div className="space-y-6">
      <div>
        <p className="text-xs font-semibold tracking-[0.18em] text-indigo-300 uppercase">
          Delivery targets
        </p>
        <h1 className="mt-1.5 text-2xl font-semibold tracking-tight text-white">Endpoints</h1>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-400">
          Add HTTPS destinations, rotate signing secrets with an overlap window, and pause
          or resume delivery. Disabling never deletes pending deliveries.
        </p>
      </div>
      <EndpointsManager initialEndpoints={endpoints} />
    </div>
  );
}
