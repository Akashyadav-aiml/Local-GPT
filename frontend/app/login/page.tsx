"use client";
import { useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { AlertCircle, Clock, Eye, EyeOff, Loader2, Shield, UserRound } from "lucide-react";
import clsx from "clsx";
import { login, LoginMode } from "@/lib/auth";
import { useAuth } from "@/components/AuthGate";

const REASON_MESSAGES: Record<string, string> = {
  session_expired: "Your session expired. Sign in again to continue.",
  revoked: "Your session was ended remotely. Sign in again to continue.",
};

export default function LoginPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const reason = searchParams?.get("reason") || "";
  const reasonMessage = REASON_MESSAGES[reason] || null;
  const { reload } = useAuth();
  const [mode, setMode] = useState<LoginMode>("employee");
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
      await login(username, password, mode);
      await reload();
      router.replace("/");
    } catch (e: unknown) {
      // The backend's reason is on body.error; lib/api already turns server
      // and network failures into a short sentence there and on .message.
      const body = typeof e === "object" && e !== null && "body" in e ? e.body : undefined;
      const reason = typeof body === "object" && body !== null && "error" in body ? String(body.error) : "";
      const fallback = e instanceof Error ? e.message : "Sign-in failed. Try again.";
      // "invalid credentials" covers a wrong password and a sign-in under the
      // wrong option, on purpose (no role enumeration).
      setErr(
        reason === "invalid credentials"
          ? `Wrong username or password, or not ${mode === "admin" ? "an admin" : "an employee"} account.`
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
      <header className="app-safe-top flex min-h-16 shrink-0 items-center justify-between border-b border-border-subtle px-6 sm:px-10">
        <div className="flex items-center gap-2.5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/icons/icon.jpg" alt="" className="h-8 w-8 rounded-md object-cover" />
          <span className="text-[15px] font-semibold tracking-tight text-text-primary">4XBO Support</span>
        </div>
        <span className="text-xs font-medium text-text-tertiary">Internal operations portal</span>
      </header>

      <main className="flex flex-1 items-center justify-center px-6 py-12">
        <div className="w-full max-w-[400px]">
          <h1 className="text-[2rem] font-semibold leading-tight tracking-[-0.02em] text-text-primary">Sign in</h1>
          <p className="mt-2 text-[15px] text-text-tertiary">
            {mode === "admin"
              ? "Admin accounts only. Operators sign in as Employee."
              : "Use the username and password from your admin."}
          </p>

          {reasonMessage && (
            <div className="mt-6 flex items-start gap-2.5 rounded-lg border border-border-subtle bg-bg-surface px-3.5 py-3 text-sm text-text-secondary">
              <Clock size={16} className="mt-0.5 shrink-0 text-text-accent" aria-hidden />
              {reasonMessage}
            </div>
          )}

          <form onSubmit={submit} className="mt-8 space-y-5">
            <div>
              <span id="login-mode" className={labelCls}>
                Sign in as
              </span>
              <div
                role="radiogroup"
                aria-labelledby="login-mode"
                className="grid grid-cols-2 gap-1 rounded-lg border border-border-subtle bg-bg-surface p-1"
              >
                <ModeOption
                  active={mode === "employee"}
                  onClick={() => {
                    setMode("employee");
                    setErr(null);
                  }}
                  Icon={UserRound}
                  label="Employee"
                />
                <ModeOption
                  active={mode === "admin"}
                  onClick={() => {
                    setMode("admin");
                    setErr(null);
                  }}
                  Icon={Shield}
                  label="Admin"
                />
              </div>
            </div>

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
                className={inputCls}
                placeholder="your.username"
              />
            </div>

            <div>
              <div className="mb-2 flex items-baseline justify-between">
                <label htmlFor="login-password" className="text-sm font-semibold text-text-secondary">
                  Password
                </label>
                {mode === "admin" && (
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

          <p className="mt-8 border-t border-border-subtle pt-5 text-[13px] leading-relaxed text-text-tertiary">
            Every sign-in is recorded with its IP address. Repeated wrong passwords lock the account for a while.
          </p>
        </div>
      </main>

      <footer className="flex shrink-0 items-center justify-between border-t border-border-subtle px-6 py-4 text-xs text-text-tertiary sm:px-10">
        <span>© {new Date().getFullYear()} 4XBO</span>
        <span>Authorised staff only</span>
      </footer>
    </div>
  );
}

function ModeOption({
  active,
  onClick,
  Icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  Icon: typeof Shield;
  label: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      onClick={onClick}
      className={clsx(
        "flex h-9 items-center justify-center gap-2 rounded-md text-sm font-semibold transition-colors duration-200",
        active
          ? "bg-bg-elevated text-text-primary"
          : "text-text-tertiary hover:text-text-primary",
      )}
    >
      <Icon size={15} className={clsx(active && "text-text-accent")} aria-hidden />
      {label}
    </button>
  );
}
