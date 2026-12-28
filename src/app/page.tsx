const foundations = [
  {
    label: "Database",
    value: "PostgreSQL 18",
    detail: "Prisma 7 + driver adapter, full multi-tenant schema",
  },
  {
    label: "Queue",
    value: "Redis 8.10.5",
    detail: "BullMQ 6, AOF persistence, maxmemory-policy noeviction",
  },
  {
    label: "Retries",
    value: "8 attempts · full jitter",
    detail: "30s base, 1h cap, environment-configurable for tests and demos",
  },
  {
    label: "Next up",
    value: "Phase 2",
    detail: "OAuth, API keys, endpoints, and signing-secret rotation",
  },
];

export default function HomePage() {
  return (
    <main className="relative flex min-h-screen items-center justify-center overflow-hidden px-6 py-16">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_top,rgba(56,189,248,0.18),transparent_45%)]"
      />
      <section className="relative w-full max-w-5xl">
        <div className="mb-8 inline-flex items-center gap-2 rounded-full border border-sky-400/30 bg-sky-400/10 px-3 py-1 text-xs font-semibold tracking-[0.18em] text-sky-300 uppercase">
          Phase 1 · Foundation
        </div>
        <h1 className="max-w-3xl text-4xl font-semibold tracking-tight text-white sm:text-6xl">
          Webhook Delivery Service
        </h1>
        <p className="mt-5 max-w-2xl text-base leading-7 text-slate-300 sm:text-lg">
          Reliable, signed webhook fan-out with durable retries, per-attempt
          logs, dead-letter replay, and tenant isolation. The infrastructure
          and schema are in place; product features arrive phase by phase.
        </p>

        <dl className="mt-12 grid gap-4 sm:grid-cols-2">
          {foundations.map((item) => (
            <div
              key={item.label}
              className="rounded-2xl border border-slate-700/70 bg-slate-900/60 p-5 backdrop-blur"
            >
              <dt className="text-xs font-semibold tracking-[0.16em] text-slate-400 uppercase">
                {item.label}
              </dt>
              <dd className="mt-2 text-lg font-medium text-white">{item.value}</dd>
              <dd className="mt-1 text-sm leading-6 text-slate-400">{item.detail}</dd>
            </div>
          ))}
        </dl>

        <p className="mt-10 font-mono text-xs text-slate-500">
          Job IDs: delivery-&lt;deliveryId&gt;-run-&lt;runNumber&gt; · no colons
        </p>
      </section>
    </main>
  );
}
