import { ApiKeysManager } from "@/components/dashboard/api-keys-manager";
import { PageHeader } from "@/components/ui/primitives";
import { listApiKeys } from "@/lib/api-keys";
import { requireDashboardUser } from "@/lib/auth-session";
import { getPrisma } from "@/lib/db";

export const dynamic = "force-dynamic";

export default async function ApiKeysPage() {
  const user = await requireDashboardUser();
  const apiKeys = await listApiKeys(getPrisma(), user.id);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Ingestion credentials"
        title="API keys"
        description={
          <>
            Keys are prefixed with <code className="font-mono text-accent-strong">whk_</code>,
            shown once, and stored only as a SHA-256 hash plus a short display prefix.
            Revocation is immediate. Send keys as{" "}
            <code className="font-mono text-accent-strong">Authorization: Bearer &lt;key&gt;</code>{" "}
            to <code className="font-mono text-accent-strong">POST /api/events</code>.
          </>
        }
      />
      <ApiKeysManager initialApiKeys={apiKeys} />
    </div>
  );
}
