"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { AlertTriangle, ArrowLeft, Check, Copy, KeyRound, Loader2, RefreshCw, ShieldCheck, Smartphone } from "lucide-react";
import { notify } from "@/lib/notify";
import { apiErrorCode, vaultLogin, vaultQuickUnlock, vaultVerify, type VaultLoginStep } from "@/lib/credentials";
import { useVault } from "./VaultProvider";
import { primaryButton, secondaryButton, textInput } from "./Modal";

// quick = code only (already signed in with email + password before).
type Step = { kind: "password" } | { kind: "quick" } | ({ kind: "code" } & VaultLoginStep);

const label = "block text-sm font-medium text-text-primary mb-1.5";

/**
 * The sign-in screen in front of the Credentials section.
 *  - First time (or after an admin reset): login email + password, scan the
 *    QR code into an authenticator app, type its code.
 *  - After that, each time the hour is up: just the 6-digit code.
 */
export function VaultGate({ canManageAccess }: { canManageAccess: boolean }) {
  const { status, error, refresh } = useVault();

  if (!status) {
    return (
      <Shell>
        {error ? (
          <Notice
            icon={<AlertTriangle size={22} className="text-text-accent" />}
            title="Couldn’t check your access"
            body={error}
            action={
              <button type="button" onClick={() => void refresh()} className={secondaryButton}>
                <RefreshCw size={14} aria-hidden /> Retry
              </button>
            }
          />
        ) : (
          <div className="flex justify-center py-16" aria-label="Checking access">
            <Loader2 size={22} className="animate-spin text-text-tertiary" />
          </div>
        )}
      </Shell>
    );
  }

  if (!status.hasAccount) {
    return (
      <Shell>
        <Notice
          icon={<KeyRound size={22} className="text-text-tertiary" />}
          title="No Credentials login yet"
          body={
            canManageAccess
              ? "Credentials need their own sign-in. Create a login for yourself (and your team) in Access."
              : "Credentials need their own sign-in. Ask an admin to create a login for you."
          }
          action={
            canManageAccess ? (
              <Link href="/credentials/access" className={primaryButton}>
                Open Access
              </Link>
            ) : null
          }
        />
      </Shell>
    );
  }

  if (status.disabled) {
    return (
      <Shell>
        <Notice
          icon={<KeyRound size={22} className="text-text-tertiary" />}
          title="Login disabled"
          body="An admin has disabled your Credentials login. Ask them to turn it back on."
        />
      </Shell>
    );
  }

  return (
    <Shell>
      <SignIn
        defaultUsername={status.username ?? ""}
        codeOnly={status.enrolled && !status.needsPassword}
        ttlMs={status.ttlMs}
        onUnlocked={refresh}
      />
    </Shell>
  );
}

