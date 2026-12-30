"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export interface DashboardNavProps {
  endpointCount?: number;
  openDeadLetterCount?: number;
  onNavigate?: () => void;
}

export function DashboardNav({
  endpointCount,
  openDeadLetterCount,
  onNavigate,
}: DashboardNavProps) {
  const pathname = usePathname();

  const links = [
    {
      href: "/dashboard",
      label: "Overview",
      exact: true,
      icon: (
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="h-4 w-4 shrink-0">
          <rect x="3" y="3" width="6" height="6" rx="1.2" />
          <rect x="11" y="3" width="6" height="6" rx="1.2" />
          <rect x="3" y="11" width="6" height="6" rx="1.2" />
          <rect x="11" y="11" width="6" height="6" rx="1.2" />
        </svg>
      ),
    },
    {
      href: "/dashboard/endpoints",
      label: "Endpoints",
      exact: false,
      badge: typeof endpointCount === "number" ? String(endpointCount) : undefined,
      badgeTone: "neutral" as const,
      icon: (
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="h-4 w-4 shrink-0">
          <circle cx="5" cy="10" r="2.2" />
          <circle cx="15" cy="5.5" r="2.2" />
          <circle cx="15" cy="14.5" r="2.2" />
          <path d="M7.1 9.1 12.9 6.4M7.1 10.9l5.8 2.7" />
        </svg>
      ),
    },
    {
      href: "/dashboard/deliveries",
      label: "Deliveries",
      exact: false,
      icon: (
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="h-4 w-4 shrink-0">
          <path d="m3 10 14-6-4 13-3.5-4.5L3 10Z" />
        </svg>
      ),
    },
    {
      href: "/dashboard/dead-letters",
      label: "Dead Letter Queue",
      exact: false,
      badge:
        typeof openDeadLetterCount === "number" && openDeadLetterCount > 0
          ? String(openDeadLetterCount)
          : undefined,
      badgeTone: "danger" as const,
      icon: (
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="h-4 w-4 shrink-0">
          <circle cx="10" cy="10" r="7" />
          <path d="M10 6.5v4.2M10 13.5h.01" strokeLinecap="round" />
        </svg>
      ),
    },
    {
      href: "/dashboard/api-keys",
      label: "API Keys",
      exact: false,
      icon: (
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="h-4 w-4 shrink-0">
          <circle cx="7" cy="10" r="3" />
          <path d="M10 10h7M14.5 10v2.5M17 10v2" strokeLinecap="round" />
        </svg>
      ),
    },
  ];

  return (
    <nav aria-label="Dashboard" className="flex flex-col gap-1">
      {links.map((link) => {
        const active = link.exact
          ? pathname === link.href
          : pathname === link.href || pathname.startsWith(`${link.href}/`);
        return (
          <Link
            key={link.href}
            href={link.href}
            onClick={onNavigate}
            aria-current={active ? "page" : undefined}
            className={`flex items-center justify-between gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition ${
              active
                ? "border border-indigo-500/40 bg-indigo-500/15 text-white shadow-sm"
                : "border border-transparent text-slate-400 hover:bg-slate-800/60 hover:text-slate-100"
            }`}
          >
            <span className="flex items-center gap-2.5 truncate">
              <span className={active ? "text-indigo-300" : "text-slate-500"}>
                {link.icon}
              </span>
              <span className="truncate">{link.label}</span>
            </span>
            {link.badge ? (
              <span
                className={`rounded-full px-1.5 py-0.5 font-mono text-[11px] leading-none font-semibold ${
                  link.badgeTone === "danger"
                    ? "bg-rose-500/20 text-rose-300 ring-1 ring-rose-500/30"
                    : "text-slate-400"
                }`}
              >
                {link.badge}
              </span>
            ) : null}
          </Link>
        );
      })}
    </nav>
  );
}
