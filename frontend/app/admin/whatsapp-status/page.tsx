"use client";

// WhatsApp connection-state page.
//
// Three concerns merged into one admin view:
//   1. Live status badge — Connected / Stale / Disconnected / Logged Out
//   2. QR recovery — if Baileys is yielding a fresh QR, show it big enough to scan
//   3. Recent connection events table — the timeline backing wa_connection_events
//
// Realtime: subscribes to the `wa_alert` socket event so disconnect/logout
// banners appear without the user reloading. /api/system/health polled every
// 3s as a defensive fallback.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  Wifi,
  WifiOff,
  AlertTriangle,
  RefreshCcw,
  QrCode,
  Activity,
  ShieldCheck,
  ShieldAlert,
  LogOut,
  Smartphone,
} from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { getJSON, postJSON } from "@/lib/api";
import { getSocket } from "@/lib/socket";
import { useCompanySession } from "@/lib/company-session";

type Health = {
  ts: number;
  whatsapp: "connected" | "disconnected";
  phoneNumber: string | null;
  sessions: number;
  database: "connected" | "down" | "disabled";
  socketClients: number;
  lastMessage: number | null;
  lastEvent: number | null;
  reconnectCount: number;
  pendingMedia: number;
  watchdog: "healthy" | "stale";
  messagesToday: number;
};

type ConnectionEvent = {
  id: number;
  status:
    | "qr_emitted"
    | "connecting"
    | "connected"
    | "disconnected"
    | "logged_out"
    | "long_disconnect";
  reason: string | null;
  startedAt: string;
  endedAt: string | null;
  metadata: Record<string, unknown> | null;
};

type Alert =
  | { type: "disconnect"; sessionId: string; duration: number; connected: boolean; ts: number }
  | { type: "logout"; sessionId: string; reason: string | null; ts: number };

const POLL_HEALTH_MS = 3_000;
const POLL_EVENTS_MS = 10_000;

function fmtTs(s: string | number | null | undefined) {
  if (!s) return "—";
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString();
}

