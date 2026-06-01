"use client";
import { useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Eye, EyeOff, Shield, UserRound, Sparkles } from "lucide-react";
import clsx from "clsx";
import { motion } from "framer-motion";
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
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "Login failed.");
    } finally {
      setBusy(false);
    }
  }

  const inputCls =
    "w-full px-3 py-2.5 bg-bg-base text-text-primary placeholder:text-text-disabled border border-border-subtle rounded-lg focus:outline-none focus:border-text-accent transition-colors";
  const labelCls = "text-xs font-semibold uppercase tracking-wider text-text-tertiary mb-1.5";

  const modeMeta =
    mode === "admin"
      ? { title: "Admin sign in", hint: "Full administrative access. Only admin accounts can sign in here." }
      : { title: "Employee sign in", hint: "Operator access. Admins must use the Admin tab." };

  return (
    <div className="relative min-h-screen flex items-center justify-center px-6 overflow-hidden">
      {/* Animated gradient background */}
      <div aria-hidden className="absolute inset-0 -z-10">
        <div className="absolute inset-0 bg-gradient-to-br from-bg-base via-bg-base to-bg-surface" />
        <motion.div
          initial={{ opacity: 0.6 }}
          animate={{ opacity: [0.4, 0.7, 0.4] }}
          transition={{ duration: 8, repeat: Infinity, ease: "easeInOut" }}
          className="absolute -top-32 -left-32 w-[520px] h-[520px] rounded-full blur-3xl"
          style={{ background: "radial-gradient(closest-side, var(--text-accent) 0%, transparent 70%)", opacity: 0.18 }}
        />
        <motion.div
          initial={{ opacity: 0.4 }}
          animate={{ opacity: [0.3, 0.6, 0.3] }}
          transition={{ duration: 10, repeat: Infinity, ease: "easeInOut", delay: 1 }}
          className="absolute -bottom-40 -right-32 w-[600px] h-[600px] rounded-full blur-3xl"
          style={{ background: "radial-gradient(closest-side, var(--text-accent) 0%, transparent 70%)", opacity: 0.12 }}
        />
        <div className="absolute inset-0 [background-image:radial-gradient(rgba(255,255,255,0.04)_1px,transparent_1px)] [background-size:24px_24px]" />
      </div>

      <motion.div
        initial={{ opacity: 0, y: 12, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.3, ease: "easeOut" }}
        className="w-full max-w-md"
      >
        {/* Brand mark */}
        <div className="flex items-center justify-center gap-2 mb-6">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/icons/icon.jpg"
            alt="4XBO Support"
            className="w-9 h-9 rounded-lg object-cover"
          />
          <div className="text-lg font-semibold text-text-primary tracking-tight">4XBO Support</div>
        </div>

        <form
          onSubmit={submit}
          className="bg-bg-surface/80 backdrop-blur-xl border border-border-subtle rounded-2xl p-7 space-y-5 shadow-2xl"
        >
          <div>
            <h1 className="text-2xl font-semibold text-text-primary tracking-tight">{modeMeta.title}</h1>
            <div className="flex items-center gap-1.5 text-[11px] text-text-accent uppercase tracking-[0.18em] font-medium mt-1.5">
              <Sparkles size={11} />
              Operations Portal · Internal use
            </div>
            <p className="text-sm text-text-tertiary mt-2">{modeMeta.hint}</p>
          </div>

          {reasonMessage && (
            <motion.div
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-lg px-3 py-2"
            >
              {reasonMessage}
            </motion.div>
          )}

          <div
            role="tablist"
            aria-label="Sign-in mode"
            className="grid grid-cols-2 gap-1 p-1 bg-bg-base border border-border-subtle rounded-lg"
          >
            <ModeTab
              active={mode === "employee"}
              onClick={() => {
                setMode("employee");
                setErr(null);
              }}
              Icon={UserRound}
              label="Employee"
            />
            <ModeTab
              active={mode === "admin"}
              onClick={() => {
                setMode("admin");
                setErr(null);
              }}
              Icon={Shield}
              label="Admin"
            />
          </div>

          <label className="block">
            <div className={labelCls}>Username</div>
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              required
              className={inputCls}
              placeholder="your.username"
            />
          </label>
          <label className="block">
            <div className={labelCls}>Password</div>
            <div className="relative">
              <input
                type={showPw ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
                className={inputCls + " pr-10"}
                placeholder="••••••••••••"
              />
              <button
                type="button"
                onClick={() => setShowPw((v) => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-text-tertiary hover:text-text-primary transition-colors"
                aria-label={showPw ? "hide password" : "show password"}
                tabIndex={-1}
              >
                {showPw ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </label>

          {err && (
            <motion.div
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              className="text-sm text-status-offline bg-status-offline/10 border border-status-offline/20 rounded-lg px-3 py-2"
            >
              {err}
            </motion.div>
          )}

          <motion.button
            type="submit"
            disabled={busy}
            whileTap={{ scale: 0.99 }}
            className="w-full bg-text-accent hover:opacity-90 text-bg-base py-2.5 rounded-lg font-semibold disabled:opacity-60 transition-opacity"
          >
            {busy ? "Signing in…" : `Sign in as ${mode}`}
          </motion.button>

          {mode === "admin" && (
            <div className="text-center pt-1">
              <Link
                href="/forgot-password"
                className="text-xs text-text-tertiary hover:text-text-primary transition-colors"
              >
                Forgot password?
              </Link>
            </div>
          )}
        </form>

        <div className="text-center text-[11px] text-text-tertiary mt-5">
          Protected internal portal · {new Date().getFullYear()}
        </div>
      </motion.div>
    </div>
  );
}

function ModeTab({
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
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={clsx(
        "flex items-center justify-center gap-2 px-3 py-2 text-sm font-medium rounded-md transition-colors",
        active
          ? "bg-text-accent text-bg-base"
          : "text-text-secondary hover:bg-bg-elevated hover:text-text-primary",
      )}
    >
      <Icon size={14} />
      {label}
    </button>
  );
}
