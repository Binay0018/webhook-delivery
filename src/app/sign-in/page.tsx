import Link from "next/link";
import { redirect } from "next/navigation";
import { SignInButtons, type OAuthProvider } from "@/components/sign-in-buttons";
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
    <main className="relative flex min-h-screen items-center justify-center overflow-hidden px-6 py-16">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_top,rgba(56,189,248,0.18),transparent_45%)]"
      />
      <section className="relative w-full max-w-md rounded-2xl border border-slate-700/70 bg-slate-900/70 p-8 shadow-2xl backdrop-blur">
        <Link href="/" className="text-xs font-semibold tracking-[0.18em] text-sky-300 uppercase">
          Webhook Delivery Service
        </Link>
        <h1 className="mt-4 text-2xl font-semibold tracking-tight text-white">Sign in</h1>
        <p className="mt-2 text-sm leading-6 text-slate-300">
          Use GitHub or Google OAuth. Each account is an isolated tenant with its own
          endpoints, signing secrets, and API keys.
        </p>
        <div className="mt-6">
          <SignInButtons providers={providers} />
        </div>
        <p className="mt-6 text-xs leading-5 text-slate-500">
          Demo accounts are read-only and cannot sign in or change data.
        </p>
      </section>
    </main>
  );
}
