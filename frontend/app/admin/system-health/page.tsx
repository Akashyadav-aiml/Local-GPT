"use client";

// System health dashboard.
//
// 5s poll against /api/system/health (cheap, single round-trip). The dashboard
// is admin-only at the API layer; this page also gates the entire render on
// `user.role === "admin"` so non-admins don't see a loading state forever.
//
// Layout is dense grid of status cards. Each card renders a value + a tone
// (green / amber / red) derived from the backend's flat status string.

import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  Activity,
  RefreshCcw,
  Wifi,
  Database,
  Users,
  Clock,
  AlertCircle,
  Download,
  MessageSquare,
  ShieldCheck,
  Cpu,
  Smartphone,
  PlugZap,
  Check,
  X,
} from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { getJSON } from "@/lib/api";

type Health = {
  ts: number;
  whatsapp: "connected" | "disconnected";
  phoneNumber: string | null;
  sessions: number;
  database: "connected" | "down" | "disabled";
  databaseError: string | null;
  socketClients: number;
  lastMessage: number | null;
  lastEvent: number | null;
  reconnectCount: number;
  pendingMedia: number;
  watchdog: "healthy" | "stale";
  messagesToday: number;
};

type Stats = {
  ts: number;
  whatsapp: {
    connected: boolean;
    phoneNumber: string | null;
    sessionCount: number;
    reconnectCount: number;
    messagesPersistedTotal: number;
    lastEventAt: number | null;
    lastMessageAt: number | null;
    watchdogHealthy: boolean;
    sessions: Array<{
      id: string;
      connected: boolean;
      hasQR: boolean;
      reconnectCount: number;
      messagesPersistedTotal: number;
      lastMessageAt: number | null;
      lastEventAt: number | null;
    }>;
  };
  pendingMedia: number;
  messagesToday: number;
  processUptimeSec: number;
  nodeVersion: string;
  memoryMb: number;
};

const POLL_HEALTH_MS = 5_000;
const POLL_STATS_MS = 15_000;
const POLL_PROBES_MS = 15_000;

// Connectivity probes — live equivalents of the deployment verification curls.
// Each probe issues a raw fetch via the same-origin Next.js rewrites so the
// page also exercises the BACKEND_URL proxy path end-to-end. A probe is "ok"
// only when the rewrite resolved AND the backend returned JSON — catches the
// classic missing-BACKEND_URL footgun where /api/* falls through to Next.js's
// HTML 404 and frontend code throws non_json_response.
type Probe = {
  name: string;
  url: string;
  status: number | null;
  contentType: string | null;
  ok: boolean;
  error: string | null;
};

const PROBES: ReadonlyArray<{ name: string; url: string }> = [
  { name: "Backend reachable (rewrite)", url: "/api/system/health" },
  { name: "Session cookie roundtrip", url: "/api/auth/me" },
];

async function runProbe(name: string, url: string): Promise<Probe> {
  try {
    const r = await fetch(url, { credentials: "include", cache: "no-store" });
    const ct = r.headers.get("content-type") || "";
    return {
      name,
      url,
      status: r.status,
      contentType: ct,
      ok: r.ok && ct.includes("application/json"),
      error: null,
    };
  } catch (e: any) {
    return {
      name,
      url,
      status: null,
      contentType: null,
      ok: false,
      error: e?.message || "network error",
    };
  }
}

function fmtTs(ms: number | null | undefined) {
  if (!ms) return "—";
  return new Date(ms).toLocaleString();
}

function fmtAgo(ms: number | null | undefined) {
  if (!ms) return "—";
  const diff = Math.max(0, Date.now() - ms);
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return fmtTs(ms);
}

