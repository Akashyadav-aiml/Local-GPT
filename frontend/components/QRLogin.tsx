"use client";
import { useEffect, useRef, useState } from "react";
import { Smartphone, RefreshCw, Lock, MessageSquare, Settings } from "lucide-react";
import { useSocketEvent } from "@/lib/realtime";
import { getJSON, postJSON } from "@/lib/api";

/**
 * Classic WhatsApp-Web-style pairing screen.
 *
 *  Left: 4-step "how to link" guide with phone-platform hints.
 *  Right: centered QR (white card on dark surface), live-updates via
 *  `qr` socket events, idle-polled as a fallback so a missed event can't
 *  leave the user staring at a stale code.
 *
 *  onReady() fires once Baileys reports `connection: open` for this
 *  session — the parent uses it to close the pairing overlay and reveal
 *  the chat list.
 */
export default function QRLogin({
  sessionId,
  onReady,
}: {
  sessionId: string;
  onReady: () => void;
}) {
  const [qr, setQr] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Server-side session status ('resuming' | 'connecting' | 'pending' | ...).
  // A session that already holds valid creds is RESUMING, not pairing — no QR
  // will ever be emitted for it, because Baileys only produces one when there
  // is no session to restore. Without this the pane sat on "Generating QR…"
  // forever and told the admin to scan a code that could not appear.
  const [sessionStatus, setSessionStatus] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // QR polling as a safety net. Socket events should be primary; this
  // catches the case where a tab opened mid-rotation missed the emit.
  useEffect(() => {
    if (!sessionId) return;
    let alive = true;
    let timer: any = null;
    const poll = async () => {
      try {
        // Pull company session state (auto-creates pairing row for admins).
        const s = await getJSON<{
          paired: boolean;
          connected: boolean;
          qr: string | null;
          hasQR: boolean;
          status?: string | null;
        }>("/api/wa/company");
        if (!alive) return;
        setError(null);
        setSessionStatus(s.status ?? null);
        if (s.connected) {
          onReady();
          return;
        }
        if (s.qr) setQr(s.qr);
      } catch {
        if (!alive) return;
        setError("Backend unreachable. Try again.");
      } finally {
        if (alive) timer = setTimeout(poll, 5000);
      }
    };
    poll();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [sessionId, onReady]);

  useSocketEvent<{ qr: string; sessionId?: string }>(
    "qr",
    (p) => {
      if (p?.sessionId && p.sessionId !== sessionId) return;
      const dataUrl = typeof p === "string" ? p : p?.qr;
      if (!dataUrl) return;
      setQr(dataUrl);
    },
    [sessionId]
  );

  useSocketEvent<{ connected: boolean; sessionId?: string }>(
    "status",
    (s) => {
      if (s?.sessionId && s.sessionId !== sessionId) return;
      if (s?.connected) onReady();
    },
    [sessionId]
  );

  useSocketEvent<{ sessionId?: string }>(
    "ready",
    (p) => {
      if (p?.sessionId && p.sessionId !== sessionId) return;
      onReady();
    },
    [sessionId]
  );

  async function onRefresh() {
    if (refreshing || !sessionId) return;
    setRefreshing(true);
    setQr(null);
    setError(null);
    try {
      await postJSON("/api/wa/company/refresh-qr", {});
    } catch (e: any) {
      setError(e?.message || "refresh failed");
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }

  // Reconnecting, not pairing: the server still holds valid creds and is
  // retrying the handshake. Showing "scan this QR" here is actively wrong —
  // there is nothing to scan, and a destructive re-pair would wipe history.
  const reconnecting =
    !qr && (sessionStatus === "resuming" || sessionStatus === "connecting");

  if (reconnecting) {
    return (
      <div className="flex-1 flex items-center justify-center bg-wa-panel overflow-y-auto">
        <div className="w-full max-w-md px-6 py-8 flex flex-col items-center text-center">
          <RefreshCw size={28} className="animate-spin text-text-accent mb-4" />
          <h2 className="text-[20px] font-light text-wa-text tracking-tight mb-2">
            Connecting to WhatsApp…
          </h2>
          <p className="text-[13px] text-wa-text-muted leading-relaxed">
            WhatsApp is currently refusing connections from this server, so the
            portal is retrying automatically. This is a temporary limit on
            WhatsApp&apos;s side and normally clears on its own.
          </p>
          <p className="mt-3 text-[13px] text-wa-text-muted leading-relaxed">
            If a pairing code is required, it will appear here automatically —
            there is nothing to scan until then.
          </p>
          <p className="mt-4 text-[12px] text-text-disabled">
            Please don&apos;t press Disconnect or Repair while this is showing.
          </p>
          {error && (
            <p className="mt-4 text-[12px] text-red-400">{error}</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex items-center justify-center bg-wa-panel overflow-y-auto">
      <div className="w-full max-w-3xl px-6 py-8 grid grid-cols-1 md:grid-cols-[1fr_auto] gap-8 items-center">
        {/* steps */}
        <div className="text-left">
          <h2 className="text-[22px] md:text-[26px] font-light text-wa-text tracking-tight mb-2">
            Use 4XBO Support on your phone
          </h2>
          <p className="text-[13px] text-wa-text-muted mb-6">
            Pair your WhatsApp to start sending and receiving messages here.
          </p>
          <ol className="space-y-3 text-[13.5px] text-wa-text leading-relaxed">
            <Step n={1}>
              Open <strong>WhatsApp</strong> on your phone.
            </Step>
            <Step n={2}>
              Tap <Settings size={13} className="inline text-wa-text-muted mx-0.5" />{" "}
              <strong>Settings</strong> on iPhone, or{" "}
              <span className="inline-block w-1 h-1 rounded-full bg-wa-text-muted align-middle mx-0.5" />
              <span className="inline-block w-1 h-1 rounded-full bg-wa-text-muted align-middle mx-0.5" />
              <span className="inline-block w-1 h-1 rounded-full bg-wa-text-muted align-middle mx-0.5" />{" "}
              <strong>Menu</strong> on Android.
            </Step>
            <Step n={3}>
              Tap <strong>Linked devices</strong> →{" "}
              <strong>Link a device</strong>.
            </Step>
            <Step n={4}>
              Point your phone at this screen to scan the code.
            </Step>
          </ol>

          <div className="mt-6 flex items-center gap-1.5 text-[12px] text-wa-text-muted">
            <Lock size={11} />
            <span>End-to-end encrypted. Your messages stay between your devices.</span>
          </div>
        </div>

        {/* qr card */}
        <div className="flex flex-col items-center">
          <div className="relative rounded-xl p-4 bg-white shadow-2xl">
            {qr ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={qr}
                alt="WhatsApp pairing QR"
                width={240}
                height={240}
                className="block"
              />
            ) : (
              <div className="w-[240px] h-[240px] flex items-center justify-center text-[12px] text-text-disabled bg-bg-elevated rounded">
                <div className="flex flex-col items-center gap-2">
                  <RefreshCw size={20} className="animate-spin text-text-tertiary" />
                  <span>Generating QR…</span>
                </div>
              </div>
            )}
            {refreshing && qr && (
              <div className="absolute inset-0 rounded-xl bg-white/70 backdrop-blur-sm flex items-center justify-center">
                <RefreshCw size={22} className="animate-spin text-text-accent" />
              </div>
            )}
          </div>

          <button
            onClick={onRefresh}
            disabled={refreshing}
            className="mt-4 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12px] font-medium text-wa-text-muted hover:bg-wa-hover hover:text-wa-text transition-colors disabled:opacity-50"
            type="button"
          >
            <RefreshCw size={12} className={refreshing ? "animate-spin" : ""} />
            {refreshing ? "Refreshing…" : "Refresh code"}
          </button>

          <div className="mt-2 flex items-center gap-1.5 text-[11px] text-wa-text-muted">
            <Smartphone size={11} />
            <span>Waiting for scan…</span>
          </div>

          {error && (
            <p className="mt-3 text-[12px] text-status-offline max-w-[260px] text-center leading-snug">
              {error}
            </p>
          )}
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
