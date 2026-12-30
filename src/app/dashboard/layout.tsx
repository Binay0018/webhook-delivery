import type { ReactNode } from "react";
import { DeadLetterStatus } from "@/generated/prisma/client";
import { DashboardShell } from "@/components/dashboard/shell";
import { requireDashboardUser } from "@/lib/auth-session";
import { getPrisma } from "@/lib/db";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const user = await requireDashboardUser();
  const prisma = getPrisma();

  const [endpointCount, openDeadLetterCount] = await Promise.all([
    prisma.endpoint.count({ where: { userId: user.id } }),
    prisma.deadLetter.count({
      where: {
        status: DeadLetterStatus.OPEN,
        delivery: { event: { userId: user.id } },
      },
    }),
  ]);

  return (
    <DashboardShell
      user={{ name: user.name, email: user.email }}
      endpointCount={endpointCount}
      openDeadLetterCount={openDeadLetterCount}
      isProduction={process.env.NODE_ENV === "production"}
    >
      {children}
    </DashboardShell>
  );
}
