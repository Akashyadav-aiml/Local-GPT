"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Eye, EyeOff, Shield, ArrowLeft } from "lucide-react";
import { recoverInfo, recoverPassword } from "@/lib/auth";

export default function ForgotPasswordPage() {
  const router = useRouter();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [username, setUsername] = useState("");
  const [secret, setSecret] = useState("");
  const [pw, setPw] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [showSecret, setShowSecret] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    recoverInfo()
      .then((r) => setEnabled(r.enabled))
      .catch(() => setEnabled(false));
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr(null);
    if (pw !== confirm) {
      setErr("new passwords do not match");
      return;
    }
    setBusy(true);
    try {
      await recoverPassword(username.trim(), secret, pw);
      setOk(true);
      setTimeout(() => router.replace("/login"), 1800);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "recovery failed");
    } finally {
      setBusy(false);
    }
  }

  const inputCls =
    "w-full px-3 py-2 bg-bg-base text-text-primary placeholder:text-text-disabled border border-border-subtle rounded-md focus:outline-none focus:border-text-accent";
  const labelCls = "text-xs font-semibold uppercase tracking-wider text-text-secondary mb-1.5";

  return (
    <div className="min-h-screen flex items-center justify-center px-6">
      <div className="w-full max-w-sm">
        <Link
          href="/login"
          className="inline-flex items-center gap-1 text-xs text-text-tertiary hover:text-text-primary mb-3 transition-colors"
        >
          <ArrowLeft size={12} /> Back to sign in
        </Link>

        <form
          onSubmit={submit}
          className="bg-bg-surface rounded-lg border border-border-subtle p-6 space-y-5"
        >
          <div className="flex items-start gap-3">
            <div className="shrink-0 w-9 h-9 rounded-md bg-bg-elevated border border-border-subtle flex items-center justify-center text-text-accent">
              <Shield size={18} />
            </div>
            <div>
              <div className="text-xl font-semibold text-text-primary tracking-tight">
                Admin recovery
              </div>
              <p className="text-xs text-text-tertiary mt-1">
                Reset an admin password using the server recovery secret.
              </p>
            </div>
          </div>

          {enabled === false && (
            <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md px-3 py-2">
              Recovery is disabled on this server. Ask the operator to set
              <code className="mx-1 px-1 py-0.5 rounded bg-bg-base border border-border-subtle text-text-primary">
                AUTH_RECOVERY_SECRET
              </code>
              in <code className="px-1 py-0.5 rounded bg-bg-base border border-border-subtle text-text-primary">backend/.env</code>.
            </div>
          )}

          {ok && (
            <div className="text-sm text-status-online bg-[var(--gold-hover)] border border-border-subtle rounded-md px-3 py-2">
              Password updated. Redirecting to sign in…
            </div>
          )}

          <fieldset
            disabled={!enabled || ok || busy}
            className="space-y-4 disabled:opacity-60"
          >
            <label className="block">
              <div className={labelCls}>Admin username</div>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                required
                className={inputCls}
              />
            </label>

            <label className="block">
              <div className={labelCls}>Recovery secret</div>
              <div className="relative">
                <input
                  type={showSecret ? "text" : "password"}
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  required
                  autoComplete="off"
                  className={inputCls + " pr-10 font-mono"}
                />
                <button
                  type="button"
                  onClick={() => setShowSecret((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-text-tertiary hover:text-text-primary transition-colors"
                  aria-label={showSecret ? "hide secret" : "show secret"}
                  tabIndex={-1}
                >
                  {showSecret ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </label>

            <label className="block">
              <div className={labelCls}>New password</div>
              <div className="relative">
                <input
                  type={showPw ? "text" : "password"}
                  value={pw}
                  onChange={(e) => setPw(e.target.value)}
                  minLength={12}
                  maxLength={24}
                  required
                  autoComplete="new-password"
                  className={inputCls + " pr-10"}
                />
                <button
                  type="button"
                  onClick={() => setShowPw((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-text-tertiary hover:text-text-primary transition-colors"
                  aria-label={showPw ? "hide password" : "show password"}
                  tabIndex={-1}
                >
                  {showPw ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              <div className="text-xs text-text-tertiary mt-1.5">
                12-24 chars, 3 of: lowercase, uppercase, digit, symbol
              </div>
            </label>

            <label className="block">
              <div className={labelCls}>Confirm new password</div>
              <input
                type={showPw ? "text" : "password"}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                required
                autoComplete="new-password"
                className={inputCls}
              />
            </label>

            {err && (
              <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md px-3 py-2">
                {err}
              </div>
            )}

            <button
              type="submit"
              className="w-full bg-text-accent hover:opacity-90 text-bg-base py-2 rounded-md font-semibold disabled:opacity-60"
            >
              {busy ? "Resetting…" : "Reset password"}
            </button>
          </fieldset>
        </form>

        <p className="text-[11px] text-text-disabled mt-3 text-center leading-relaxed">
          Recovery is restricted to <span className="text-text-tertiary">admin</span> accounts.
          Failed attempts count toward the same 5/min and 10-fail lockout as login.
        </p>
      </div>
    </div>
  );
}
