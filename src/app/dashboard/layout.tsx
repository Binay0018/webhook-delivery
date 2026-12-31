import type { ReactNode } from "react";
import packageJson from "../../../package.json";
import { SignOutButton } from "@/components/dashboard/sign-out-button";
import { DashboardShell } from "@/components/shell/dashboard-shell";
import { requireDashboardUser } from "@/lib/auth-session";
import { getPrisma } from "@/lib/db";
import { getNavigationCounts } from "@/lib/observability/overview";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const user = await requireDashboardUser();
  const counts = await getNavigationCounts(getPrisma(), user.id);

  return (
    <DashboardShell
      mode="dashboard"
      user={{ name: user.name, email: user.email }}
      counts={counts}
      version={packageJson.version}
      signOut={<SignOutButton />}
    >
      {children}
    </DashboardShell>
  );
}
