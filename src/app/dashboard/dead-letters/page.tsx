import { DeadLettersManager } from "@/components/dashboard/dead-letters-manager";
import { PageHeader } from "@/components/ui/primitives";
import { requireDashboardUser } from "@/lib/auth-session";
import { getPrisma } from "@/lib/db";
import { listOpenDeadLetters } from "@/lib/dead-letters/service";

export const dynamic = "force-dynamic";

export default async function DeadLettersPage() {
  const user = await requireDashboardUser();
  const deadLetters = await listOpenDeadLetters(getPrisma(), user.id);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Recovery"
        title="Dead-Letter Queue"
        description={
          <>
            Deliveries that exhausted retries or were blocked. Replaying resets{" "}
            <code className="font-mono text-accent-strong">enqueuedAt = null</code> and
            increments <code className="font-mono text-accent-strong">runNumber</code> for
            the worker outbox.
          </>
        }
      />

      <DeadLettersManager initialDeadLetters={deadLetters} readOnly={user.isDemo} />
    </div>
  );
}
