"use client";
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertCircle, Eye, EyeOff, Loader2 } from "lucide-react";
import { login } from "@/lib/auth";
import { useAuth } from "@/components/AuthGate";
import { BrandLogo } from "@/components/ui/BrandLogo";
import { LampScene } from "./LampScene";

/**
 * The sign-in screen: a dark room with a floor lamp; pulling its cord lights
 * the room and reveals the form (username, password, Sign in). `/login` takes every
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
    "lamp-input w-full h-11 px-3.5 text-[15px] rounded-lg outline-none transition-[border-color,box-shadow] duration-200";

  return (
    <LampScene action="sign in">
      <div className="mb-6 flex flex-col items-center gap-3 text-center">
        <BrandLogo className="h-9 w-9" alt="" />
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Welcome Back</h1>
          <p className="lamp-muted mt-1 text-[13px]">{adminOnly ? "Admin sign-in" : "Sign in to 4XBO Support"}</p>
        </div>
      </div>

      <form onSubmit={submit} className="space-y-3.5" aria-label="Sign in">
        <div>
          <label htmlFor="login-username" className="sr-only">
            Username
          </label>
          <input
            id="login-username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="Username"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            required
            className={inputCls}
          />
        </div>

        <div className="relative">
          <label htmlFor="login-password" className="sr-only">
            Password
          </label>
          <input
            id="login-password"
            type={showPw ? "text" : "password"}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Password"
            autoComplete="current-password"
            required
            className={inputCls + " pr-11"}
          />
          <button
            type="button"
            onClick={() => setShowPw((v) => !v)}
            className="lamp-muted absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md p-2 transition-colors hover:text-white"
            aria-label={showPw ? "Hide password" : "Show password"}
            tabIndex={-1}
          >
            {showPw ? <EyeOff size={17} /> : <Eye size={17} />}
          </button>
        </div>

        {adminOnly && (
          <div className="flex justify-end">
            <Link href="/forgot-password" className="lamp-link text-[12px] font-medium transition-colors">
              Forgot password?
            </Link>
          </div>
        )}

        {err && (
          <p role="alert" className="lamp-error flex items-start gap-2 text-sm">
            <AlertCircle size={16} className="mt-0.5 shrink-0" aria-hidden />
            {err}
          </p>
        )}

        <button
          type="submit"
          disabled={busy}
          className="lamp-btn !mt-5 flex h-11 w-full items-center justify-center gap-2 rounded-lg text-[13px] font-bold uppercase tracking-[0.12em] transition-[filter,opacity] duration-200 disabled:opacity-60"
        >
          {busy && <Loader2 size={16} className="animate-spin" aria-hidden />}
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </LampScene>
  );
}
