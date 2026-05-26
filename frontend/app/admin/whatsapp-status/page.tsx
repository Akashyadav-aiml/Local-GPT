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

type SessionDrift =
  | "ok"
  | "credsless_connected"
  | "logged_out_pending_repair"
  | "stale_event_loop";

type SessionHealth = {
  sessionId: string;
  credsOnDisk: boolean;
  dbStatus: string;
  baileysConnected: boolean;
  msSinceLastEvent: number | null;
  msSinceLastMessage: number | null;
  drift: SessionDrift;
};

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
  sessionHealth?: Record<string, SessionHealth>;
  drifted?: number;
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
  | { type: "logout"; sessionId: string; reason: string | null; ts: number }
  | { type: "history_gap"; sessionId: string; gapSeconds: number; chunkSize: number; ts: number }
  | { type: "manual_repair_kickoff"; sessionId: string; reason: string | null; ts: number };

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
  const fetchHealth = useCallback(async () => {
    try {
      const h = await getJSON<Health>("/api/system/health");
      setHealth(h);
      setErr(null);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "health poll failed");
    }
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    fetchHealth();
    const t = setInterval(fetchHealth, POLL_HEALTH_MS);
    return () => clearInterval(t);
  }, [isAdmin, fetchHealth]);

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
              : alert.type === "history_gap"
                ? "border-status-warning/40 bg-status-warning/10 text-status-warning"
                : alert.type === "manual_repair_kickoff"
                  ? "border-text-accent/40 bg-text-accent/10 text-text-accent"
                  : "border-text-accent/40 bg-text-accent/10 text-text-accent"
          )}
        >
          {alert.type === "logout" ? (
            <LogOut size={18} className="mt-0.5 shrink-0" />
          ) : alert.type === "history_gap" ? (
            <ShieldAlert size={18} className="mt-0.5 shrink-0" />
          ) : (
            <AlertTriangle size={18} className="mt-0.5 shrink-0" />
          )}
          <div className="flex-1 min-w-0 text-[13px]">
            <div className="font-semibold">
              {alert.type === "logout"
                ? "WhatsApp logged out"
                : alert.type === "history_gap"
                  ? "History gap detected"
                  : alert.type === "manual_repair_kickoff"
                    ? "Manual repair started"
                    : "WhatsApp disconnected"}
            </div>
            <div className="opacity-90">
              {alert.type === "logout"
                ? `Reason: ${alert.reason || "unknown"}. QR rescan required.`
                : alert.type === "history_gap"
                  ? `WhatsApp redelivered messages from ${fmtDuration(
                      alert.gapSeconds * 1000
                    )} ago — the backend was likely offline during that window. Check for missing chats with /api/whatsapp/recover.`
                  : alert.type === "manual_repair_kickoff"
                    ? `An admin started a manual repair (${
                        alert.reason || "drift"
                      }). Pair from the QR pane below.`
                    : `Duration: ${fmtDuration(
                        (alert as any).duration
                      )}. Messages during this period may require sync verification.`}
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

      <DriftBanner health={health} onRepaired={fetchHealth} />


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

// ---------- Drift banner ----------
// Surfaces session-level drift detected server-side by health-detector.js:
// the auto-resume started Baileys but the connection state is misleading
// (creds missing on disk, phone logged the portal out during downtime,
// half-open socket). One-click "Re-pair now" calls /api/whatsapp/repair
// which wipes creds + resets the row to pending, then prompts the admin
// to scan the QR again.
function DriftBanner({
  health,
  onRepaired,
}: {
  health: Health | null;
  onRepaired: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const drifted = useMemo<SessionHealth[]>(() => {
    if (!health?.sessionHealth) return [];
    return Object.values(health.sessionHealth).filter((h) => h.drift !== "ok");
  }, [health]);

  if (!drifted.length) return null;
  // Most deployments only have the single company session. If two ever
  // drifted simultaneously we still render one banner with the count.
  const primary = drifted[0];
  const isWipe =
    primary.drift === "credsless_connected" ||
    primary.drift === "logged_out_pending_repair";

  const title =
    primary.drift === "credsless_connected"
      ? "WhatsApp credentials missing on disk"
      : primary.drift === "logged_out_pending_repair"
        ? "Phone unlinked the portal during downtime"
        : "WhatsApp event loop is stale";

  const detail =
    primary.drift === "credsless_connected"
      ? "The database says the session is connected, but the auth folder is empty on the server. Re-pair the company WhatsApp to restore inbound messages."
      : primary.drift === "logged_out_pending_repair"
        ? "Auth credentials are on disk but the row is pending — usually because WhatsApp was unlinked from the phone while the backend was offline. Re-pair to resume."
        : "No Baileys events for the last few minutes while the connection still claims to be open. Force a reconnect now if the inbox feels stuck.";

  async function repair() {
    setBusy(true);
    setError(null);
    try {
      await postJSON("/api/whatsapp/repair", {});
      setConfirming(false);
      onRepaired();
    } catch (e: any) {
      setError(e?.body?.error || e?.message || "repair failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-4 rounded-lg border border-status-warning/40 bg-status-warning/10 p-3 flex items-start gap-3">
      <ShieldAlert size={18} className="mt-0.5 shrink-0 text-status-warning" />
      <div className="flex-1 min-w-0 text-[13px] text-text-primary">
        <div className="font-semibold">
          {title}
          {drifted.length > 1 && ` (and ${drifted.length - 1} other)`}
        </div>
        <div className="opacity-90 mt-0.5">{detail}</div>
        {confirming ? (
          <div className="mt-2 flex items-center gap-2 flex-wrap">
            <span className="text-text-tertiary text-xs">
              {isWipe
                ? "This wipes the saved WhatsApp auth so you'll need to scan the QR again. Continue?"
                : "Force an immediate reconnect?"}
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={repair}
              className="text-xs px-3 py-1 rounded-md bg-status-warning text-bg-base font-medium hover:opacity-90 disabled:opacity-50"
            >
              {busy ? "Working…" : isWipe ? "Yes, wipe & repair" : "Reconnect now"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirming(false)}
              className="text-xs px-3 py-1 rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            className="mt-2 text-xs px-3 py-1 rounded-md bg-status-warning text-bg-base font-medium hover:opacity-90"
          >
            {isWipe ? "Re-pair now" : "Force reconnect"}
          </button>
        )}
        {error && (
          <div className="mt-1 text-xs text-status-error">{error}</div>
        )}
      </div>
    </div>
  );
}
