"use client";
// One-time setup of the portal's Telegram app (api_id + api_hash from
// my.telegram.org), shown to admins on /telegram until it is set. Telegram
// itself makes the login QR, and only for a registered app, so this comes
// before the QR. The server checks the values with Telegram before saving them
// encrypted; the hash is never sent back. Values in backend/.env win (the page
// then never shows this form).

import { useState } from "react";
import { ExternalLink, Eye, EyeOff, KeyRound, Loader2 } from "lucide-react";
import { saveTelegramApp, tgErrorText } from "@/lib/telegram";

export function TgAppSetup({
  onSaved,
  onCancel,
  currentApiId,
}: {
  onSaved: () => void;
  /** Shown when changing an app that is already set. */
  onCancel?: () => void;
  currentApiId?: number | null;
}) {
  const [apiId, setApiId] = useState(currentApiId ? String(currentApiId) : "");
  const [apiHash, setApiHash] = useState("");
  const [showHash, setShowHash] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const idOk = /^\d{1,10}$/.test(apiId.trim());
  const hashOk = /^[0-9a-fA-F]{32}$/.test(apiHash.trim());

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!idOk || !hashOk) {
      setError("api_id is a number and api_hash is 32 letters and digits. Copy both from my.telegram.org.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await saveTelegramApp(apiId.trim(), apiHash.trim());
      setApiHash("");
      onSaved();
    } catch (err) {
      setError(tgErrorText(err, "Couldn't save. Try again."));
      setBusy(false);
    }
  }

  return (
    <div className="h-full w-full flex items-center justify-center bg-wa-panel overflow-y-auto">
      <div className="w-full px-6 py-8 flex justify-center">
        <div className="w-full max-w-3xl grid grid-cols-1 md:grid-cols-[1fr_340px] gap-8 items-center">
          <div className="text-left">
            <h2 className="text-[22px] md:text-[26px] font-light text-wa-text tracking-tight mb-2">Set up Telegram</h2>
            <p className="text-[13px] text-wa-text-muted mb-6 leading-relaxed">
              One time only, before the QR code. Telegram makes the login QR only for a registered app, so the
              portal needs its own free <strong className="text-wa-text">api_id</strong> and{" "}
              <strong className="text-wa-text">api_hash</strong>. It takes about two minutes.
            </p>
            <ol className="space-y-3 text-[13.5px] text-wa-text leading-relaxed">
              <Step n={1}>
                Open{" "}
                <a
                  href="https://my.telegram.org"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-0.5 font-medium text-text-accent hover:underline"
                >
                  my.telegram.org
                  <ExternalLink size={12} />
                </a>{" "}
                and log in with the <strong>company Telegram number</strong>. The code arrives in the Telegram app.
              </Step>
              <Step n={2}>
                Click <strong>API development tools</strong>.
              </Step>
              <Step n={3}>
                Fill in App title <strong>4XBO Portal</strong>, Short name <strong>xboportal</strong>, Platform{" "}
                <strong>Desktop</strong>, then <strong>Create application</strong>.
              </Step>
              <Step n={4}>
                Copy <strong>App api_id</strong> and <strong>App api_hash</strong> into the form.
              </Step>
            </ol>
          </div>

          <form onSubmit={submit} className="rounded-xl border border-border-subtle bg-bg-surface p-5 space-y-4">
            <div className="flex items-center gap-2 text-[14px] text-wa-text">
              <KeyRound size={16} className="text-text-accent" />
              <span className="font-medium">Portal app</span>
            </div>
            <label className="block space-y-1.5">
              <span className="text-[12px] font-medium text-text-secondary">App api_id</span>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                autoFocus={!currentApiId}
                value={apiId}
                onChange={(e) => setApiId(e.target.value.replace(/\s/g, ""))}
                aria-label="App api_id"
                className={inputCls}
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-[12px] font-medium text-text-secondary">App api_hash</span>
              <div className="relative">
                <input
                  type={showHash ? "text" : "password"}
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus={!!currentApiId}
                  value={apiHash}
                  onChange={(e) => setApiHash(e.target.value.replace(/\s/g, ""))}
                  aria-label="App api_hash"
                  className={`${inputCls} pr-10 font-mono`}
                />
                <button
                  type="button"
                  onClick={() => setShowHash((v) => !v)}
                  aria-label={showHash ? "Hide api_hash" : "Show api_hash"}
                  title={showHash ? "Hide" : "Show"}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 rounded text-text-tertiary hover:text-text-primary hover:bg-bg-elevated transition-colors"
                >
                  {showHash ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </label>
            {error && <p className="text-[12px] text-status-offline leading-snug">{error}</p>}
            <div className="flex items-center gap-2">
              <button type="submit" disabled={busy || !apiId || !apiHash} className={primaryCls}>
                {busy && <Loader2 size={13} className="animate-spin" />}
                {busy ? "Checking with Telegram…" : "Save and show QR"}
              </button>
              {onCancel && (
                <button type="button" onClick={onCancel} disabled={busy} className={ghostCls}>
                  Cancel
                </button>
              )}
            </div>
            <p className="text-[11.5px] text-text-tertiary leading-snug">
              Free. Telegram checks the values first; the api_hash is stored encrypted and never shown again.
            </p>
          </form>
        </div>
      </div>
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

const inputCls =
  "w-full h-10 px-3 rounded-md bg-bg-base border border-border-subtle text-[14px] text-text-primary outline-none focus:border-text-accent";
const primaryCls =
  "inline-flex items-center justify-center gap-1.5 h-9 px-4 rounded-md text-[13px] font-semibold bg-text-accent text-bg-base hover:opacity-90 transition-opacity disabled:opacity-50";
const ghostCls =
  "inline-flex items-center justify-center h-9 px-3 rounded-md text-[13px] font-medium text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors disabled:opacity-50";
