import Link from "next/link";

const features = [
  {
    label: "Auth",
    value: "OAuth + sessions",
    detail: "Better Auth 1.7 with GitHub or Google OAuth and Prisma-backed sessions",
  },
  {
    label: "API keys",
    value: "whk_ · shown once",
    detail: "SHA-256 hash + prefix stored; immediate revocation per integration",
  },
  {
    label: "Endpoints",
    value: "Signed with whsec_",
    detail: "AES-256-GCM secrets, rotation overlap, pause/resume without losing deliveries",
  },
  {
    label: "Outbox",
    value: "Postgres → worker",
    detail: "Vercel writes PostgreSQL only; the worker dispatcher and sweeper own Redis",
  },
];

export default function HomePage() {
  return (
    <main className="relative flex min-h-screen items-center justify-center overflow-hidden bg-[#090d16] px-6 py-16">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_top,rgba(99,102,241,0.16),transparent_45%)]"
      />
      <section className="relative w-full max-w-5xl">
        <div className="mb-8 inline-flex items-center gap-2 rounded-full border border-indigo-400/30 bg-indigo-400/10 px-3 py-1 text-xs font-semibold tracking-[0.18em] text-indigo-300 uppercase">
          Phase 2 · Accounts &amp; endpoints
        </div>
        <h1 className="max-w-3xl text-4xl font-semibold tracking-tight text-white sm:text-6xl">
          Webhook Delivery Service
        </h1>
        <p className="mt-5 max-w-2xl text-base leading-7 text-slate-300 sm:text-lg">
          Reliable, signed webhook fan-out with durable retries, per-attempt logs,
          dead-letter replay, and tenant isolation. Sign in with OAuth to manage endpoints,
          signing secrets, and ingestion API keys.
        </p>

        <div className="mt-8 flex flex-wrap gap-3">
          <Link
            href="/sign-in"
            className="rounded-xl bg-indigo-500 px-5 py-3 text-sm font-semibold text-white transition hover:bg-indigo-400"
          >
            Sign in
          </Link>
          <Link
            href="/dashboard"
            className="rounded-xl border border-slate-700 px-5 py-3 text-sm font-semibold text-slate-200 transition hover:border-slate-500 hover:text-white"
          >
            Open dashboard
          </Link>
          <Link
            href="/demo"
            className="rounded-xl border border-amber-400/40 bg-amber-400/10 px-5 py-3 text-sm font-semibold text-amber-200 transition hover:border-amber-300/60"
          >
            View live demo
          </Link>
        </div>

        <dl className="mt-12 grid gap-4 sm:grid-cols-2">
          {features.map((item) => (
            <div
              key={item.label}
              className="rounded-xl border border-slate-800 bg-[#0f1624] p-5"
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
