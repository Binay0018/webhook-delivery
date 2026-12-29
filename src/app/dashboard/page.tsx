import Link from "next/link";
import { EndpointStatus } from "@/generated/prisma/client";
import { MetricsGrid } from "@/components/dashboard/metrics-grid";
import { requireDashboardUser } from "@/lib/auth-session";
import { getPrisma } from "@/lib/db";
import { listEndpoints } from "@/lib/endpoints/service";
import { getTenantMetrics } from "@/lib/observability/service";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const user = await requireDashboardUser();
  const prisma = getPrisma();

  const [
    endpointCount,
    activeEndpointCount,
    disabledEndpointCount,
    activeApiKeyCount,
    recentEndpoints,
    metrics,
  ] = await Promise.all([
    prisma.endpoint.count({ where: { userId: user.id } }),
    prisma.endpoint.count({
      where: { userId: user.id, status: EndpointStatus.ACTIVE },
    }),
    prisma.endpoint.count({
      where: {
        userId: user.id,
        status: { in: [EndpointStatus.DISABLED, EndpointStatus.AUTO_DISABLED] },
      },
    }),
    prisma.apiKey.count({ where: { userId: user.id, revokedAt: null } }),
    listEndpoints(prisma, user.id),
    getTenantMetrics(prisma, user.id),
  ]);

  const stats = [
    {
      label: "Endpoints",
      value: endpointCount,
      detail: `${activeEndpointCount} active · ${disabledEndpointCount} paused`,
      href: "/dashboard/endpoints",
    },
    {
      label: "Active API keys",
      value: activeApiKeyCount,
      detail: "SHA-256 hashed, shown once at creation",
      href: "/dashboard/api-keys",
    },
  ];

  return (
    <div className="space-y-8">
      <div>
        <p className="text-xs font-semibold tracking-[0.18em] text-sky-300 uppercase">
          Overview
        </p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-white">
          Welcome, {user.name}
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-400">
          Configure webhook endpoints and ingestion API keys. Every tenant is isolated by
          user ID; endpoints belonging to another customer return 404.
        </p>
      </div>

      {user.isDemo ? (
        <div className="rounded-xl border border-amber-300/40 bg-amber-300/10 p-4 text-sm text-amber-100">
          This demo account is read-only. Creating, editing, disabling, rotating, and
          revoking are disabled.
        </div>
      ) : null}

      <MetricsGrid metrics={metrics} />

      <section className="grid gap-4 sm:grid-cols-2">
        {stats.map((stat) => (
          <Link
            key={stat.label}
            href={stat.href}
            className="rounded-2xl border border-slate-700/70 bg-slate-900/60 p-6 transition hover:border-sky-400/50"
          >
            <p className="text-xs font-semibold tracking-[0.16em] text-slate-400 uppercase">
              {stat.label}
            </p>
            <p className="mt-3 text-3xl font-semibold text-white">{stat.value}</p>
            <p className="mt-1 text-sm text-slate-400">{stat.detail}</p>
          </Link>
        ))}
      </section>

      <section className="rounded-2xl border border-slate-700/70 bg-slate-900/50 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-white">Recent endpoints</h2>
            <p className="mt-1 text-sm text-slate-400">
              Signing secrets use AES-256-GCM at rest; rotation keeps the previous secret
              valid for the configured overlap window.
            </p>
          </div>
          <Link
            href="/dashboard/endpoints"
            className="text-sm font-medium text-sky-300 hover:text-sky-200"
          >
            Manage endpoints →
          </Link>
        </div>

        {recentEndpoints.length === 0 ? (
          <p className="mt-6 text-sm text-slate-400">
            No endpoints yet. Create one to generate its first signing secret.
          </p>
        ) : (
          <ul className="mt-5 divide-y divide-slate-800">
            {recentEndpoints.slice(0, 5).map((endpoint) => (
              <li
                key={endpoint.id}
                className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0 last:pb-0"
              >
                <div className="min-w-0">
                  <p className="font-medium text-slate-100">{endpoint.name}</p>
                  <p className="truncate font-mono text-xs text-slate-500">{endpoint.url}</p>
                </div>
                <span className="rounded-full bg-slate-800 px-2 py-0.5 text-xs text-slate-300">
                  {endpoint.status.replace("_", "-").toLowerCase()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-2xl border border-slate-800 bg-slate-950/40 p-5 text-xs leading-6 text-slate-500">
        <strong className="text-slate-300">Architecture note:</strong> Vercel writes
        PostgreSQL only and never imports Redis. In the worker phase, an outbox dispatcher
        will poll due PENDING deliveries with <code className="font-mono">enqueuedAt IS NULL</code>{" "}
        for active, non-demo endpoints and enqueue them into BullMQ every second. Lost jobs
        are repaired by the sweeper.
      </section>
    </div>
  );
}
