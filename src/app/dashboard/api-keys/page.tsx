import { ApiKeysManager } from "@/components/dashboard/api-keys-manager";
import { listApiKeys } from "@/lib/api-keys";
import { requireDashboardUser } from "@/lib/auth-session";
import { getPrisma } from "@/lib/db";

export const dynamic = "force-dynamic";

export default async function ApiKeysPage() {
  const user = await requireDashboardUser();
  const apiKeys = await listApiKeys(getPrisma(), user.id);

  return (
    <div className="space-y-6">
      <div>
        <p className="text-xs font-semibold tracking-[0.18em] text-indigo-300 uppercase">
          Ingestion credentials
        </p>
        <h1 className="mt-1.5 text-2xl font-semibold tracking-tight text-white">API keys</h1>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-400">
          Keys are prefixed with <code className="font-mono text-indigo-300">whk_</code>, shown
          once, and stored only as a SHA-256 hash plus a short display prefix. Revocation is
          immediate.
        </p>
      </div>
      <ApiKeysManager initialApiKeys={apiKeys} />
    </div>
  );
}
