import Link from "next/link";
import {
  ActivityIcon,
  ApiKeyIcon,
  DeadLetterIcon,
  DeliveriesIcon,
  EndpointIcon,
  LayersIcon,
  WebhookLogoIcon,
  type IconProps,
} from "@/components/ui/icons";
import { Badge, buttonClassName, Card } from "@/components/ui/primitives";
import type { ComponentType } from "react";

const features: Array<{
  label: string;
  value: string;
  detail: string;
  icon: ComponentType<IconProps>;
}> = [
  {
    label: "Ingestion",
    value: "Authenticated event intake",
    detail:
      "POST /api/events with a whk_ API key, Zod validation, a 256 KiB body limit, and tenant-scoped idempotency.",
    icon: ApiKeyIcon,
  },
  {
    label: "Delivery",
    value: "Signed, SSRF-safe requests",
    detail:
      "HMAC-SHA256 signatures with rotation overlap, send-time SSRF checks, timeouts, and no redirects.",
    icon: DeliveriesIcon,
  },
  {
    label: "Retries",
    value: "Backoff and dead letters",
    detail:
      "Full-jitter retries, per-attempt logs, and replay for active endpoints when a delivery exhausts attempts.",
    icon: DeadLetterIcon,
  },
  {
    label: "Observability",
    value: "Overview and inspection",
    detail:
      "Live queue depth, success rate, P95 latency, endpoint health, and filterable delivery attempts.",
    icon: ActivityIcon,
  },
  {
    label: "Storage",
    value: "Optional S3 offload",
    detail:
      "Bodies over 32 KiB and dead-letter archives can use private S3-compatible storage; inline mode works without it.",
    icon: LayersIcon,
  },
  {
    label: "Isolation",
    value: "Per-tenant workspaces",
    detail:
      "Better Auth sessions, tenant-scoped API keys and endpoints, and a read-only seeded demo.",
    icon: EndpointIcon,
  },
];

export default function HomePage() {
  return (
    <main className="relative min-h-screen overflow-hidden">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[520px] bg-[radial-gradient(ellipse_at_top,rgba(108,92,231,0.22),transparent_62%)]"
      />
      <div className="relative mx-auto w-full max-w-6xl px-5 py-6 sm:px-8 sm:py-8">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <Link href="/" className="flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-accent/35 bg-accent-soft text-accent-strong">
              <WebhookLogoIcon className="h-5 w-5" />
            </span>
            <span className="text-[15px] font-semibold tracking-tight text-foreground">
              Webhook Delivery
            </span>
          </Link>
          <nav aria-label="Primary" className="flex items-center gap-2">
            <Link href="/demo" className={buttonClassName("ghost", "sm")}>
              Open demo
            </Link>
            <Link href="/sign-in" className={buttonClassName("secondary", "sm")}>
              Sign in
            </Link>
          </nav>
        </header>

        <section className="pt-16 pb-14 sm:pt-24 sm:pb-20">
          <Badge tone="accent" className="tracking-[0.14em] uppercase">
            Signed delivery · Durable retries
          </Badge>
          <h1 className="mt-5 max-w-3xl text-4xl font-semibold tracking-tight text-foreground sm:text-6xl">
            Webhook Delivery Service
          </h1>
          <p className="mt-5 max-w-2xl text-base leading-7 text-muted-strong sm:text-lg">
            Reliable, signed webhook fan-out with durable retries, per-attempt logs,
            dead-letter replay, and tenant isolation. Sign in to manage endpoints, signing
            secrets, and ingestion API keys, or explore the read-only demo.
          </p>

          <div className="mt-8 flex flex-wrap gap-3">
            <Link href="/sign-in" className={buttonClassName("primary")}>
              Sign in
            </Link>
            <Link href="/dashboard" className={buttonClassName("secondary")}>
              Open dashboard
            </Link>
            <Link
              href="/demo"
              className="inline-flex items-center justify-center gap-2 rounded-xl border border-warning/30 bg-warning/10 px-4 py-2.5 text-sm font-semibold text-warning transition hover:border-warning/50 hover:bg-warning/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning"
            >
              View live demo
            </Link>
          </div>
        </section>

        <section aria-label="Platform features">
          <div className="mb-5 flex items-end justify-between gap-4">
            <div>
              <p className="text-[11px] font-semibold tracking-[0.18em] text-accent-strong uppercase">
                What works today
              </p>
              <h2 className="mt-1 text-xl font-semibold tracking-tight text-foreground">
                From ingestion to dead-letter recovery
              </h2>
            </div>
          </div>
          <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {features.map((item) => {
              const Icon = item.icon;
              return (
                <Card key={item.label} className="p-5">
                  <div className="flex items-center justify-between gap-3">
                    <dt className="text-[11px] font-semibold tracking-[0.16em] text-muted uppercase">
                      {item.label}
                    </dt>
                    <Icon className="h-[18px] w-[18px] text-accent-strong" />
                  </div>
                  <dd className="mt-3 text-base font-semibold text-foreground">{item.value}</dd>
                  <dd className="mt-1.5 text-sm leading-6 text-muted">{item.detail}</dd>
                </Card>
              );
            })}
          </dl>
        </section>

        <footer className="mt-12 flex flex-wrap items-center justify-between gap-4 border-t border-line py-6 font-mono text-xs text-muted">
          <span>Job IDs: delivery-&lt;deliveryId&gt;-run-&lt;runNumber&gt;</span>
          <a
            href="https://github.com/Binay0018/webhook-delivery#readme"
            target="_blank"
            rel="noreferrer"
            className="font-sans font-medium text-muted-strong transition hover:text-foreground"
          >
            Documentation
          </a>
        </footer>
      </div>
    </main>
  );
}
