"use client";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import { AlertTriangle, Check, Copy, KeyRound, Loader2, RefreshCw, ShieldCheck, Smartphone } from "lucide-react";
import { apiErrorCode, vaultEnroll, vaultQuickUnlock, vaultVerify, type VaultEnrollStep } from "@/lib/credentials";
import { CodeInput, type CodePhase } from "./CodeInput";
import { useVault } from "./VaultProvider";
import { secondaryButton } from "./Modal";

const MIN_SPIN_MS = 1100;
const SUCCESS_HOLD_MS = 1300;
const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, Math.max(0, ms)));

// quick = code only (authenticator set up); enroll = QR code + first code.
type Step = { kind: "loading" } | { kind: "quick" } | ({ kind: "enroll" } & VaultEnrollStep);

/**
 * The sign-in screen in front of the Credentials section. Authenticator only,
 * and every portal admin/operator has a login, so nobody waits for one:
 *  - First time (or after an admin reset): scan the QR code into an
 *    authenticator app and type its code.
 *  - After that, each time the hour is up: just the 6-digit code.
 */
export function VaultGate() {
  const { status, error, refresh } = useVault();

  if (!status) {
    return (
      <Shell>
        {error ? (
          <Notice
            icon={<AlertTriangle size={22} className="text-text-accent" aria-hidden />}
            title="Couldn’t load"
            body={error}
            action={
              <button type="button" onClick={() => void refresh()} className={secondaryButton}>
                <RefreshCw size={14} aria-hidden /> Retry
              </button>
            }
          />
        ) : (
          <div className="flex justify-center py-16" aria-label="Loading">
            <Loader2 size={22} className="animate-spin text-text-tertiary" aria-hidden />
          </div>
        )}
      </Shell>
    );
  }

  if (status.disabled) {
    return (
      <Shell>
        <Notice
          icon={<KeyRound size={22} className="text-status-offline" aria-hidden />}
          title="Login disabled"
          body="Ask an admin to enable it."
        />
      </Shell>
    );
  }

  return (
    <Shell>
      {/* Remounts when setup state changes (setup done in another tab, admin reset). */}
      <SignIn key={status.enrolled ? "quick" : "enroll"} enrolled={status.enrolled} ttlMs={status.ttlMs} onUnlocked={refresh} />
    </Shell>
  );
}

