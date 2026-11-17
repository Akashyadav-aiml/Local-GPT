"use client";
// Admin pairing screen for the company Telegram account (docs/telegram-inbox-plan.md §1–2).
// Same layout as the WhatsApp pairing screen (steps left, QR tile right), but
// its own component: QRLogin.tsx stays WhatsApp-only.

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, KeyRound, Loader2, Phone, RefreshCw, Smartphone } from "lucide-react";
import { useSocketEvent } from "@/lib/realtime";
import {
  cancelPairing,
  getPairingStatus,
  startPhonePairing,
  startQrPairing,
  submitPassword,
  submitPhoneCode,
  tgErrorText,
  type TgPairing,
} from "@/lib/telegram";

const POLL_MS = 3000;
/** States in which the server is working on a login and pushes updates. */
const LIVE: Record<TgPairing["state"], boolean> = {
  idle: false,
  starting: true,
  qr: true,
  code_sent: true,
  password_needed: true,
  connected: false,
  error: false,
};

export function TgConnect({
  onConnected,
  onBack,
  onChangeApp,
}: {
  onConnected: () => void;
  onBack?: () => void;
  /** Re-opens the app setup form; offered when Telegram refused the portal's api_id/api_hash. */
  onChangeApp?: () => void;
}) {
  const [pairing, setPairing] = useState<TgPairing | null>(null);
  const [mode, setMode] = useState<"qr" | "phone">("qr");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A pairing this screen started went back to idle: the 3-minute timeout.
  const [expired, setExpired] = useState(false);
  const startedRef = useRef(false);
  const connectedRef = useRef(false);

  const apply = useCallback(
    (p: TgPairing | null | undefined) => {
      if (!p || !p.state) return;
      setPairing(p);
      if (p.state === "idle" && startedRef.current) setExpired(true);
      if (p.state === "connected" && !connectedRef.current) {
        connectedRef.current = true;
        onConnected();
      }
    },
    [onConnected],
  );

  const startQr = useCallback(async () => {
    setBusy(true);
    setError(null);
    setExpired(false);
    try {
      startedRef.current = true;
      apply(await startQrPairing());
    } catch (e) {
      setError(tgErrorText(e, "Couldn't start the login."));
    } finally {
      setBusy(false);
    }
  }, [apply]);

  // On open: pick up a running pairing, or start one.
  useEffect(() => {
    let alive = true;
    getPairingStatus()
      .then((p) => {
        if (!alive) return;
        if (p.state === "idle" || p.state === "error") {
          startQr();
          return;
        }
        startedRef.current = true;
        apply(p);
        if (p.state === "code_sent") setMode("phone");
      })
      .catch((e) => {
        if (alive) setError(tgErrorText(e, "Couldn't reach the server."));
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useSocketEvent<TgPairing>("tg:pairing", (p) => apply(p), [apply]);

  // Fallback when the socket is down: poll while a login is in progress.
  const live = pairing ? LIVE[pairing.state] === true : false;
  useEffect(() => {
    if (!live) return;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      getPairingStatus().then(apply).catch(() => {});
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [live, apply]);

  const cancel = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await cancelPairing();
      startedRef.current = false;
      setExpired(false);
      setPairing({ state: "idle" });
      setMode("qr");
    } catch (e) {
      setError(tgErrorText(e));
    } finally {
      setBusy(false);
    }
  }, []);

  const state = pairing?.state ?? "starting";
  const header = (
    <div className="flex items-center gap-2 mb-2">
      {onBack && (
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to chats"
          title="Back to chats"
          className="p-1.5 -ml-1.5 rounded-md text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors"
        >
          <ArrowLeft size={18} />
        </button>
      )}
      <h2 className="text-[22px] md:text-[26px] font-light text-wa-text tracking-tight">Connect Telegram</h2>
    </div>
  );

  if (state === "password_needed") {
    return (
      <Shell>
        <div className="w-full max-w-sm">
          {header}
          <PasswordStep hint={pairing?.passwordHint ?? null} onDone={apply} onCancel={cancel} cancelBusy={busy} />
        </div>
      </Shell>
    );
  }

  if (mode === "phone" || state === "code_sent") {
    return (
      <Shell>
        <div className="w-full max-w-sm">
          {header}
          <PhoneStep
            pairing={pairing}
            onDone={apply}
            onBack={() => {
              setMode("qr");
              if (!pairing || !LIVE[pairing.state] || pairing.state === "code_sent") startQr();
            }}
            onCancel={cancel}
            cancelBusy={busy}
          />
        </div>
      </Shell>
    );
  }

  const showRestart = state === "idle" || state === "error";
  const message =
    state === "error"
      ? pairing?.error || "The login didn't work. Try again."
      : expired && state === "idle"
        ? "Code expired."
        : error;

  return (
    <Shell>
      <div className="w-full max-w-3xl grid grid-cols-1 md:grid-cols-[1fr_auto] gap-8 items-center">
        <div className="text-left">
          {header}
          <p className="text-[13px] text-wa-text-muted mb-6">
            Link the company Telegram account to read and answer its chats here.
          </p>
          <ol className="space-y-3 text-[13.5px] text-wa-text leading-relaxed">
            <Step n={1}>
              Open <strong>Telegram</strong> on your phone.
            </Step>
            <Step n={2}>
              Go to <strong>Settings</strong> → <strong>Devices</strong>.
            </Step>
            <Step n={3}>
              Tap <strong>Link Desktop Device</strong>.
            </Step>
            <Step n={4}>Point the phone at this code.</Step>
          </ol>
          <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-wa-text-muted">
            <span>The code refreshes by itself.</span>
            <button
              type="button"
              onClick={() => {
                setError(null);
                setMode("phone");
              }}
              className="inline-flex items-center gap-1 font-medium text-text-accent hover:underline"
            >
              <Phone size={12} />
              Log in by phone number
            </button>
          </div>
        </div>

        <div className="flex flex-col items-center">
          <div className="relative rounded-xl p-4 bg-white shadow-2xl">
            {state === "qr" && pairing?.qr && !showRestart ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={pairing.qr} alt="Telegram login QR code" width={240} height={240} className="block" />
            ) : (
              <div className="w-[240px] h-[240px] flex items-center justify-center text-[12px] text-text-disabled bg-bg-elevated rounded">
                {showRestart ? (
                  <span className="px-6 text-center">
                    {state === "error" ? "Login failed" : expired ? "Code expired" : "No code showing"}
                  </span>
                ) : (
                  <div className="flex flex-col items-center gap-2">
                    <RefreshCw size={20} className="animate-spin text-text-tertiary" />
                    <span>Generating code…</span>
                  </div>
                )}
              </div>
            )}
          </div>

          {showRestart ? (
            <button
              type="button"
              onClick={startQr}
              disabled={busy}
              className="mt-4 inline-flex items-center gap-1.5 h-9 px-4 rounded-md text-[13px] font-semibold bg-text-accent text-bg-base hover:opacity-90 transition-opacity disabled:opacity-50"
            >
              <RefreshCw size={13} className={busy ? "animate-spin" : ""} />
              Show new code
            </button>
          ) : (
            <>
              <div className="mt-4 flex items-center gap-1.5 text-[11px] text-wa-text-muted">
                <Smartphone size={11} />
                <span>Waiting for scan…</span>
                <Countdown expiresAt={state === "qr" ? pairing?.expiresAt : undefined} />
              </div>
              {LIVE[state] && (
                <button
                  type="button"
                  onClick={cancel}
                  disabled={busy}
                  className="mt-2 px-3 py-1 rounded-md text-[12px] font-medium text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors disabled:opacity-50"
                >
                  Cancel
                </button>
              )}
            </>
          )}

          {message && (
            <p className="mt-3 text-[12px] text-status-offline max-w-[260px] text-center leading-snug">{message}</p>
          )}
          {state === "error" && pairing?.code === "app_rejected" && onChangeApp && (
            <button
              type="button"
              onClick={onChangeApp}
              className="mt-2 text-[12px] font-medium text-text-accent hover:underline"
            >
              Change api_id / api_hash
            </button>
          )}
        </div>
      </div>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="h-full w-full flex items-center justify-center bg-wa-panel overflow-y-auto">
      <div className="w-full px-6 py-8 flex justify-center">{children}</div>
    </div>
  );
}

function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-3">
      <span className="shrink-0 w-6 h-6 rounded-full border border-wa-divider text-wa-text-muted text-[11px] font-semibold flex items-center justify-center tabular-nums">
        {n}
      </span>
      <span className="pt-0.5">{children}</span>
    </li>
  );
}

