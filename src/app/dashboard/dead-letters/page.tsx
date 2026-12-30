import { DeadLettersManager } from "@/components/dashboard/dead-letters-manager";
import { requireDashboardUser } from "@/lib/auth-session";
import { getPrisma } from "@/lib/db";
import { listOpenDeadLetters } from "@/lib/dead-letters/service";

export const dynamic = "force-dynamic";

export default async function DeadLettersPage() {
  const user = await requireDashboardUser();
  const deadLetters = await listOpenDeadLetters(getPrisma(), user.id);

  return (
    <div className="space-y-6">
      <div>
        <p className="text-xs font-semibold tracking-[0.18em] text-indigo-300 uppercase">
          Recovery
        </p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight text-white">
          Dead-Letter Queue
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Deliveries that exhausted retries or were blocked. Replaying resets{" "}
          <code className="font-mono">enqueuedAt = null</code> and increments{" "}
          <code className="font-mono">runNumber</code> for the worker outbox.
        </p>
      </div>

      <DeadLettersManager initialDeadLetters={deadLetters} readOnly={user.isDemo} />
    </div>
  );
}