function SignIn({
  enrolled,
  ttlMs,
  onUnlocked,
}: {
  enrolled: boolean;
  ttlMs: number;
  onUnlocked: () => Promise<void>;
}) {
  const [step, setStep] = useState<Step>(enrolled ? { kind: "quick" } : { kind: "loading" });
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<CodePhase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [copied, setCopied] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);
  const started = useRef(false);
  const errorId = useId();
  const hours = Math.round(ttlMs / 3_600_000);
  const ttlLabel = hours >= 1 ? `${hours} hour${hours === 1 ? "" : "s"}` : `${Math.round(ttlMs / 60_000)} minutes`;

  // A fresh QR code (and secret) for setting up the authenticator.
  const startEnroll = useCallback(async () => {
    setStep({ kind: "loading" });
    setCode("");
    setShowKey(false);
    try {
      setStep({ kind: "enroll", ...(await vaultEnroll()) });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t load the QR code");
      // Finished in another tab meanwhile: only the code is needed now.
      if (apiErrorCode(err) === "already_enrolled") await onUnlocked();
    }
  }, [onUnlocked]);

  useEffect(() => {
    if (enrolled || started.current) return;
    started.current = true;
    void startEnroll();
  }, [enrolled, startEnroll]);

  useEffect(() => {
    if (step.kind !== "loading") codeRef.current?.focus();
  }, [step.kind]);

  async function submitCode(value: string) {
    if (busy || step.kind === "loading") return;
    if (!/^\d{6}$/.test(value)) {
      setError("Enter all 6 digits");
      return;
    }
    setBusy(true);
    setError(null);
    setPhase("verifying");
    const startedAt = Date.now();
    // Let the ring turn for a moment, even when the server answers instantly.
    const spinFloor = () => wait(MIN_SPIN_MS - (Date.now() - startedAt));
    try {
      if (step.kind === "quick") await vaultQuickUnlock(value);
      else await vaultVerify(step.challengeId, value);
      await spinFloor();
      setPhase("success");
      await wait(SUCCESS_HOLD_MS);
      await onUnlocked();
    } catch (err) {
      await spinFloor();
      setPhase("error");
      setCode("");
      const reason = apiErrorCode(err);
      setError(reason === "invalid_code" ? "Wrong code. Try the new one in your app." : err instanceof Error ? err.message : "Couldn’t verify");
      // The QR code timed out (5 min) or the backend restarted: show a new one.
      if (reason === "challenge_expired") void startEnroll();
      // Setup state changed underneath (other tab, admin reset): re-read it.
      else if (reason === "enroll_required" || reason === "already_enrolled") await onUnlocked();
      setBusy(false);
      codeRef.current?.focus();
    }
  }

  const setup = step.kind !== "quick";
  const ready = code.length === 6 && !busy;
  const done = phase === "success";

  return (
    <div className="w-full max-w-md rounded-2xl border border-border-subtle bg-bg-surface px-6 py-8 sm:px-9 sm:py-10">
      <div className="flex flex-col items-center text-center">
        <span
          className={clsx(
            "inline-flex h-12 w-12 items-center justify-center rounded-xl border bg-bg-elevated transition-colors duration-300",
            done ? "border-status-online/50 text-status-online" : "border-border-subtle text-text-accent",
          )}
        >
          {done ? <ShieldCheck size={22} aria-hidden /> : setup ? <Smartphone size={22} aria-hidden /> : <ShieldCheck size={22} aria-hidden />}
        </span>
        <p className="mt-4 text-[13px] font-medium text-text-tertiary">Credentials vault</p>
        <h1 className="mt-1 text-2xl font-semibold leading-tight tracking-tight text-text-primary" aria-live="polite">
          {done ? "Verified successfully" : phase === "verifying" ? "Verifying…" : setup ? "Set up authenticator" : "Enter your code"}
        </h1>
        <p className="mt-2 max-w-xs text-sm text-text-tertiary">
          {done
            ? `Vault unlocked for ${ttlLabel}.`
            : setup
              ? "Scan this code with Google Authenticator, Microsoft Authenticator or Authy."
              : `From your authenticator app. Stays unlocked for ${ttlLabel}.`}
        </p>
      </div>

      {step.kind === "loading" ? (
        <div className="mt-6 flex flex-col items-center gap-3 text-center">
          {error ? (
            <>
              <p role="alert" className="text-sm text-status-offline">
                {error}
              </p>
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  void startEnroll();
                }}
                className={secondaryButton}
              >
                <RefreshCw size={14} aria-hidden /> Try again
              </button>
            </>
          ) : (
            // Same footprint as the QR code, so nothing jumps when it arrives.
            <div className="flex h-[228px] w-[228px] items-center justify-center rounded-2xl border border-border-subtle bg-bg-elevated">
              <Loader2 size={22} className="animate-spin text-text-tertiary" aria-label="Loading QR code" />
            </div>
          )}
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitCode(code);
          }}
          noValidate
          className="mt-7 space-y-6"
        >
          {step.kind === "enroll" && (
            <div className="flex flex-col items-center gap-3">
              {/* A framed white tile: the QR keeps its quiet zone and a clear
                  edge on the dark card and on the white light-mode card. */}
              <div className="rounded-2xl border border-border-subtle bg-bg-elevated p-3">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={step.qr}
                  alt={`QR code for ${step.issuer} (${step.account})`}
                  width={200}
                  height={200}
                  className="block rounded-lg bg-white p-2"
                />
              </div>
              {showKey ? (
                // For a phone that can't scan its own screen.
                <div className="w-full rounded-lg border border-border-subtle bg-bg-base px-3 py-2">
                  <div className="flex items-center gap-2">
                    <code className="flex-1 font-mono text-[13px] text-text-primary break-all tracking-wider">
                      {step.secret.match(/.{1,4}/g)?.join(" ")}
                    </code>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(step.secret).then(() => {
                          setCopied(true);
                          window.setTimeout(() => setCopied(false), 1500);
                        });
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium text-text-secondary hover:bg-bg-elevated hover:text-text-primary"
                    >
                      {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                      {copied ? "Copied" : "Copy"}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowKey(true)}
                  className="text-[13px] font-medium text-text-accent hover:underline"
                >
                  Can’t scan? Use a key
                </button>
              )}
            </div>
          )}

          <div>
            {setup && (
              <p className="mb-3 text-center text-sm font-medium text-text-secondary">
                Then enter the 6-digit code it shows
              </p>
            )}
            <CodeInput
              ref={codeRef}
              id="vault-code"
              label="6-digit code"
              value={code}
              onChange={(v) => {
                setCode(v);
                if (error) setError(null);
                if (phase === "error") setPhase("idle");
              }}
              onComplete={(v) => void submitCode(v)}
              invalid={!!error}
              describedBy={error ? errorId : undefined}
              phase={phase}
            />
            <p
              id={errorId}
              role="alert"
              aria-live="polite"
              className="mt-2 text-center text-[13px] text-status-offline empty:hidden"
            >
              {error}
            </p>
          </div>

          <button
            type="submit"
            disabled={!ready}
            className={clsx(
              "inline-flex w-full h-11 items-center justify-center gap-2 rounded-lg text-[15px] font-semibold transition-colors",
              done
                ? "bg-status-online text-bg-base"
                : ready || busy
                  ? "bg-text-accent text-bg-base hover:opacity-90"
                  : "cursor-not-allowed border border-border-subtle bg-bg-elevated text-text-disabled",
            )}
          >
            {done ? (
              <Check size={16} strokeWidth={3} aria-hidden />
            ) : (
              busy && <Loader2 size={15} className="animate-spin" aria-hidden />
            )}
            {done ? "Verified & secured" : busy ? "Checking…" : setup ? "Verify" : "Unlock"}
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