function fmtAgo(s: string | number | null | undefined) {
  if (!s) return "—";
  const ms = typeof s === "number" ? s : new Date(s).getTime();
  if (!Number.isFinite(ms)) return "—";
  const diff = Math.max(0, Date.now() - ms);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec}s ago`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return fmtTs(s);
}

function fmtDuration(ms: number | null | undefined) {
  if (!ms || ms < 0) return "—";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

const STATUS_META: Record<
  ConnectionEvent["status"],
  { label: string; tone: "ok" | "warn" | "bad" | "neutral"; Icon: typeof Wifi }
> = {
  qr_emitted: { label: "QR emitted", tone: "warn", Icon: QrCode },
  connecting: { label: "Connecting", tone: "warn", Icon: RefreshCcw },
  connected: { label: "Connected", tone: "ok", Icon: Wifi },
  disconnected: { label: "Disconnected", tone: "bad", Icon: WifiOff },
  logged_out: { label: "Logged out", tone: "bad", Icon: LogOut },
  long_disconnect: { label: "Long disconnect", tone: "bad", Icon: AlertTriangle },
};

function toneClasses(tone: "ok" | "warn" | "bad" | "neutral") {
  switch (tone) {
    case "ok":
      return "text-status-online";
    case "warn":
      return "text-text-accent";
    case "bad":
      return "text-status-offline";
    default:
      return "text-text-secondary";
  }
}

function dotClasses(tone: "ok" | "warn" | "bad" | "neutral") {
  switch (tone) {
    case "ok":
      return "bg-status-online";
    case "warn":
      return "bg-text-accent";
    case "bad":
      return "bg-status-offline";
    default:
      return "bg-text-tertiary";
  }
}

export default function WhatsAppStatusPage() {
  const { user } = useAuth();
  const company = useCompanySession();
  const [health, setHealth] = useState<Health | null>(null);
  const [events, setEvents] = useState<ConnectionEvent[]>([]);
  const [alert, setAlert] = useState<Alert | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [, setTick] = useState(0);
  const isAdmin = user?.role === "admin";

  // Polls
  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    async function pollHealth() {
      try {
        const h = await getJSON<Health>("/api/system/health");
        if (alive) {
          setHealth(h);
          setErr(null);
        }
      } catch (e: any) {
        if (alive) setErr(e?.body?.error || e?.message || "health poll failed");
      }
    }
    pollHealth();
    const t = setInterval(pollHealth, POLL_HEALTH_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [isAdmin]);

  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    async function pollEvents() {
      try {
        const rows = await getJSON<ConnectionEvent[]>(
          "/api/wa/company/connection-events?limit=50"
        );
        if (alive) setEvents(rows);
      } catch {
        /* swallow — live socket alerts also keep this fresh */
      }
    }
    pollEvents();
    const t = setInterval(pollEvents, POLL_EVENTS_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [isAdmin]);

  // Re-render every 5s so "n seconds ago" labels stay fresh between polls.
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 5_000);
    return () => clearInterval(t);
  }, []);

  // Live alert subscription. Surfaces a banner immediately on long-disconnect
  // and logged-out events without waiting for the next poll cycle.
  useEffect(() => {
    if (!isAdmin) return;
    const s = getSocket();
    if (!s) return;
    const onAlert = (a: Alert) => setAlert(a);
    s.on("wa_alert", onAlert);
    return () => {
      s.off("wa_alert", onAlert);
    };
  }, [isAdmin]);

  const overallTone: "ok" | "warn" | "bad" =
    !health
      ? "warn"
      : health.whatsapp === "connected" && health.watchdog === "healthy"
        ? "ok"
        : health.whatsapp === "connected"
          ? "warn"
          : "bad";

  const loggedOut = useMemo(
    () => events[0]?.status === "logged_out",
    [events]
  );

  const reconnect = useCallback(async () => {
    if (reconnecting) return;
    setReconnecting(true);
    try {
      await postJSON("/api/wa/company/connect", {});
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "reconnect failed");
    } finally {
      setReconnecting(false);
    }
  }, [reconnecting]);

  if (!isAdmin) {
    return (
      <div className="p-8 text-text-tertiary">
        Admin role required to view WhatsApp status.
      </div>
    );
  }

  return (
    <div className="p-6 max-w-[1100px] mx-auto">
      <header className="flex items-end justify-between gap-4 mb-6 pb-3 border-b border-border-subtle">
        <div>
          <div className="flex items-center gap-2 text-text-tertiary text-[12px] uppercase tracking-wider mb-1">
            <Smartphone size={14} /> Operations
          </div>
          <h1 className="text-[26px] font-semibold text-text-primary">
            WhatsApp Status
          </h1>
          <p className="text-text-tertiary text-[14px]">
            Live connection state, recent transitions, and QR recovery.
          </p>
        </div>
        <div className="text-right text-text-tertiary text-[12px]">
          {health ? <div>polled: {fmtAgo(health.ts)}</div> : <div>—</div>}
          {err && (
            <div className="text-status-offline flex items-center gap-1 mt-1">
              <AlertTriangle size={12} /> {err}
            </div>
          )}
        </div>
      </header>

      {alert && (
        <div
          className={clsx(
            "mb-4 rounded-lg border p-3 flex items-start gap-3",
            alert.type === "logout"
              ? "border-status-offline/40 bg-status-offline/10 text-status-offline"
              : "border-text-accent/40 bg-text-accent/10 text-text-accent"
          )}
        >
          {alert.type === "logout" ? (
            <LogOut size={18} className="mt-0.5 shrink-0" />
          ) : (
            <AlertTriangle size={18} className="mt-0.5 shrink-0" />
          )}
          <div className="flex-1 min-w-0 text-[13px]">
            <div className="font-semibold">
              {alert.type === "logout"
                ? "WhatsApp logged out"
                : "WhatsApp disconnected"}
            </div>
            <div className="opacity-90">
              {alert.type === "logout"
                ? `Reason: ${alert.reason || "unknown"}. QR rescan required.`
                : `Duration: ${fmtDuration(alert.duration)}. Messages during this period may require sync verification.`}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setAlert(null)}
            className="text-[12px] underline opacity-80 hover:opacity-100"
          >
            dismiss
          </button>
        </div>
      )}

      {/* Status block */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
        <div className="rounded-lg border border-border-subtle bg-bg-surface p-4 flex flex-col gap-2">
          <div className="flex items-center gap-2 text-text-tertiary text-[12px] uppercase tracking-wider">
            {overallTone === "ok" ? (
              <ShieldCheck size={14} />
            ) : (
              <ShieldAlert size={14} />
            )}
            Overall
          </div>
          <div
            className={clsx(
              "flex items-center gap-2 text-[22px] font-semibold",
              toneClasses(overallTone)
            )}
          >
            <span
              className={clsx("w-2.5 h-2.5 rounded-full", dotClasses(overallTone))}
            />
            {!health
              ? "—"
              : loggedOut
                ? "Logged out"
                : health.whatsapp === "connected"
                  ? health.watchdog === "healthy"
                    ? "Connected"
                    : "Stale"
                  : "Disconnected"}
          </div>
          <div className="text-text-tertiary text-[12px]">
            {health?.phoneNumber || "no paired number"}
          </div>
        </div>

        <div className="rounded-lg border border-border-subtle bg-bg-surface p-4 flex flex-col gap-2">
          <div className="text-text-tertiary text-[12px] uppercase tracking-wider">
            Last received message
          </div>
          <div className="text-[18px] font-semibold text-text-primary">
            {fmtAgo(health?.lastMessage)}
          </div>
          <div className="text-text-tertiary text-[12px]">
            {fmtTs(health?.lastMessage)}
          </div>
        </div>

        <div className="rounded-lg border border-border-subtle bg-bg-surface p-4 flex flex-col gap-2">
          <div className="text-text-tertiary text-[12px] uppercase tracking-wider">
            Reconnects (boot)
          </div>
          <div className="text-[18px] font-semibold text-text-primary">
            {health?.reconnectCount ?? "—"}
          </div>
          <div className="text-text-tertiary text-[12px]">
            messages today: {health?.messagesToday ?? "—"}
          </div>
        </div>
      </section>

      {/* QR recovery block */}
      {(loggedOut || (!health?.phoneNumber && company?.state?.qr)) && (
        <section className="mb-6 rounded-lg border border-text-accent/40 bg-bg-surface p-5">
          <div className="flex items-center gap-2 text-text-accent text-[13px] uppercase tracking-wider mb-2">
            <QrCode size={16} /> Scan to re-pair
          </div>
          <div className="flex flex-col md:flex-row md:items-center gap-5">
            {company?.state?.qr ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={company.state.qr}
                alt="WhatsApp pairing QR"
                className="w-56 h-56 rounded-md bg-text-primary p-2"
              />
            ) : (
              <div className="w-56 h-56 rounded-md border border-border-subtle bg-bg-base flex items-center justify-center text-text-tertiary text-[12px] text-center px-3">
                Waiting for QR. Click Reconnect if it doesn't appear within
                10 seconds.
              </div>
            )}
            <div className="flex-1 min-w-0 space-y-2 text-[13px] text-text-secondary">
              <div>
                <strong className="text-text-primary">Status:</strong>{" "}
                {loggedOut ? "Logged out" : "Awaiting first pair"}
              </div>
              {events[0]?.reason && (
                <div>
                  <strong className="text-text-primary">Reason:</strong>{" "}
                  {events[0].reason}
                </div>
              )}
              <div>
                <strong className="text-text-primary">Offline duration:</strong>{" "}
                {fmtAgo(health?.lastEvent)}
              </div>
              <div>
                <strong className="text-text-primary">Last message:</strong>{" "}
                {fmtAgo(health?.lastMessage)}
              </div>
              <button
                type="button"
                onClick={reconnect}
                disabled={reconnecting}
                className="mt-2 inline-flex items-center gap-2 px-3 py-2 rounded-md bg-text-accent text-bg-base text-[13px] font-semibold disabled:opacity-50"
              >
                <RefreshCcw size={14} />
                {reconnecting ? "Reconnecting…" : "Reconnect"}
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Events timeline */}
      <section>
        <h2 className="text-[16px] font-semibold text-text-primary mb-3 flex items-center gap-2">
          <Activity size={16} /> Recent connection events
        </h2>
        <div className="rounded-lg border border-border-subtle bg-bg-surface overflow-x-auto">
          <table className="w-full text-[13px] min-w-[640px]">
            <thead>
              <tr className="text-text-tertiary text-[11px] uppercase tracking-wider bg-bg-base">
                <th className="text-left px-4 py-2 w-[180px]">When</th>
                <th className="text-left px-4 py-2 w-[160px]">Status</th>
                <th className="text-left px-4 py-2">Reason</th>
                <th className="text-right px-4 py-2 w-[120px]">Duration</th>
              </tr>
            </thead>
            <tbody>
              {events.map((ev) => {
                const meta = STATUS_META[ev.status] || STATUS_META.disconnected;
                const startedMs = new Date(ev.startedAt).getTime();
                const endedMs = ev.endedAt
                  ? new Date(ev.endedAt).getTime()
                  : null;
                const dur = endedMs ? endedMs - startedMs : null;
                return (
                  <tr
                    key={ev.id}
                    className="border-t border-border-subtle text-text-secondary"
                  >
                    <td className="px-4 py-2 align-top">
                      <div className="text-text-primary">
                        {fmtAgo(ev.startedAt)}
                      </div>
                      <div className="text-text-tertiary text-[11px]">
                        {fmtTs(ev.startedAt)}
                      </div>
                    </td>
                    <td className="px-4 py-2 align-top">
                      <span
                        className={clsx(
                          "inline-flex items-center gap-1.5",
                          toneClasses(meta.tone)
                        )}
                      >
                        <span
                          className={clsx(
                            "w-2 h-2 rounded-full",
                            dotClasses(meta.tone)
                          )}
                        />
                        {meta.label}
                      </span>
                    </td>
                    <td className="px-4 py-2 align-top break-words">
                      {ev.reason || (
                        <span className="text-text-tertiary">—</span>
                      )}
                    </td>
                    <td className="px-4 py-2 align-top text-right">
                      {dur != null ? fmtDuration(dur) : (
                        <span className="text-text-tertiary">open</span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {events.length === 0 && (
                <tr>
                  <td
                    colSpan={4}
                    className="px-4 py-6 text-center text-text-tertiary"
                  >
                    No connection events yet. Records will appear after the
                    first state change (pair, disconnect, reconnect).
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
