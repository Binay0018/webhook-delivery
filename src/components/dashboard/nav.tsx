"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  ApiKeyIcon,
  DeadLetterIcon,
  DeliveriesIcon,
  EndpointIcon,
  OverviewIcon,
} from "@/components/ui/icons";

export interface SidebarCounts {
  endpoints: number;
  deadLettersOpen: number;
}

interface NavItem {
  href: string;
  label: string;
  icon: typeof OverviewIcon;
  count?: number;
  countTone?: "default" | "danger";
  active: boolean;
}

export function SidebarNav({
  mode,
  counts,
  onNavigate,
}: {
  mode: "dashboard" | "demo";
  counts?: SidebarCounts;
  onNavigate?: () => void;
}) {
  const pathname = usePathname() ?? "";

  const isDashboardActive = (href: string, exact = false) =>
    exact ? pathname === href : pathname === href || pathname.startsWith(`${href}/`);

  const items: NavItem[] =
    mode === "dashboard"
      ? [
          {
            href: "/dashboard",
            label: "Overview",
            icon: OverviewIcon,
            active: isDashboardActive("/dashboard", true),
          },
          {
            href: "/dashboard/endpoints",
            label: "Endpoints",
            icon: EndpointIcon,
            count: counts?.endpoints,
            active: isDashboardActive("/dashboard/endpoints"),
          },
          {
            href: "/dashboard/deliveries",
            label: "Deliveries",
            icon: DeliveriesIcon,
            active: isDashboardActive("/dashboard/deliveries"),
          },
          {
            href: "/dashboard/dead-letters",
            label: "Dead letter queue",
            icon: DeadLetterIcon,
            count: counts?.deadLettersOpen,
            countTone: "danger",
            active: isDashboardActive("/dashboard/dead-letters"),
          },
          {
            href: "/dashboard/api-keys",
            label: "API keys",
            icon: ApiKeyIcon,
            active: isDashboardActive("/dashboard/api-keys"),
          },
        ]
      : [
          {
            href: "/demo",
            label: "Overview",
            icon: OverviewIcon,
            active: pathname === "/demo",
          },
          {
            href: "/demo#demo-deliveries",
            label: "Deliveries",
            icon: DeliveriesIcon,
            active: false,
          },
          {
            href: "/demo#demo-dead-letters",
            label: "Dead letter queue",
            icon: DeadLetterIcon,
            count: counts?.deadLettersOpen,
            countTone: "danger",
            active: false,
          },
        ];

  return (
    <nav aria-label={mode === "demo" ? "Demo navigation" : "Dashboard navigation"} className="space-y-1">
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <Link
            key={item.href}
            href={item.href}
            onClick={onNavigate}
            aria-current={item.active ? "page" : undefined}
            className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition ${
              item.active
                ? "bg-accent-soft text-foreground shadow-[inset_0_0_0_1px_rgba(108,92,231,0.35)]"
                : "text-muted hover:bg-panel-raised hover:text-foreground"
            }`}
          >
            <Icon className={`h-[18px] w-[18px] shrink-0 ${item.active ? "text-accent-strong" : ""}`} />
            <span className="truncate">{item.label}</span>
            {item.count !== undefined ? (
              <span
                className={`ml-auto rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                  item.countTone === "danger" && item.count > 0
                    ? "bg-danger/15 text-danger"
                    : "bg-panel-raised text-muted-strong"
                }`}
              >
                {item.count}
              </span>
            ) : null}
          </Link>
        );
      })}
    </nav>
  );
}
