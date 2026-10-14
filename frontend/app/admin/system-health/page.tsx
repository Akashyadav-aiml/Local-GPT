"use client";

// System health dashboard.
//
// 5s poll against /api/system/health (cheap, single round-trip). The dashboard
// is admin-only at the API layer; this page also gates the entire render on
// `user.role === "admin"` so non-admins don't see a loading state forever.
//
// UI modernized to a sectioned dashboard (Critical Systems / API connectivity /
// Metrics / Sessions). All data, polling cadence, probes, permission checks and
// calculations are unchanged — this is layout + styling only. Every value is
// bound to the existing /api/system/* responses; no mock data.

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
  HardDrive,
  Server,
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
  /**
   * Local-PostgreSQL + volume telemetry. Optional: the probes return null on
   * failure and older backends omit them entirely, so every consumer must
   * tolerate absence rather than assume the fields exist.
   */
  postgres?: {
    sizeBytes: number;
    connections: number;
    maxConnections: number;
    uptimeSeconds: number;
    version: string | null;
  } | null;
  disk?: {
    path: string;
    totalBytes: number;
    freeBytes: number;
    usedBytes: number;
    usedPct: number;
  } | null;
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

function fmtBytes(bytes: number | null | undefined) {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  // Sub-10 values keep one decimal so "1.4 GB" doesn't collapse to "1 GB".
  return `${n < 10 && u > 0 ? n.toFixed(1) : Math.round(n)} ${units[u]}`;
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
      return "text-text-primary";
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

function SectionLabel({ icon: Icon, children }: { icon: typeof Wifi; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 px-0.5 mb-3">
      <Icon size={14} className="text-text-tertiary" />
      <h2 className="text-[12px] font-semibold text-text-tertiary uppercase tracking-widest">
        {children}
      </h2>
    </div>
  );
}

// Critical-systems card: status dot top-right, big glowing value, sub-line.
function StatusCard({
  icon: Icon,
  label,
  value,
  tone = "neutral",
  sub,
}: {
  icon: typeof Wifi;
  label: string;
  value: React.ReactNode;
  tone?: Tone;
  sub?: string;
}) {
  return (
    <div className="rounded-xl border border-border-subtle bg-bg-surface p-5 flex flex-col gap-4 min-w-0">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-text-tertiary text-[12px] uppercase tracking-wider">
          <Icon size={15} />
          <span>{label}</span>
        </div>
        <span className={clsx("w-2.5 h-2.5 rounded-full shrink-0", dotClasses(tone))} />
      </div>
      <div className="space-y-1 min-w-0">
        {/* Crisp status text — green color via tokens, no blur/glow. */}
        <div
          className={clsx("text-[24px] font-semibold leading-tight break-words", toneClasses(tone))}
        >
          {value}
        </div>
        {sub && <div className="text-text-tertiary text-[12px] break-words truncate">{sub}</div>}
      </div>
    </div>
  );
}

// Metrics-grid card: label + icon at top, big value, optional sub-line.
function MetricCard({
  icon: Icon,
  label,
  value,
  tone = "neutral",
  sub,
  className,
}: {
  icon: typeof Wifi;
  label: string;
  value: React.ReactNode;
  tone?: Tone;
  sub?: string;
  className?: string;
}) {
  return (
    <div
      className={clsx(
        "rounded-xl border border-border-subtle bg-bg-surface p-5 flex flex-col min-w-0",
        className
      )}
    >
      <span className="text-[12px] font-medium text-text-tertiary uppercase tracking-wider flex items-center gap-1.5">
        <Icon size={15} />
        {label}
      </span>
      <div className="mt-3">
        <div className={clsx("text-[24px] font-semibold leading-tight break-words", toneClasses(tone))}>
          {value}
        </div>
        {sub && <div className="text-text-tertiary text-[12px] mt-0.5 break-words">{sub}</div>}
      </div>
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
  // Manual refresh: bumping this re-runs the existing poll effects immediately.
  // It does NOT change the polling cadence or logic — purely an additive
  // "refresh now" affordance matching the design's refresh button.
  const [refreshKey, setRefreshKey] = useState(0);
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
  }, [isAdmin, refreshKey]);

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
  }, [isAdmin, refreshKey]);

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
  }, [isAdmin, refreshKey]);

  // Force a re-render every 10s so the "n seconds ago" labels stay fresh
  // without re-polling the API.
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 10_000);
    return () => clearInterval(t);
  }, []);

  const metrics = useMemo(() => {
    if (!health) return null;

    const watchdogTone: Tone = health.watchdog === "healthy" ? "ok" : "warn";
    const mediaTone: Tone =
      health.pendingMedia === 0 ? "ok" : health.pendingMedia < 20 ? "warn" : "bad";
    const reconnectTone: Tone =
      health.reconnectCount === 0 ? "ok" : health.reconnectCount < 5 ? "warn" : "bad";
    // Connection pressure: PG_POOL_MAX can claim most of max_connections, and
    // running out locks out the whole portal, so warn well before the wall.
    const pgUsedPct = health.postgres?.maxConnections
      ? (health.postgres.connections / health.postgres.maxConnections) * 100
      : 0;
    const pgConnTone: Tone = pgUsedPct >= 90 ? "bad" : pgUsedPct >= 70 ? "warn" : "ok";
    // A full volume silently kills the DLQ and outbox appends before anything
    // else visibly breaks, so this warns earlier than feels necessary.
    const diskPct = health.disk?.usedPct ?? 0;
    const diskTone: Tone = diskPct >= 90 ? "bad" : diskPct >= 80 ? "warn" : "ok";
    const eventTone: Tone = !health.lastEvent
      ? "neutral"
      : Date.now() - health.lastEvent < 60_000
        ? "ok"
        : "warn";

    return (
      <>
        <MetricCard
          icon={MessageSquare}
          label="Last received"
          tone={health.lastMessage ? "ok" : "neutral"}
          value={fmtAgo(health.lastMessage)}
          sub={fmtTs(health.lastMessage)}
        />
        <MetricCard
          icon={Clock}
          label="Last WhatsApp event"
          tone={eventTone}
          value={fmtAgo(health.lastEvent)}
          sub="any Baileys signal"
        />
        <MetricCard
          icon={ShieldCheck}
          label="Watchdog"
          tone={watchdogTone}
          value={health.watchdog === "healthy" ? "Healthy" : "Stale"}
          sub="forces reconnect if WA stalls"
        />
        <MetricCard
          icon={RefreshCcw}
          label="Reconnects"
          tone={reconnectTone}
          value={health.reconnectCount}
          sub="since process boot"
        />
        <MetricCard
          icon={Download}
          label="Pending media"
          tone={mediaTone}
          value={health.pendingMedia}
          sub="downloads in-flight (cap 3/session)"
        />
        <MetricCard
          icon={Activity}
          label="Messages today"
          tone="ok"
          value={health.messagesToday.toLocaleString()}
          sub="all sessions, since 00:00 local"
        />
        {health.postgres && (
          <MetricCard
            icon={Server}
            label="Database size"
            tone="neutral"
            value={fmtBytes(health.postgres.sizeBytes)}
            sub={
              health.postgres.version
                ? `PostgreSQL ${health.postgres.version.split(" ")[0]} · up ${fmtUptime(health.postgres.uptimeSeconds)}`
                : `up ${fmtUptime(health.postgres.uptimeSeconds)}`
            }
          />
        )}
        {health.postgres && (
          <MetricCard
            icon={PlugZap}
            label="DB connections"
            tone={pgConnTone}
            value={`${health.postgres.connections} / ${health.postgres.maxConnections}`}
            sub="exhausting these locks out the portal"
          />
        )}
        {health.disk && (
          <MetricCard
            icon={HardDrive}
            label="Disk free"
            tone={diskTone}
            value={fmtBytes(health.disk.freeBytes)}
            sub={`${health.disk.usedPct}% used of ${fmtBytes(health.disk.totalBytes)}`}
          />
        )}
      </>
    );
  }, [health, tick]);

  const criticalCards = useMemo(() => {
    if (!health) return null;
    const waTone: Tone = health.whatsapp === "connected" ? "ok" : "bad";
    const dbTone: Tone =
      health.database === "connected" ? "ok" : health.database === "disabled" ? "warn" : "bad";
    const sockTone: Tone = health.socketClients > 0 ? "ok" : "warn";
    return (
      <>
        <StatusCard
          icon={Wifi}
          label="WhatsApp"
          tone={waTone}
          value={health.whatsapp === "connected" ? "Connected" : "Disconnected"}
          sub={health.phoneNumber || undefined}
        />
        <StatusCard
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
          sub={health.databaseError || undefined}
        />
        <StatusCard
          icon={Users}
          label="Socket clients"
          tone={sockTone}
          value={health.socketClients}
          sub={
            health.socketClients === 1 ? "1 live connection" : `${health.socketClients} live connections`
          }
        />
      </>
    );
  }, [health, tick]);

  if (!isAdmin) {
    return (
      <div className="p-8 text-text-tertiary">Admin role required to view system health.</div>
    );
  }

  return (
    <div className="min-h-full bg-bg-base">
      {/* Sticky top app bar (matches design; uses our tokens). */}
      <header className="sticky top-0 z-10 bg-bg-base/85 backdrop-blur-md border-b border-border-subtle">
        <div className="max-w-[1200px] mx-auto px-4 md:px-6 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Cpu size={20} className="text-text-accent shrink-0" />
            <h1 className="text-[18px] md:text-[20px] font-semibold text-text-primary tracking-tight truncate">
              System Health
            </h1>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {err ? (
              <span className="hidden sm:flex items-center gap-1 text-status-offline text-[12px]">
                <AlertCircle size={13} /> {err}
              </span>
            ) : (
              <span className="text-[11px] text-text-tertiary uppercase tracking-widest">
                polled{" "}
                <span className="text-text-accent font-semibold normal-case">
                  {health ? fmtAgo(health.ts) : "—"}
                </span>
              </span>
            )}
            <button
              type="button"
              onClick={() => setRefreshKey((k) => k + 1)}
              aria-label="Refresh dashboard"
              title="Refresh now"
              className="p-2 rounded-full text-text-accent hover:bg-bg-elevated active:scale-95 transition-all"
            >
              <RefreshCcw size={18} />
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-[1200px] mx-auto px-4 md:px-6 py-6 space-y-8">
        {err && (
          <div className="sm:hidden flex items-center gap-1.5 text-status-offline text-[13px] bg-bg-surface border border-border-subtle rounded-lg px-3 py-2">
            <AlertCircle size={14} /> {err}
          </div>
        )}

        {/* Critical Systems */}
        <section>
          <SectionLabel icon={Activity}>Critical Systems</SectionLabel>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {criticalCards ?? <CardSkeletons count={3} tall />}
          </div>
        </section>

        {/* API Connectivity */}
        <section>
          <SectionLabel icon={PlugZap}>
            API Connectivity
            {probesAt && (
              <span className="text-text-tertiary/70 normal-case tracking-normal font-normal ml-1">
                · probed {fmtAgo(probesAt)}
              </span>
            )}
          </SectionLabel>
          {probes.length === 0 ? (
            <div className="rounded-xl border border-border-subtle bg-bg-surface px-5 py-6 text-center text-text-tertiary text-[13px]">
              Running probes…
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {probes.map((p) => (
                <ProbeCard key={p.url} probe={p} checkedAt={probesAt} />
              ))}
              <ProbeSummaryCard probes={probes} />
            </div>
          )}
          <p className="text-text-tertiary text-[12px] mt-3 px-0.5">
            Both probes go through the Next.js <code>/api/*</code> rewrite. A green card proves{" "}
            <code>BACKEND_URL</code> is set and the backend returns JSON; an HTML result usually means{" "}
            <code>BACKEND_URL</code> is missing.
          </p>
        </section>

        {/* Metrics Grid */}
        <section>
          <SectionLabel icon={Activity}>Metrics</SectionLabel>
          <div className="grid grid-cols-2 lg:grid-cols-3 gap-4">
            {metrics ?? <CardSkeletons count={6} />}
          </div>
        </section>

        {/* Sessions */}
        {stats && (
          <section>
            <SectionLabel icon={Smartphone}>Sessions</SectionLabel>
            <div className="rounded-xl border border-border-subtle bg-bg-surface overflow-x-auto">
              <table className="w-full text-[13px] min-w-[640px]">
                <thead>
                  <tr className="text-text-tertiary text-[11px] uppercase tracking-wider bg-bg-base">
                    <th className="text-left px-4 py-2.5">Session</th>
                    <th className="text-left px-4 py-2.5">State</th>
                    <th className="text-right px-4 py-2.5">Reconnects</th>
                    <th className="text-right px-4 py-2.5">Persisted</th>
                    <th className="text-right px-4 py-2.5">Last msg</th>
                    <th className="text-right px-4 py-2.5">Last event</th>
                  </tr>
                </thead>
                <tbody>
                  {stats.whatsapp.sessions.map((s) => (
                    <tr key={s.id} className="border-t border-border-subtle text-text-secondary">
                      <td className="px-4 py-2.5 font-mono text-[12px]">{s.id}</td>
                      <td className="px-4 py-2.5">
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
                          {s.connected ? "Connected" : s.hasQR ? "QR pending" : "Disconnected"}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right">{s.reconnectCount}</td>
                      <td className="px-4 py-2.5 text-right">
                        {s.messagesPersistedTotal.toLocaleString()}
                      </td>
                      <td className="px-4 py-2.5 text-right">{fmtAgo(s.lastMessageAt)}</td>
                      <td className="px-4 py-2.5 text-right">{fmtAgo(s.lastEventAt)}</td>
                    </tr>
                  ))}
                  {stats.whatsapp.sessions.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-6 text-center text-text-tertiary">
                        No paired sessions. Pair via the WhatsApp panel to begin.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4">
              <FooterStat label="Persisted total" value={stats.whatsapp.messagesPersistedTotal.toLocaleString()} />
              <FooterStat label="Process uptime" value={fmtUptime(stats.processUptimeSec)} />
              <FooterStat label="Node" value={stats.nodeVersion} />
              <FooterStat label="RSS memory" value={`${stats.memoryMb} MB`} />
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

function FooterStat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="rounded-lg bg-bg-surface border border-border-subtle px-3 py-2.5">
      <div className="text-text-tertiary text-[11px] uppercase tracking-wider">{label}</div>
      <div className="text-text-primary font-semibold text-[14px] break-words">{value}</div>
    </div>
  );
}

// Friendlier card titles for the known probes; falls back to the probe's own
// name. Presentation-only — the probe definitions themselves are unchanged.
const PROBE_TITLE: Record<string, string> = {
  "/api/system/health": "Backend Reachability",
  "/api/auth/me": "Session Validation",
};

// Badge tone derived from the SAME probe fields the row UI used — no new health
// logic. A reachable-but-HTML response (broken rewrite) is a softer failure
// than a network error / non-JSON, so it surfaces as a warning.
function probeTone(p: Probe): Tone {
  if (p.ok) return "ok";
  if (!p.error && p.contentType?.includes("text/html")) return "warn";
  return "bad";
}

function StatusBadge({ tone }: { tone: Tone }) {
  const cls =
    tone === "ok"
      ? "border-status-online/30 bg-status-online/10 text-status-online"
      : tone === "warn"
        ? "border-text-accent/30 bg-text-accent/10 text-text-accent"
        : "border-status-offline/30 bg-status-offline/10 text-status-offline";
  const text = tone === "ok" ? "Healthy" : tone === "warn" ? "Degraded" : "Failing";
  return (
    <span
      className={clsx(
        "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] font-bold shrink-0",
        cls
      )}
    >
      <span className={clsx("w-2 h-2 rounded-full", dotClasses(tone))} />
      {text}
    </span>
  );
}

function ProbeCard({ probe: p, checkedAt }: { probe: Probe; checkedAt: number | null }) {
  const tone = probeTone(p);
  const resultText = p.ok
    ? "JSON OK"
    : p.error
      ? "Network error"
      : p.contentType?.includes("text/html")
        ? "HTML response (rewrite?)"
        : `Unexpected (${p.contentType || "no content-type"})`;
  return (
    <div className="h-full rounded-xl border border-border-subtle bg-bg-surface p-5 flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="font-semibold text-text-primary text-[14px] min-w-0 break-words">
          {PROBE_TITLE[p.url] ?? p.name}
        </div>
        <StatusBadge tone={tone} />
      </div>
      <div className="space-y-1.5">
        <div className="font-mono text-[12px] text-text-tertiary break-all">{p.url}</div>
        <div className="flex items-center gap-2 text-[13px]">
          <span className="text-text-tertiary">HTTP</span>
          <span className="font-mono text-text-primary">{p.status ?? "—"}</span>
        </div>
        <div className={clsx("flex items-center gap-1.5 text-[13px] font-medium", toneClasses(tone))}>
          {p.ok ? <Check size={14} /> : <X size={14} />}
          <span className="break-words">{resultText}</span>
        </div>
      </div>
      <div className="mt-auto pt-1 text-[11px] text-text-tertiary">
        Last checked: {checkedAt ? fmtAgo(checkedAt) : "—"}
      </div>
    </div>
  );
}

function ProbeSummaryCard({ probes }: { probes: Probe[] }) {
  const passing = probes.filter((p) => p.ok).length;
  const total = probes.length;
  const tone: Tone = passing === total ? "ok" : passing === 0 ? "bad" : "warn";
  return (
    <div className="h-full rounded-xl border border-border-subtle bg-bg-surface p-5 flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="font-semibold text-text-primary text-[14px]">API Connectivity Summary</div>
        <StatusBadge tone={tone} />
      </div>
      <div className="mt-auto">
        <div className={clsx("text-[24px] font-semibold leading-tight", toneClasses(tone))}>
          {passing}/{total}
        </div>
        <div className="text-text-tertiary text-[12px]">checks passing</div>
      </div>
    </div>
  );
}

function CardSkeletons({ count, tall = false }: { count: number; tall?: boolean }) {
  return (
    <>
      {Array.from({ length: count }).map((_, i) => (
        <div
          key={i}
          className={clsx(
            "rounded-xl border border-border-subtle bg-bg-surface p-5 animate-pulse",
            tall ? "h-[116px]" : "h-[104px]"
          )}
        >
          <div className="h-3 w-24 rounded bg-bg-elevated" />
          <div className="mt-4 h-6 w-28 rounded bg-bg-elevated" />
        </div>
      ))}
    </>
  );
}
