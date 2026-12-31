import Link from "next/link";
import { redirect } from "next/navigation";
import { SignInButtons, type OAuthProvider } from "@/components/sign-in-buttons";
import { WebhookLogoIcon } from "@/components/ui/icons";
import { Card } from "@/components/ui/primitives";
import { getCurrentUser } from "@/lib/auth-session";
import { getServerEnv } from "@/lib/env";

export const dynamic = "force-dynamic";

export default async function SignInPage() {
  const user = await getCurrentUser();
  if (user) redirect("/dashboard");

  const env = getServerEnv();
  const providers: OAuthProvider[] = [];
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) providers.push("github");
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) providers.push("google");

  return (
    <main className="relative flex min-h-screen items-center justify-center overflow-hidden px-5 py-16">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[520px] bg-[radial-gradient(ellipse_at_top,rgba(108,92,231,0.22),transparent_62%)]"
      />
      <div className="relative w-full max-w-md">
        <Link href="/" className="mb-6 inline-flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-accent/35 bg-accent-soft text-accent-strong">
            <WebhookLogoIcon className="h-5 w-5" />
          </span>
          <span className="text-[15px] font-semibold tracking-tight text-foreground">
            Webhook Delivery
          </span>
        </Link>
        <Card className="p-7 sm:p-8">
          <p className="text-[11px] font-semibold tracking-[0.18em] text-accent-strong uppercase">
            Account access
          </p>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-foreground">Sign in</h1>
          <p className="mt-2 text-sm leading-6 text-muted">
            Use GitHub or Google OAuth. Each account is an isolated tenant with its own
            endpoints, signing secrets, and API keys.
          </p>
          <div className="mt-6">
            <SignInButtons providers={providers} />
          </div>
          <p className="mt-6 text-xs leading-5 text-muted">
            Demo accounts are read-only and cannot sign in or change data.{" "}
            <Link href="/demo" className="font-medium text-muted-strong underline-offset-4 hover:text-foreground hover:underline">
              Explore the read-only demo
            </Link>
            .
          </p>
        </Card>
      </div>
    </main>
  );
}
