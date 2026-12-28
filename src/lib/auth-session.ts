import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuth } from "@/lib/auth";
import { getPrisma } from "@/lib/db";

export interface CurrentUser {
  id: string;
  name: string;
  email: string;
  image: string | null;
  isDemo: boolean;
}

/**
 * Resolves the Better Auth session cookie and loads the tenant row from
 * PostgreSQL. Returns null when unauthenticated.
 */
export async function getCurrentUser(): Promise<CurrentUser | null> {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (!session) return null;

  return getPrisma().user.findUnique({
    where: { id: session.user.id },
    select: { id: true, name: true, email: true, image: true, isDemo: true },
  });
}

/** Server-component guard: unauthenticated visitors go to /sign-in. */
export async function requireDashboardUser(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) redirect("/sign-in");
  return user;
}
