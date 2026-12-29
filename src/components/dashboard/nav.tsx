"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const links = [
  { href: "/dashboard", label: "Overview", exact: true },
  { href: "/dashboard/endpoints", label: "Endpoints", exact: false },
  { href: "/dashboard/deliveries", label: "Deliveries", exact: false },
  { href: "/dashboard/dead-letters", label: "Dead letters", exact: false },
  { href: "/dashboard/api-keys", label: "API keys", exact: false },
];

export function DashboardNav() {
  const pathname = usePathname();

  return (
    <nav aria-label="Dashboard" className="flex flex-wrap items-center gap-1">
      {links.map((link) => {
        const active = link.exact
          ? pathname === link.href
          : pathname === link.href || pathname.startsWith(`${link.href}/`);
        return (
          <Link
            key={link.href}
            href={link.href}
            aria-current={active ? "page" : undefined}
            className={`rounded-lg px-3 py-2 text-sm font-medium transition ${
              active
                ? "bg-sky-400/15 text-sky-200"
                : "text-slate-300 hover:bg-slate-800/70 hover:text-white"
            }`}
          >
            {link.label}
          </Link>
        );
      })}
    </nav>
  );
}
