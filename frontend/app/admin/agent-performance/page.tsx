"use client";

/**
 * Per-agent SLA dashboard (Phase 2C). Charts built on Recharts (already
 * in deps). Backend pre-aggregates nightly into agent_sla_daily; this page
 * just renders a date-range view of that table.
 */

import { useEffect, useMemo, useState } from "react";
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Legend,
} from "recharts";

import { useAuth } from "@/components/AuthGate";
import { getJSON, postJSON } from "@/lib/api";

type SlaRow = {
  userId: number;
  userName: string | null;
  role: string | null;
  date: string;
  firstResponseAvgMs: number | null;
  resolutionAvgMs: number | null;
  chatsClaimed: number;
  chatsResolved: number;
  messagesSent: number;
};

const DAY_MS = 24 * 60 * 60_000;

function fmtMs(ms: number | null): string {
  if (!ms || ms < 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h}h ${rest}m` : `${h}h`;
}

export default function AgentPerformancePage() {
  const { user } = useAuth();
  const [rows, setRows] = useState<SlaRow[]>([]);
  const [days, setDays] = useState(7);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function load() {
    setBusy(true);
    setErr(null);
    try {
      const to = Date.now();
      const from = to - days * DAY_MS;
      const r = await getJSON<{ rows: SlaRow[] }>(
        `/api/admin/agent-performance?from=${from}&to=${to}`
      );
      setRows(r.rows);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "load failed");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (user?.role === "admin") load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days, user?.role]);

  async function recompute() {
    setBusy(true);
    try {
      await postJSON("/api/admin/agent-performance/recompute", {});
      await load();
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "recompute failed");
    } finally {
      setBusy(false);
    }
  }

  // Aggregate per-agent for the leaderboard.
  const perAgent = useMemo(() => {
    const m = new Map<number, {
      userId: number;
      userName: string;
      role: string;
      chatsClaimed: number;
      chatsResolved: number;
      messagesSent: number;
      frTotalMs: number;
      frCount: number;
      resTotalMs: number;
      resCount: number;
    }>();
    for (const r of rows) {
      let a = m.get(r.userId);
      if (!a) {
        a = {
          userId: r.userId,
          userName: r.userName || `User ${r.userId}`,
          role: r.role || "—",
          chatsClaimed: 0,
          chatsResolved: 0,
          messagesSent: 0,
          frTotalMs: 0,
          frCount: 0,
          resTotalMs: 0,
          resCount: 0,
        };
        m.set(r.userId, a);
      }
      a.chatsClaimed += r.chatsClaimed;
      a.chatsResolved += r.chatsResolved;
      a.messagesSent += r.messagesSent;
      if (r.firstResponseAvgMs) {
        a.frTotalMs += r.firstResponseAvgMs;
        a.frCount++;
      }
      if (r.resolutionAvgMs) {
        a.resTotalMs += r.resolutionAvgMs;
        a.resCount++;
      }
    }
    return [...m.values()]
      .map((a) => ({
        ...a,
        firstResponseAvgMs: a.frCount ? a.frTotalMs / a.frCount : null,
        resolutionAvgMs: a.resCount ? a.resTotalMs / a.resCount : null,
      }))
      .sort((a, b) => b.messagesSent - a.messagesSent);
  }, [rows]);

  // Daily totals for the messages-volume bar chart.
  const dailyTotals = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rows) {
      m.set(r.date, (m.get(r.date) || 0) + r.messagesSent);
    }
    return [...m.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, count]) => ({ date, count }));
  }, [rows]);

  if (user && user.role !== "admin") {
    return (
      <div className="max-w-2xl mx-auto px-6 py-8 text-text-accent">
        Admin only.
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto px-4 md:px-6 py-6 md:py-8">
      <div className="flex flex-wrap items-end justify-between mb-6 pb-3 border-b border-border-subtle gap-3">
        <div className="min-w-0 basis-full sm:basis-auto sm:flex-1">
          <h1 className="text-2xl font-semibold text-text-primary tracking-tight">
            Agent performance
          </h1>
          <p className="text-sm text-text-tertiary mt-1">
            First-response time, resolution time, claim + resolve counts,
            messages sent. Nightly aggregation from message + chat tables.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            className="text-sm bg-bg-base border border-border-subtle rounded-md px-2 py-1.5 text-text-primary outline-none focus:border-text-accent"
          >
            <option value={7}>Last 7 days</option>
            <option value={14}>Last 14 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
          </select>
          <button
            type="button"
            disabled={busy}
            onClick={recompute}
            className="text-xs px-3 py-1.5 rounded-md border border-border-subtle text-text-primary hover:bg-bg-elevated disabled:opacity-50"
            title="Recompute yesterday's row on demand"
          >
            Recompute
          </button>
        </div>
      </div>
      {err && <div className="text-sm text-status-error mb-3">{err}</div>}

      <div className="bg-bg-surface border border-border-subtle rounded-lg p-4 mb-5">
        <div className="text-sm font-semibold text-text-primary mb-3">
          Daily messages sent
        </div>
        <div style={{ width: "100%", height: 220 }}>
          <ResponsiveContainer>
            <BarChart data={dailyTotals}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border-subtle)" />
              <XAxis dataKey="date" tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
              <Tooltip />
              <Bar dataKey="count" fill="var(--text-accent)" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div className="bg-bg-surface border border-border-subtle rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-border-subtle text-sm font-semibold text-text-primary">
          Agent leaderboard ({days} days)
        </div>
        {/* Seven columns: scroll sideways on phones instead of pushing the page wide. */}
        <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-[13px] [&_th]:whitespace-nowrap">
          <thead className="text-[11px] uppercase tracking-wider text-text-tertiary bg-bg-elevated/40">
            <tr>
              <th className="px-4 py-2 text-left">Agent</th>
              <th className="px-4 py-2 text-left">Role</th>
              <th className="px-4 py-2 text-right">Messages</th>
              <th className="px-4 py-2 text-right">Claimed</th>
              <th className="px-4 py-2 text-right">Resolved</th>
              <th className="px-4 py-2 text-right">Avg first response</th>
              <th className="px-4 py-2 text-right">Avg resolution</th>
            </tr>
          </thead>
          <tbody>
            {perAgent.length === 0 ? (
              <tr>
                <td
                  colSpan={7}
                  className="px-4 py-6 text-left sm:text-center text-text-tertiary"
                >
                  No agent activity in the selected range.
                </td>
              </tr>
            ) : (
              perAgent.map((a) => (
                <tr
                  key={a.userId}
                  className="border-t border-border-subtle"
                >
                  <td className="px-4 py-2 text-text-primary font-medium">
                    {a.userName}
                  </td>
                  <td className="px-4 py-2 text-text-tertiary">{a.role}</td>
                  <td className="px-4 py-2 text-right tabular-nums">
                    {a.messagesSent}
                  </td>
                  <td className="px-4 py-2 text-right tabular-nums">
                    {a.chatsClaimed}
                  </td>
                  <td className="px-4 py-2 text-right tabular-nums">
                    {a.chatsResolved}
                  </td>
                  <td className="px-4 py-2 text-right tabular-nums">
                    {fmtMs(a.firstResponseAvgMs)}
                  </td>
                  <td className="px-4 py-2 text-right tabular-nums">
                    {fmtMs(a.resolutionAvgMs)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        </div>
      </div>
    </div>
  );
}