function SignIn({
  defaultUsername,
  codeOnly,
  ttlMs,
  onUnlocked,
}: {
  defaultUsername: string;
  codeOnly: boolean;
  ttlMs: number;
  onUnlocked: () => Promise<void>;
}) {
  const [step, setStep] = useState<Step>(codeOnly ? { kind: "quick" } : { kind: "password" });
  const [username, setUsername] = useState(defaultUsername);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);
  const hours = Math.round(ttlMs / 3_600_000);
  const ttlLabel = hours >= 1 ? `${hours} hour${hours === 1 ? "" : "s"}` : `${Math.round(ttlMs / 60_000)} minutes`;

  useEffect(() => {
    if (step.kind !== "password") codeRef.current?.focus();
  }, [step.kind]);

  async function submitPassword(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!username.trim() || !password) {
      setError("Enter your login email and password");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await vaultLogin(username.trim(), password);
      setPassword("");
      setCode("");
      setStep({ kind: "code", ...next });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed");
    } finally {
      setBusy(false);
    }
  }

  async function submitCode(value: string) {
    if (busy || step.kind === "password") return;
    if (!/^\d{6}$/.test(value)) {
      setError("Enter the 6-digit code");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (step.kind === "quick") await vaultQuickUnlock(value);
      else await vaultVerify(step.challengeId, value);
      notify.success("Credentials unlocked", { description: `For the next ${ttlLabel}` });
      await onUnlocked();
    } catch (err) {
      setCode("");
      const msg = err instanceof Error ? err.message : "Verification failed";
      setError(msg);
      // Only a wrong code keeps this step; an expired sign-in, a lockout, a
      // disabled login or an admin reset needs the email + password screen.
      if (apiErrorCode(err) !== "invalid_code") setStep({ kind: "password" });
      setBusy(false);
    }
  }

  const enrolling = step.kind === "code" && step.step === "enroll";
  const steps = ["Email & password", enrolling ? "Scan & verify" : "Authenticator code"];

  return (
    <div className="w-full max-w-md rounded-2xl border border-border-subtle bg-bg-surface shadow-xl">
      <div className="px-6 pt-6 pb-5 border-b border-border-subtle">
        <div className="flex items-center gap-3">
          <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-[color-mix(in_srgb,var(--text-accent)_14%,transparent)] text-text-accent">
            <ShieldCheck size={20} aria-hidden />
          </span>
          <div>
            <h1 className="text-lg font-semibold text-text-primary tracking-tight">
              {enrolling ? "Set up your authenticator" : "Unlock Credentials"}
            </h1>
            <p className="text-[13px] text-text-tertiary">
              {step.kind === "quick"
                ? `Enter the code from your authenticator app. Access lasts ${ttlLabel}.`
                : `Access lasts ${ttlLabel}, then you only need the code again.`}
            </p>
          </div>
        </div>
        {step.kind !== "quick" && (
        <ol className="mt-4 flex items-center gap-2 text-[12px]" aria-label="Steps">
          {steps.map((s, i) => {
            const done = step.kind === "code" && i === 0;
            const current = (step.kind === "password" && i === 0) || (step.kind === "code" && i === 1);
            return (
              <li key={s} className="flex items-center gap-2">
                {i > 0 && <span className="h-px w-6 bg-[var(--border-subtle)]" aria-hidden />}
                <span
                  className={clsx(
                    "inline-flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-semibold",
                    done || current ? "bg-text-accent text-bg-base" : "bg-bg-elevated text-text-tertiary",
                  )}
                >
                  {done ? <Check size={12} aria-hidden /> : i + 1}
                </span>
                <span className={current ? "text-text-primary font-medium" : "text-text-tertiary"}>{s}</span>
              </li>
            );
          })}
        </ol>
        )}
      </div>

      {step.kind === "password" ? (
        <form onSubmit={submitPassword} noValidate className="px-6 py-5 space-y-4">
          <div>
            <label htmlFor="vault-username" className={label}>
              Login email
            </label>
            <input
              id="vault-username"
              type="email"
              inputMode="email"
              autoFocus={!defaultUsername}
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className={textInput}
            />
          </div>
          <div>
            <label htmlFor="vault-password" className={label}>
              Password
            </label>
            <input
              id="vault-password"
              type="password"
              autoFocus={!!defaultUsername}
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={textInput}
            />
            <p className="mt-1.5 text-[12px] text-text-tertiary">
              The Credentials login an admin gave you, not your portal password.
            </p>
          </div>
          {error && (
            <p role="alert" className="text-sm text-status-offline">
              {error}
            </p>
          )}
          <button type="submit" disabled={busy} className={clsx(primaryButton, "w-full h-10")}>
            {busy && <Loader2 size={15} className="animate-spin" aria-hidden />}
            Continue
          </button>
        </form>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitCode(code);
          }}
          noValidate
          className="px-6 py-5 space-y-4"
        >
          {step.kind === "quick" && defaultUsername && (
            <p className="text-sm text-text-secondary">
              Signed in as <span className="font-medium text-text-primary">{defaultUsername}</span>
            </p>
          )}
          {step.kind === "code" && step.step === "enroll" && (
            <div className="space-y-3">
              <ol className="space-y-1.5 text-sm text-text-secondary list-decimal pl-5">
                <li>Open Google Authenticator, Microsoft Authenticator or Authy on your phone.</li>
                <li>Add an account and scan this code.</li>
                <li>Type the 6-digit code it shows.</li>
              </ol>
              <div className="flex justify-center">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={step.qr}
                  alt={`QR code for ${step.issuer} (${step.account})`}
                  width={200}
                  height={200}
                  className="rounded-xl bg-white p-2"
                />
              </div>
              <div className="rounded-lg border border-border-subtle bg-bg-base px-3 py-2">
                <p className="text-[12px] text-text-tertiary flex items-center gap-1.5">
                  <Smartphone size={13} aria-hidden /> Can’t scan? Enter this key in the app:
                </p>
                <div className="mt-1 flex items-center gap-2">
                  <code className="flex-1 font-mono text-[13px] text-text-primary break-all tracking-wider">
                    {step.secret.match(/.{1,4}/g)?.join(" ")}
                  </code>
                  <button
                    type="button"
                    aria-label="Copy setup key"
                    onClick={() => {
                      void navigator.clipboard.writeText(step.secret).then(() => {
                        setCopied(true);
                        window.setTimeout(() => setCopied(false), 1500);
                      });
                    }}
                    className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary"
                  >
                    {copied ? <Check size={15} /> : <Copy size={15} />}
                  </button>
                </div>
              </div>
            </div>
          )}
          <div>
            <label htmlFor="vault-code" className={label}>
              {enrolling ? "Code from the app" : "6-digit code from your authenticator app"}
            </label>
            <input
              id="vault-code"
              ref={codeRef}
              value={code}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              placeholder="000000"
              onChange={(e) => {
                const v = e.target.value.replace(/\D/g, "").slice(0, 6);
                setCode(v);
                if (v.length === 6) void submitCode(v);
              }}
              className={clsx(textInput, "text-center font-mono text-2xl tracking-[0.5em] py-2.5")}
            />
          </div>
          {error && (
            <p role="alert" className="text-sm text-status-offline">
              {error}
            </p>
          )}
          <button type="submit" disabled={busy || code.length !== 6} className={clsx(primaryButton, "w-full h-10")}>
            {busy && <Loader2 size={15} className="animate-spin" aria-hidden />}
            {enrolling ? "Verify & unlock" : "Unlock"}
          </button>
          <button
            type="button"
            onClick={() => {
              setStep({ kind: "password" });
              setError(null);
            }}
            className="w-full inline-flex items-center justify-center gap-1.5 text-[13px] text-text-tertiary hover:text-text-primary"
          >
            <ArrowLeft size={13} aria-hidden /> {step.kind === "quick" ? "Sign in with email and password instead" : "Back"}
          </button>
        </form>
      )}
    </div>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="min-h-[70vh] flex items-center justify-center px-4 py-10">{children}</div>;
}

function Notice({
  icon,
  title,
  body,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  body: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="w-full max-w-md rounded-2xl border border-border-subtle bg-bg-surface p-8 flex flex-col items-center text-center gap-2">
      {icon}
      <p className="mt-1 text-base font-semibold text-text-primary">{title}</p>
      <p className="text-sm text-text-tertiary">{body}</p>
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}
