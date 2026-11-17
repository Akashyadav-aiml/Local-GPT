"use client";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertCircle, Eye, EyeOff, Loader2 } from "lucide-react";
import { login } from "@/lib/auth";
import { useAuth } from "@/components/AuthGate";
import { BrandLogo } from "@/components/ui/BrandLogo";

/**
 * The sign-in screen: username, password, Sign in. `/login` takes every
 * account; `/admin` passes `adminOnly`, which sends mode "admin" so the
 * backend refuses non-admins with the same generic error (no role
 * enumeration), and links admin password recovery.
 */
export function LoginForm({ adminOnly = false }: { adminOnly?: boolean }) {
  const router = useRouter();
  const { reload } = useAuth();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      await login(username, password, adminOnly ? "admin" : undefined);
      await reload();
      router.replace("/");
    } catch (e: unknown) {
      // The backend's reason is on body.error; lib/api already turns server
      // and network failures into a short sentence there and on .message.
      const body = typeof e === "object" && e !== null && "body" in e ? e.body : undefined;
      const reason = typeof body === "object" && body !== null && "error" in body ? String(body.error) : "";
      const fallback = e instanceof Error ? e.message : "Sign-in failed. Try again.";
      setErr(
        reason === "invalid credentials"
          ? "Wrong username or password."
          : reason === "account locked, try again later"
            ? "Too many attempts. Account locked for a while."
            : reason
              ? reason.charAt(0).toUpperCase() + reason.slice(1)
              : fallback,
      );
    } finally {
      setBusy(false);
    }
  }

  const inputCls =
    "w-full h-11 px-3.5 bg-bg-surface text-[15px] text-text-primary placeholder:text-text-disabled border border-border-subtle rounded-lg outline-none transition-colors focus:border-[color-mix(in_srgb,var(--text-accent)_70%,transparent)] focus:shadow-[var(--focus-ring)]";
  const labelCls = "block text-sm font-semibold text-text-secondary mb-2";

  return (
    <div className="min-h-dvh flex flex-col bg-bg-base border-t-[3px] border-text-accent">
      <header className="app-safe-top flex min-h-16 shrink-0 items-center border-b border-border-subtle px-6 sm:px-10">
        <div className="flex items-center gap-2.5">
          <BrandLogo className="h-8 w-8" alt="" />
          <span className="text-[15px] font-semibold tracking-tight text-text-primary">4XBO Support</span>
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center px-6 py-12">
        <form onSubmit={submit} className="w-full max-w-[400px] space-y-5" aria-label="Sign in">
          <div>
            <label htmlFor="login-username" className={labelCls}>
              Username
            </label>
            <input
              id="login-username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              required
              autoFocus
              className={inputCls}
            />
          </div>

          <div>
            <div className="mb-2 flex items-baseline justify-between">
              <label htmlFor="login-password" className="text-sm font-semibold text-text-secondary">
                Password
              </label>
              {adminOnly && (
                <Link
                  href="/forgot-password"
                  className="text-[13px] font-medium text-text-tertiary transition-colors hover:text-text-primary"
                >
                  Forgot password?
                </Link>
              )}
            </div>
            <div className="relative">
              <input
                id="login-password"
                type={showPw ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
                className={inputCls + " pr-11"}
              />
              <button
                type="button"
                onClick={() => setShowPw((v) => !v)}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-2 text-text-tertiary transition-colors hover:text-text-primary"
                aria-label={showPw ? "Hide password" : "Show password"}
                tabIndex={-1}
              >
                {showPw ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </div>
          </div>

          {err && (
            <p role="alert" className="flex items-start gap-2 text-sm text-status-offline">
              <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden />
              {err}
            </p>
          )}

          <button
            type="submit"
            disabled={busy}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-text-accent text-[15px] font-semibold text-bg-base transition-opacity duration-200 hover:opacity-90 disabled:opacity-60"
          >
            {busy && <Loader2 size={16} className="animate-spin" aria-hidden />}
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
      </main>
    </div>
  );
}
