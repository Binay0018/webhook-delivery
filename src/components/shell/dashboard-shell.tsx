"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { SidebarNav, type SidebarCounts } from "@/components/dashboard/nav";
import {
  ArrowUpRightIcon,
  CloseIcon,
  DocumentationIcon,
  MenuIcon,
  WebhookLogoIcon,
} from "@/components/ui/icons";
import { Badge, buttonClassName } from "@/components/ui/primitives";

const DOCUMENTATION_URL = "https://github.com/Binay0018/webhook-delivery#readme";

const DASHBOARD_TITLES: Array<{ prefix: string; title: string }> = [
  { prefix: "/dashboard/endpoints", title: "Endpoints" },
  { prefix: "/dashboard/deliveries", title: "Deliveries" },
  { prefix: "/dashboard/dead-letters", title: "Dead letter queue" },
  { prefix: "/dashboard/api-keys", title: "API keys" },
  { prefix: "/dashboard", title: "Overview" },
];

function getPageTitle(mode: "dashboard" | "demo", pathname: string): string {
  if (mode === "demo") return "Overview";
  return DASHBOARD_TITLES.find(({ prefix }) => pathname === prefix || pathname.startsWith(`${prefix}/`))?.title ?? "Overview";
}

function getInitials(name: string, email: string): string {
  const source = name.trim() || email.trim();
  if (!source) return "?";
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export interface DashboardShellProps {
  mode: "dashboard" | "demo";
  user: { name: string; email: string };
  counts?: SidebarCounts;
  version: string;
  /** Dashboard layout passes the client sign-out control; demo mode never receives it. */
  signOut?: ReactNode;
  children: ReactNode;
}

export function DashboardShell({
  mode,
  user,
  counts,
  version,
  signOut,
  children,
}: DashboardShellProps) {
  const pathname = usePathname() ?? "";
  const [mobileOpen, setMobileOpen] = useState(false);
  const pageTitle = getPageTitle(mode, pathname);
  const initials = getInitials(user.name, user.email);
  const closeMobile = () => setMobileOpen(false);

  const sidebarContent = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-3 px-5 pt-6 pb-6">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-accent/35 bg-accent-soft text-accent-strong">
          <WebhookLogoIcon className="h-5 w-5" />
        </div>
        <div className="min-w-0">
          <p className="truncate text-[15px] font-semibold tracking-tight text-foreground">
            Webhook Delivery
          </p>
          <p className="text-[11px] text-muted">v{version}</p>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
        <SidebarNav mode={mode} counts={counts} onNavigate={closeMobile} />
      </div>

      <div className="mt-auto space-y-3 border-t border-line px-3 pt-4 pb-5">
        <a
          href={DOCUMENTATION_URL}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-3 rounded-xl px-3 py-2 text-sm font-medium text-muted transition hover:bg-panel-raised hover:text-foreground"
        >
          <DocumentationIcon className="h-[18px] w-[18px]" />
          <span>Documentation</span>
          <ArrowUpRightIcon className="ml-auto h-3.5 w-3.5" />
        </a>

        <div className="flex items-center gap-3 rounded-xl border border-line bg-panel px-3 py-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-accent/35 bg-accent-soft text-xs font-semibold text-foreground">
            {initials}
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground">{user.name}</p>
            <p className="truncate text-[11px] text-muted">{user.email}</p>
          </div>
        </div>

        {mode === "dashboard" ? (
          signOut
        ) : (
          <p className="px-3 text-[11px] leading-5 text-muted">
            Read-only demo data. No account or session is required.
          </p>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-background text-foreground">
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-[280px] flex-col border-r border-line bg-panel-muted lg:flex">
        {sidebarContent}
      </aside>

      {mobileOpen ? (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Navigation">
          <button
            type="button"
            aria-label="Close navigation"
            className="absolute inset-0 h-full w-full cursor-default bg-black/65"
            onClick={closeMobile}
          />
          <aside
            id="mobile-sidebar"
            className="absolute inset-y-0 left-0 flex w-[min(86vw,300px)] flex-col border-r border-line bg-panel-muted shadow-2xl"
          >
            <button
              type="button"
              aria-label="Close navigation menu"
              onClick={closeMobile}
              className="absolute top-5 right-3 z-10 rounded-lg p-2 text-muted hover:bg-panel-raised hover:text-foreground"
            >
              <CloseIcon className="h-4 w-4" />
            </button>
            {sidebarContent}
          </aside>
        </div>
      ) : null}

      <div className="flex min-h-screen flex-col lg:pl-[280px]">
        <header className="sticky top-0 z-30 flex h-16 items-center gap-3 border-b border-line bg-background/85 px-4 backdrop-blur sm:px-6 lg:px-8">
          <button
            type="button"
            aria-label="Open navigation menu"
            aria-controls="mobile-sidebar"
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen(true)}
            className="rounded-lg border border-line bg-panel-muted p-2 text-muted-strong transition hover:text-foreground lg:hidden"
          >
            <MenuIcon className="h-5 w-5" />
          </button>

          <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">
            <span className="truncate text-muted">{mode === "demo" ? "Demo User" : user.name}</span>
            <span aria-hidden="true" className="text-muted">
              /
            </span>
            <span className="truncate font-medium text-foreground">{pageTitle}</span>
          </div>

          {mode === "demo" ? (
            <>
              <Badge tone="warning" className="hidden sm:inline-flex">
                Read-only demo
              </Badge>
              <Link href="/sign-in" className={buttonClassName("secondary", "sm")}>
                Sign in
              </Link>
            </>
          ) : null}

          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-line-strong bg-panel-raised text-xs font-semibold text-foreground"
            title={user.name}
            aria-label={`${user.name} avatar`}
          >
            {initials}
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1400px] flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          {children}
        </main>
      </div>
    </div>
  );
}
