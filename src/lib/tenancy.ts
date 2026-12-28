import type { PrismaClient } from "@/generated/prisma/client";
import { AppError } from "@/lib/errors";

/**
 * Defense-in-depth check used by every mutation service. Demo users are
 * read-only even if a route guard is bypassed or a demo session is created.
 */
export async function assertUserCanMutate(
  prisma: PrismaClient,
  userId: string,
): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { isDemo: true },
  });
  if (!user) {
    throw new AppError(401, "unauthorized", "Authentication required.");
  }
  if (user.isDemo) {
    throw new AppError(403, "demo_read_only", "Demo accounts are read-only.");
  }
}