/** Seconds until this QR rotates (the server swaps it by itself). */
function Countdown({ expiresAt }: { expiresAt?: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresAt) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [expiresAt]);
  if (!expiresAt) return null;
  const left = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return <span className="tabular-nums">· new code in {left}s</span>;
}

const inputCls =
  "w-full h-10 px-3 rounded-md bg-bg-surface border border-border-subtle text-[14px] text-text-primary placeholder:text-text-disabled outline-none focus:border-text-accent";
const primaryCls =
  "inline-flex items-center justify-center gap-1.5 h-9 px-4 rounded-md text-[13px] font-semibold bg-text-accent text-bg-base hover:opacity-90 transition-opacity disabled:opacity-50";
const ghostCls =
  "inline-flex items-center justify-center h-9 px-3 rounded-md text-[13px] font-medium text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors disabled:opacity-50";

function PasswordStep({
  hint,
  onDone,
  onCancel,
  cancelBusy,
}: {
  hint: string | null;
  onDone: (p: TgPairing) => void;
  onCancel: () => void;
  cancelBusy: boolean;
}) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      onDone(await submitPassword(password));
    } catch (err) {
      setError(tgErrorText(err, "Couldn't check the password."));
      inputRef.current?.select();
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="flex items-center gap-2 text-[14px] text-wa-text">
        <KeyRound size={16} className="text-text-accent" />
        <span className="font-medium">Cloud password</span>
      </div>
      <p className="text-[13px] text-wa-text-muted leading-relaxed">
        This account has two-step verification. Enter its Telegram cloud password. It is passed to Telegram and not
        stored.
      </p>
      <input
        ref={inputRef}
        type="password"
        autoFocus
        autoComplete="off"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        placeholder="Password"
        aria-label="Cloud password"
        className={inputCls}
      />
      {hint && <p className="text-[12px] text-wa-text-muted">Hint: {hint}</p>}
      {error && <p className="text-[12px] text-status-offline">{error}</p>}
      <div className="flex items-center gap-2">
        <button type="submit" disabled={!password || busy} className={primaryCls}>
          {busy && <Loader2 size={13} className="animate-spin" />}
          Continue
        </button>
        <button type="button" onClick={onCancel} disabled={cancelBusy || busy} className={ghostCls}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function PhoneStep({
  pairing,
  onDone,
  onBack,
  onCancel,
  cancelBusy,
}: {
  pairing: TgPairing | null;
  onDone: (p: TgPairing) => void;
  onBack: () => void;
  onCancel: () => void;
  cancelBusy: boolean;
}) {
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const codeSent = pairing?.state === "code_sent";

  async function sendPhone(e: React.FormEvent) {
    e.preventDefault();
    if (!phone.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      onDone(await startPhonePairing(phone.trim()));
    } catch (err) {
      setError(tgErrorText(err, "Couldn't send the code."));
    } finally {
      setBusy(false);
    }
  }

  async function sendCode(e: React.FormEvent) {
    e.preventDefault();
    if (!code.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      onDone(await submitPhoneCode(code.trim()));
    } catch (err) {
      setError(tgErrorText(err, "Couldn't check the code."));
    } finally {
      setBusy(false);
    }
  }

  const failed = pairing?.state === "error" ? pairing.error || "The login didn't work. Try again." : null;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 text-[14px] text-wa-text">
        <Phone size={16} className="text-text-accent" />
        <span className="font-medium">Log in by phone number</span>
      </div>
      {codeSent ? (
        <form onSubmit={sendCode} className="space-y-4">
          <p className="text-[13px] text-wa-text-muted leading-relaxed">
            Telegram sent a login code to the Telegram app{pairing?.phone ? ` of ${pairing.phone}` : ""}. Enter it
            here.
          </p>
          <input
            key="code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Login code"
            aria-label="Login code"
            className={inputCls}
          />
          {error && <p className="text-[12px] text-status-offline">{error}</p>}
          <div className="flex items-center gap-2">
            <button type="submit" disabled={!code.trim() || busy} className={primaryCls}>
              {busy && <Loader2 size={13} className="animate-spin" />}
              Continue
            </button>
            <button type="button" onClick={onCancel} disabled={cancelBusy || busy} className={ghostCls}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <form onSubmit={sendPhone} className="space-y-4">
          <p className="text-[13px] text-wa-text-muted leading-relaxed">
            Enter the company account&apos;s phone number with its country code. Telegram sends the code inside the
            Telegram app.
          </p>
          <input
            key="phone"
            type="tel"
            autoComplete="tel"
            autoFocus
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="+1 555 123 4567"
            aria-label="Phone number"
            className={inputCls}
          />
          {(error || failed) && <p className="text-[12px] text-status-offline">{error || failed}</p>}
          <div className="flex items-center gap-2">
            <button type="submit" disabled={!phone.trim() || busy} className={primaryCls}>
              {busy && <Loader2 size={13} className="animate-spin" />}
              Send code
            </button>
          </div>
        </form>
      )}
      <button
        type="button"
        onClick={onBack}
        className="inline-flex items-center gap-1 text-[12px] font-medium text-text-accent hover:underline"
      >
        Use a QR code instead
      </button>
    </div>
  );
}