function fmtUptime(sec: number | undefined) {
  if (!sec || sec < 0) return "—";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

type Tone = "ok" | "warn" | "bad" | "neutral";

function toneClasses(tone: Tone) {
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

function dotClasses(tone: Tone) {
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

function Card({
  icon: Icon,
  label,
  value,
  tone = "neutral",
  hint,
}: {
  icon: typeof Wifi;
  label: string;
  value: React.ReactNode;
  tone?: Tone;
  hint?: string;
}) {
  return (
    <div className="rounded-lg border border-border-subtle bg-bg-surface p-4 flex flex-col gap-2 min-w-0">
      <div className="flex items-center gap-2 text-text-tertiary text-[12px] uppercase tracking-wider">
        <Icon size={14} />
        <span>{label}</span>
      </div>
      <div
        className={clsx(
          "flex items-center gap-2 text-[20px] font-semibold leading-tight break-words",
          toneClasses(tone)
        )}
      >
        <span className={clsx("w-2 h-2 rounded-full shrink-0", dotClasses(tone))} />
        <span className="min-w-0">{value}</span>
      </div>
      {hint && (
        <div className="text-text-tertiary text-[12px] break-words">{hint}</div>
      )}
    </div>
  );
}

export default function SystemHealthPage() {
  const { user } = useAuth();
  const [health, setHealth] = useState<Health | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [probes, setProbes] = useState<Probe[]>([]);
  const [probesAt, setProbesAt] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const inFlightRef = useRef(false);

  const isAdmin = user?.role === "admin";

  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;

    async function pollHealth() {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      try {
        const h = await getJSON<Health>("/api/system/health");
        if (alive) {
          setHealth(h);
          setErr(null);
        }
      } catch (e: any) {
        if (alive) setErr(e?.body?.error || e?.message || "health fetch failed");
      } finally {
        inFlightRef.current = false;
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
    async function pollProbes() {
      const results = await Promise.all(PROBES.map((p) => runProbe(p.name, p.url)));
      if (alive) {
        setProbes(results);
        setProbesAt(Date.now());
      }
    }
    pollProbes();
    const t = setInterval(pollProbes, POLL_PROBES_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [isAdmin]);

  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    async function pollStats() {
      try {
        const s = await getJSON<Stats>("/api/system/stats");
        if (alive) setStats(s);
      } catch {}
    }
    pollStats();
    const t = setInterval(pollStats, POLL_STATS_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [isAdmin]);

  // Force a re-render every 10s so the "n seconds ago" labels stay fresh
  // without re-polling the API.
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 10_000);
    return () => clearInterval(t);
  }, []);

  const cards = useMemo(() => {
    if (!health) return null;

    const waTone: Tone = health.whatsapp === "connected" ? "ok" : "bad";
    const dbTone: Tone =
      health.database === "connected"
        ? "ok"
        : health.database === "disabled"
          ? "warn"
          : "bad";
    const watchdogTone: Tone = health.watchdog === "healthy" ? "ok" : "warn";
    const sockTone: Tone = health.socketClients > 0 ? "ok" : "warn";
    const mediaTone: Tone =
      health.pendingMedia === 0
        ? "ok"
        : health.pendingMedia < 20
          ? "warn"
          : "bad";

    return (
      <>
        <Card
          icon={Wifi}
          label="WhatsApp"
          tone={waTone}
          value={health.whatsapp === "connected" ? "Connected" : "Disconnected"}
          hint={health.phoneNumber || undefined}
        />
        <Card
          icon={Database}
          label="Database"
          tone={dbTone}
          value={
            health.database === "connected"
              ? "Connected"
              : health.database === "disabled"
                ? "Disabled (SKIP_DB)"
                : "Down"
          }
          hint={health.databaseError || undefined}
        />
        <Card
          icon={Users}
          label="Socket clients"
          tone={sockTone}
          value={health.socketClients}
          hint={
            health.socketClients === 1
              ? "1 live connection"
              : `${health.socketClients} live connections`
          }
        />
        <Card
          icon={MessageSquare}
          label="Last received message"
          tone={health.lastMessage ? "ok" : "neutral"}
          value={fmtAgo(health.lastMessage)}
          hint={fmtTs(health.lastMessage)}
        />
        <Card
          icon={RefreshCcw}
          label="Reconnect count"
          tone={
            health.reconnectCount === 0
              ? "ok"
              : health.reconnectCount < 5
                ? "warn"
                : "bad"
          }
          value={health.reconnectCount}
          hint="since process boot"
        />
        <Card
          icon={Download}
          label="Pending media"
          tone={mediaTone}
          value={health.pendingMedia}
          hint="downloads in-flight (cap 3/session)"
        />
        <Card
          icon={Clock}
          label="Last WhatsApp event"
          tone={
            !health.lastEvent
              ? "neutral"
              : Date.now() - health.lastEvent < 60_000
                ? "ok"
                : "warn"
          }
          value={fmtAgo(health.lastEvent)}
          hint="any Baileys signal (msg, presence, group, …)"
        />
        <Card
          icon={ShieldCheck}
          label="Watchdog"
          tone={watchdogTone}
          value={health.watchdog === "healthy" ? "Healthy" : "Stale"}
          hint="forces reconnect if WA stops emitting"
        />
        <Card
          icon={Activity}
          label="Messages today"
          tone="ok"
          value={health.messagesToday.toLocaleString()}
          hint="all sessions, since 00:00 local"
        />
      </>
    );
  }, [health, tick]);

  if (!isAdmin) {
    return (
      <div className="p-8 text-text-tertiary">
        Admin role required to view system health.
      </div>
    );
  }

  return (
    <div className="p-6 max-w-[1200px] mx-auto">
      <header className="flex items-end justify-between gap-4 mb-6 pb-3 border-b border-border-subtle">
        <div>
          <div className="flex items-center gap-2 text-text-tertiary text-[12px] uppercase tracking-wider mb-1">
            <Cpu size={14} /> Operations
          </div>
          <h1 className="text-[26px] font-semibold text-text-primary">
            System Health
          </h1>
          <p className="text-text-tertiary text-[14px]">
            Live status of WhatsApp pairing, persistence pipeline, and socket
            fan-out. Polls every {POLL_HEALTH_MS / 1000}s.
          </p>
        </div>
        <div className="text-right text-text-tertiary text-[12px]">
          <div>polled: {health ? fmtAgo(health.ts) : "—"}</div>
          {err && (
            <div className="text-status-offline flex items-center gap-1 mt-1">
              <AlertCircle size={12} /> {err}
            </div>
          )}
        </div>
      </header>

      <section className="mb-6">
        <h2 className="text-[16px] font-semibold text-text-primary mb-3 flex items-center gap-2">
          <PlugZap size={16} /> API connectivity
          {probesAt && (
            <span className="text-text-tertiary text-[11px] font-normal ml-1">
              (probed {fmtAgo(probesAt)})
            </span>
          )}
        </h2>
        <div className="rounded-lg border border-border-subtle bg-bg-surface overflow-x-auto">
          <table className="w-full text-[13px] min-w-[560px]">
            <thead>
              <tr className="text-text-tertiary text-[11px] uppercase tracking-wider bg-bg-base">
                <th className="text-left px-4 py-2">Probe</th>
                <th className="text-left px-4 py-2">Endpoint</th>
                <th className="text-right px-4 py-2">HTTP</th>
                <th className="text-left px-4 py-2">Content-Type</th>
                <th className="text-left px-4 py-2">Result</th>
              </tr>
            </thead>
            <tbody>
              {probes.length === 0 && (
                <tr>
                  <td
                    colSpan={5}
                    className="px-4 py-6 text-center text-text-tertiary"
                  >
                    Running probes…
                  </td>
                </tr>
              )}
              {probes.map((p) => (
                <tr
                  key={p.url}
                  className="border-t border-border-subtle text-text-secondary"
                >
                  <td className="px-4 py-2">{p.name}</td>
                  <td className="px-4 py-2 font-mono text-[12px] text-text-tertiary">
                    {p.url}
                  </td>
                  <td className="px-4 py-2 text-right font-mono text-[12px]">
                    {p.status ?? "—"}
                  </td>
                  <td className="px-4 py-2 font-mono text-[12px] text-text-tertiary truncate max-w-[260px]">
                    {p.contentType || (p.error ? `(${p.error})` : "—")}
                  </td>
                  <td className="px-4 py-2">
                    {p.ok ? (
                      <span className="inline-flex items-center gap-1.5 text-status-online">
                        <Check size={14} /> JSON ok
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-status-offline">
                        <X size={14} />{" "}
                        {p.error
                          ? "network"
                          : p.contentType?.includes("text/html")
                            ? "HTML (rewrite broken?)"
                            : `HTTP ${p.status ?? "?"}`}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-text-tertiary text-[12px] mt-2">
          Both probes go through the Next.js <code>/api/*</code> rewrite. A
          green row proves <code>BACKEND_URL</code> is set and the backend is
          returning JSON. An HTML row almost always means the frontend{" "}
          <code>.env.local</code> is missing <code>BACKEND_URL</code>.
        </p>
      </section>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {cards}
      </div>

      {stats && (
        <section className="mt-8">
          <h2 className="text-[16px] font-semibold text-text-primary mb-3 flex items-center gap-2">
            <Smartphone size={16} /> Sessions
          </h2>
          <div className="rounded-lg border border-border-subtle bg-bg-surface overflow-x-auto">
            <table className="w-full text-[13px] min-w-[640px]">
              <thead>
                <tr className="text-text-tertiary text-[11px] uppercase tracking-wider bg-bg-base">
                  <th className="text-left px-4 py-2">Session</th>
                  <th className="text-left px-4 py-2">State</th>
                  <th className="text-right px-4 py-2">Reconnects</th>
                  <th className="text-right px-4 py-2">Persisted</th>
                  <th className="text-right px-4 py-2">Last msg</th>
                  <th className="text-right px-4 py-2">Last event</th>
                </tr>
              </thead>
              <tbody>
                {stats.whatsapp.sessions.map((s) => (
                  <tr
                    key={s.id}
                    className="border-t border-border-subtle text-text-secondary"
                  >
                    <td className="px-4 py-2 font-mono text-[12px]">{s.id}</td>
                    <td className="px-4 py-2">
                      <span
                        className={clsx(
                          "inline-flex items-center gap-1.5",
                          s.connected
                            ? "text-status-online"
                            : s.hasQR
                              ? "text-text-accent"
                              : "text-status-offline"
                        )}
                      >
                        <span
                          className={clsx(
                            "w-2 h-2 rounded-full",
                            s.connected
                              ? "bg-status-online"
                              : s.hasQR
                                ? "bg-text-accent"
                                : "bg-status-offline"
                          )}
                        />
                        {s.connected
                          ? "Connected"
                          : s.hasQR
                            ? "QR pending"
                            : "Disconnected"}
                      </span>
                    </td>
                    <td className="px-4 py-2 text-right">{s.reconnectCount}</td>
                    <td className="px-4 py-2 text-right">
                      {s.messagesPersistedTotal.toLocaleString()}
                    </td>
                    <td className="px-4 py-2 text-right">
                      {fmtAgo(s.lastMessageAt)}
                    </td>
                    <td className="px-4 py-2 text-right">
                      {fmtAgo(s.lastEventAt)}
                    </td>
                  </tr>
                ))}
                {stats.whatsapp.sessions.length === 0 && (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-4 py-6 text-center text-text-tertiary"
                    >
                      No paired sessions. Pair via the WhatsApp panel to begin.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4 text-[13px]">
            <div className="rounded-md bg-bg-surface border border-border-subtle px-3 py-2">
              <div className="text-text-tertiary text-[11px] uppercase tracking-wider">
                Persisted total
              </div>
              <div className="text-text-primary font-semibold">
                {stats.whatsapp.messagesPersistedTotal.toLocaleString()}
              </div>
            </div>
            <div className="rounded-md bg-bg-surface border border-border-subtle px-3 py-2">
              <div className="text-text-tertiary text-[11px] uppercase tracking-wider">
                Process uptime
              </div>
              <div className="text-text-primary font-semibold">
                {fmtUptime(stats.processUptimeSec)}
              </div>
            </div>
            <div className="rounded-md bg-bg-surface border border-border-subtle px-3 py-2">
              <div className="text-text-tertiary text-[11px] uppercase tracking-wider">
                Node
              </div>
              <div className="text-text-primary font-semibold">
                {stats.nodeVersion}
              </div>
            </div>
            <div className="rounded-md bg-bg-surface border border-border-subtle px-3 py-2">
              <div className="text-text-tertiary text-[11px] uppercase tracking-wider">
                RSS memory
              </div>
              <div className="text-text-primary font-semibold">
                {stats.memoryMb} MB
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
