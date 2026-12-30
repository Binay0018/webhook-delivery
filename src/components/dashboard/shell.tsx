"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { DashboardNav } from "@/components/dashboard/nav";
import { SignOutButton } from "@/components/dashboard/sign-out-button";

interface DashboardShellProps {
  user: {
    name: string;
    email: string;
  };
  endpointCount: number;
  openDeadLetterCount: number;
  isProduction: boolean;
  children: ReactNode;
}

function getPageTitle(pathname: string): string {
  if (pathname === "/dashboard") return "Overview";
  if (pathname.startsWith("/dashboard/endpoints")) return "Endpoints";
  if (pathname.startsWith("/dashboard/deliveries")) return "Deliveries";
  if (pathname.startsWith("/dashboard/dead-letters")) return "Dead Letter Queue";
  if (pathname.startsWith("/dashboard/api-keys")) return "API Keys";
  return "Dashboard";
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "WD";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function DashboardShell({
  user,
  endpointCount,
  openDeadLetterCount,
  isProduction,
  children,
}: DashboardShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const pageTitle = getPageTitle(pathname);
  const initials = getInitials(user.name);

  function handleSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      router.push("/dashboard/deliveries");
      return;
    }
    router.push(`/dashboard/deliveries?eventType=${encodeURIComponent(trimmed)}`);
  }

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between bg-[#0d121f]">
      <div className="space-y-6 p-4">
        <Link
          href="/dashboard"
          onClick={() => setMobileOpen(false)}
          className="flex items-center gap-3 px-1.5 py-1"
        >
          <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-indigo-400/30 bg-indigo-500/20 text-indigo-300">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-4 w-4">
              <path d="M4 6.5 10 3l6 3.5v7L10 17l-6-3.5v-7Z" />
              <path d="M10 10v7M10 10l6-3.5M10 10 4 6.5" />
            </svg>
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-white">Webhook Delivery</p>
            <p className="font-mono text-[11px] text-slate-500">Outbox · BullMQ</p>
          </div>
        </Link>

        <DashboardNav
          endpointCount={endpointCount}
          openDeadLetterCount={openDeadLetterCount}
          onNavigate={() => setMobileOpen(false)}
        />
      </div>

      <div className="space-y-3 border-t border-slate-800/80 p-4">
        <Link
          href="/demo"
          onClick={() => setMobileOpen(false)}
          className="flex items-center justify-between rounded-lg px-2.5 py-2 text-xs font-medium text-slate-400 transition hover:bg-slate-800/60 hover:text-slate-200"
        >
          <span>Read-only Demo</span>
          <span aria-hidden="true" className="text-slate-500">↗</span>
        </Link>

        <div className="rounded-xl border border-slate-800 bg-[#090d16] p-3">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-indigo-500/20 text-xs font-semibold text-indigo-200 ring-1 ring-indigo-500/30">
              {initials}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-medium text-slate-200">{user.name}</p>
              <p className="truncate text-[11px] text-slate-500">{user.email}</p>
            </div>
          </div>
          <div className="mt-2.5 flex justify-end">
            <SignOutButton />
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-[#090d16] text-slate-200">
      {/* Desktop fixed sidebar */}
      <aside className="hidden w-64 shrink-0 border-r border-slate-800/80 lg:block">
        <div className="sticky top-0 h-screen overflow-y-auto">{sidebarContent}</div>
      </aside>

      {/* Mobile slide-over drawer */}
      {mobileOpen ? (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-xs"
            onClick={() => setMobileOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-64 border-r border-slate-800 bg-[#0d121f]">
            {sidebarContent}
          </aside>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top bar */}
        <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-[#090d16]/90 backdrop-blur">
          <div className="mx-auto flex h-14 max-w-[1400px] items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setMobileOpen(true)}
                aria-label="Open navigation"
                className="rounded-lg border border-slate-800 bg-[#0f1624] p-1.5 text-slate-300 hover:border-slate-700 hover:text-white lg:hidden"
              >
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" className="h-4 w-4">
                  <path d="M3 5h14M3 10h14M3 15h14" strokeLinecap="round" />
                </svg>
              </button>

              <div className="flex items-center gap-2 text-xs sm:text-sm">
                <span className="hidden text-slate-400 sm:inline">{user.name}</span>
                <span className="hidden text-slate-600 sm:inline">›</span>
                <span className="font-medium text-white">{pageTitle}</span>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <div className="hidden items-center rounded-lg border border-slate-800 bg-[#0f1624] p-0.5 text-xs sm:flex">
                <span
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    !isProduction ? "bg-indigo-500 text-white" : "text-slate-400"
                  }`}
                >
                  Development
                </span>
                <span
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    isProduction ? "bg-indigo-500 text-white" : "text-slate-400"
                  }`}
                >
                  Production
                </span>
              </div>

              <form onSubmit={handleSearch} className="hidden md:block">
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search event type…"
                  aria-label="Search deliveries by event type"
                  className="w-48 rounded-lg border border-slate-800 bg-[#0f1624] px-3 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none lg:w-56"
                />
              </form>

              <span
                title={user.email}
                className="flex h-7 w-7 items-center justify-center rounded-full bg-indigo-500/20 text-[11px] font-semibold text-indigo-200 ring-1 ring-indigo-500/40"
              >
                {initials}
              </span>
            </div>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1400px] flex-1 px-4 py-6 sm:px-6 lg:px-8">
          {children}
        </main>
      </div>
    </div>
  );
}
