"use client";
import { useEffect, useMemo, useState } from "react";
import {
  X,
  Search,
  RefreshCcw,
  Clock,
  ChevronRight,
} from "lucide-react";
import clsx from "clsx";
import { useAuth } from "@/components/AuthGate";
import { Skeleton } from "@/components/ui/Skeleton";
import { getSocket } from "@/lib/socket";
import {
  listPresence,
  getPresenceLog,
  PresenceRow,
  PresenceLogRow,
  PresenceStatus,
  PresenceBroadcast,
} from "@/lib/presence";

const STATUS_LABEL: Record<PresenceStatus, string> = {
  online: "Online",
  away: "Inactive",
  offline: "Offline",
};

const STATUS_DOT: Record<PresenceStatus, string> = {
  online: "bg-status-online",
  away: "bg-status-away",
  offline: "bg-status-offline",
};

const STATUS_PILL: Record<PresenceStatus, string> = {
  online: "bg-bg-elevated text-status-online border-border-subtle",
  away: "bg-bg-elevated text-text-secondary border-border-subtle",
  offline: "bg-bg-surface text-status-offline border-border-subtle",
};

function fmtAgo(ms: number | null) {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(ms).toLocaleDateString();
}

function fmtRange(start: number, end: number | null) {
  const a = new Date(start);
  const b = end ? new Date(end) : null;
  const startStr = a.toLocaleString();
  if (!b) return `${startStr} → now`;
  const sameDay = a.toDateString() === b.toDateString();
  const endStr = sameDay
    ? b.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : b.toLocaleString();
  return `${startStr} → ${endStr}`;
}

function labelSource(raw: string | null | undefined, status: PresenceStatus) {
  if (!raw) return null;
  const s = raw.toLowerCase();
  if (s.includes("manual")) return status === "online" ? "Toggled online" : "Toggled offline";
  if (s.includes("socket-connect")) return "Tab opened";
  if (s.includes("socket-disconnect")) return "Tab closed";
  if (s.includes("logout")) return "Signed out";
  if (s.includes("server-restart")) return "Server restart";
  return raw;
}

function fmtDur(totalMinutes: number) {
  if (!totalMinutes || totalMinutes <= 0) return "—";
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h < 24) return m ? `${h}h ${m}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh ? `${d}d ${rh}h` : `${d}d`;
}

function fmtDuration(start: number, end: number | null) {
  const ms = (end ?? Date.now()) - start;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h < 24) return rem ? `${h}h ${rem}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const hRem = h % 24;
  return hRem ? `${d}d ${hRem}h` : `${d}d`;
}

export default function AdminPresencePage() {
  const { user } = useAuth();
  const [rows, setRows] = useState<PresenceRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [roleFilter, setRoleFilter] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [active, setActive] = useState<PresenceRow | null>(null);

  async function reload() {
    setLoading(true);
    setErr(null);
    try {
      const data = await listPresence();
      setRows(data);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "load failed");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (user?.role !== "admin") return;
    reload();
  }, [user?.role]);

  useEffect(() => {
    if (user?.role !== "admin") return;
    const s = getSocket();
    const onUpdate = (p: PresenceBroadcast) => {
      setRows((cur) => {
        const next = cur.slice();
        const idx = next.findIndex((r) => r.user_id === p.user_id);
        if (idx >= 0) {
          next[idx] = {
            ...next[idx],
            status: p.status,
            since: p.since,
            last_seen: p.last_seen,
          };
        }
        return next;
      });
      setActive((cur) => {
        if (!cur || cur.user_id !== p.user_id) return cur;
        return { ...cur, status: p.status, since: p.since, last_seen: p.last_seen };
      });
    };
    s.on("presence:update", onUpdate);
    return () => {
      s.off("presence:update", onUpdate);
    };
  }, [user?.role]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return rows.filter((r) => {
      if (roleFilter && r.role !== roleFilter) return false;
      if (statusFilter && r.status !== statusFilter) return false;
      if (!q) return true;
      const hay = [r.username, r.employee_name, r.department_name, r.job_title]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [rows, filter, roleFilter, statusFilter]);

  const counts = useMemo(() => {
    return rows.reduce(
      (acc, r) => {
        acc[r.status]++;
        return acc;
      },
      { online: 0, away: 0, offline: 0 } as Record<PresenceStatus, number>
    );
  }, [rows]);

  if (user && user.role !== "admin") {
    return (
      <div className="max-w-2xl mx-auto px-6 py-8 text-text-accent">Admin only.</div>
    );
  }

  return (
    <div className="max-w-6xl mx-auto px-6 py-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Team presence</h1>
          <p className="text-sm text-text-tertiary mt-1">
            Live online/offline status for every user. History retained 90 days.
          </p>
        </div>
        <button
          onClick={reload}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-border-subtle rounded-md text-sm font-medium text-text-secondary bg-transparent hover:bg-bg-elevated hover:text-text-primary transition-colors disabled:opacity-60"
        >
          <RefreshCcw size={14} className={loading ? "animate-spin" : ""} />
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      <div className="grid grid-cols-3 gap-3 mb-6">
        <SummaryCard label="Online" value={counts.online} status="online" />
        <SummaryCard label="Inactive" value={counts.away} status="away" />
        <SummaryCard label="Offline" value={counts.offline} status="offline" />
      </div>

      <div className="bg-bg-surface rounded-lg border border-border-subtle p-4 mb-4 flex flex-wrap gap-3 items-center">
        <div className="flex items-center bg-bg-base border border-border-subtle rounded-md px-3 flex-1 min-w-[240px]">
          <Search size={14} className="text-text-tertiary" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Search name, username, department"
            className="bg-transparent flex-1 px-2 py-1.5 text-sm text-text-primary outline-none placeholder:text-text-disabled"
          />
        </div>
        <select
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value)}
          className="px-3 py-1.5 border border-border-subtle rounded-md text-sm text-text-secondary bg-bg-base"
        >
          <option value="">All roles</option>
          <option value="admin">Admin</option>
          <option value="operator">Operator</option>
          <option value="viewer">Viewer</option>
        </select>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="px-3 py-1.5 border border-border-subtle rounded-md text-sm text-text-secondary bg-bg-base"
        >
          <option value="">Any status</option>
          <option value="online">Online</option>
          <option value="away">Inactive</option>
          <option value="offline">Offline</option>
        </select>
      </div>

      {err && (
        <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md p-3 mb-4">
          {err}
        </div>
      )}

      <div className="bg-bg-surface rounded-lg border border-border-subtle overflow-x-auto">
        <table className="w-full text-sm min-w-[640px]">
          <thead className="bg-bg-elevated">
            <tr>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">User</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Role</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Department</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Status</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Since</th>
              <th className="text-left px-4 py-2.5 text-xs font-semibold uppercase tracking-wider text-text-secondary">Last seen</th>
              <th className="px-4 py-2.5 w-8"></th>
            </tr>
          </thead>
          <tbody>
            {loading &&
              Array.from({ length: 6 }).map((_, i) => (
                <tr key={`sk-${i}`} className="border-t border-border-subtle">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      <Skeleton className="h-8 w-8 rounded-full shrink-0" />
                      <Skeleton className="h-3.5 w-28" />
                    </div>
                  </td>
                  <td className="px-4 py-3"><Skeleton className="h-3 w-16" /></td>
                  <td className="px-4 py-3"><Skeleton className="h-3 w-24" /></td>
                  <td className="px-4 py-3"><Skeleton className="h-5 w-16 rounded-full" /></td>
                  <td className="px-4 py-3"><Skeleton className="h-3 w-20" /></td>
                  <td className="px-4 py-3"><Skeleton className="h-3 w-20" /></td>
                  <td className="px-4 py-3" />
                </tr>
              ))}
            {!loading && visible.length === 0 && (
              <tr>
                <td colSpan={7} className="text-center py-8 text-text-tertiary">
                  No users match.
                </td>
              </tr>
            )}
            {visible.map((r) => (
              <tr
                key={r.user_id}
                onClick={() => setActive(r)}
                className={clsx(
                  "border-t border-border-subtle hover:bg-bg-elevated cursor-pointer transition-colors",
                  active?.user_id === r.user_id && "bg-bg-elevated"
                )}
              >
                <td className="px-4 py-2.5">
                  <div className="font-medium text-text-primary">
                    {r.employee_name || r.username}
                  </div>
                  <div className="text-xs text-text-tertiary">@{r.username}</div>
                </td>
                <td className="px-4 py-2.5 text-text-secondary capitalize font-medium">{r.role}</td>
                <td className="px-4 py-2.5 text-text-secondary font-medium">
                  {r.department_name || <span className="text-text-disabled">—</span>}
                </td>
                <td className="px-4 py-2.5">
                  <span
                    className={clsx(
                      "inline-flex items-center gap-1.5 text-xs font-medium px-2 py-0.5 rounded-full border",
                      STATUS_PILL[r.status]
                    )}
                  >
                    <span className={clsx("w-2 h-2 rounded-full", STATUS_DOT[r.status])} />
                    {STATUS_LABEL[r.status]}
                  </span>
                </td>
                <td className="px-4 py-2.5 text-text-tertiary">
                  {r.since ? fmtAgo(r.since) : <span className="text-text-disabled">—</span>}
                </td>
                <td className="px-4 py-2.5 text-text-tertiary">
                  {r.last_seen ? fmtAgo(r.last_seen) : <span className="text-text-disabled">—</span>}
                </td>
                <td className="px-2 py-2.5 text-text-tertiary">
                  <ChevronRight size={14} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {active && <HistoryDrawer row={active} onClose={() => setActive(null)} />}
    </div>
  );
}

function SummaryCard({
  label,
  value,
  status,
}: {
  label: string;
  value: number;
  status: PresenceStatus;
}) {
  return (
    <div className="bg-bg-surface border border-border-subtle rounded-lg p-5">
      <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-text-secondary">
        <span className={clsx("w-2 h-2 rounded-full", STATUS_DOT[status])} />
        {label}
      </div>
      <div className="text-4xl font-semibold mt-2 text-text-primary tabular-nums">{value}</div>
    </div>
  );
}

function HistoryDrawer({
  row,
  onClose,
}: {
  row: PresenceRow;
  onClose: () => void;
}) {
  const [log, setLog] = useState<PresenceLogRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setLog(null);
    setErr(null);
    getPresenceLog(row.user_id, { limit: 200 })
      .then(setLog)
      .catch((e) =>
        setErr(e?.body?.error || e?.message || "load failed")
      );
  }, [row.user_id]);

  return (
    <div className="fixed inset-0 z-30">
      <button
        aria-label="close overlay"
        className="absolute inset-0 bg-[var(--scrim)]"
        onClick={onClose}
      />
      <aside className="absolute top-0 right-0 bottom-0 w-full max-w-md bg-bg-surface border-l border-border-subtle flex flex-col">
        <div className="px-5 py-4 border-b border-border-subtle flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="font-semibold text-text-primary truncate">
              {row.employee_name || row.username}
            </div>
            <div className="text-xs text-text-tertiary truncate mt-0.5">
              @{row.username} · {row.role}
              {row.department_name ? ` · ${row.department_name}` : ""}
            </div>
            <div className="mt-2 flex items-center gap-2 text-xs">
              <span
                className={clsx(
                  "inline-flex items-center gap-1.5 font-medium px-2 py-0.5 rounded-full border",
                  STATUS_PILL[row.status]
                )}
              >
                <span className={clsx("w-2 h-2 rounded-full", STATUS_DOT[row.status])} />
                {STATUS_LABEL[row.status]}
              </span>
              <span className="text-text-tertiary">
                <Clock size={11} className="inline mr-1" />
                {row.since ? fmtAgo(row.since) : "—"}
              </span>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded hover:bg-bg-elevated text-text-secondary hover:text-text-primary transition-colors"
            aria-label="close"
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-text-secondary mb-3">
            Recent history
          </h3>
          {err && (
            <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md p-3">
              {err}
            </div>
          )}
          {!log && !err && (
            <ol className="space-y-3">
              {Array.from({ length: 4 }).map((_, i) => (
                <li key={i} className="flex items-center gap-2">
                  <Skeleton className="h-2 w-2 rounded-full shrink-0" />
                  <Skeleton className="h-3 flex-1" />
                </li>
              ))}
            </ol>
          )}
          {log && log.length === 0 && (
            <div className="text-sm text-text-tertiary">No history yet.</div>
          )}
          {log && log.length > 0 && (
            <ol className="relative border-l border-border-subtle ml-2 space-y-4">
              {log.map((entry) => (
                <li key={entry.id} className="pl-4">
                  <span
                    className={clsx(
                      "absolute -left-[5px] mt-1 w-2.5 h-2.5 rounded-full ring-2 ring-bg-surface",
                      STATUS_DOT[entry.status]
                    )}
                  />
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-text-primary">
                      {STATUS_LABEL[entry.status]}
                    </span>
                    <span className="text-xs text-text-tertiary tabular-nums">
                      {fmtDuration(entry.started_at, entry.ended_at)}
                    </span>
                  </div>
                  <div className="text-xs text-text-tertiary">
                    {fmtRange(entry.started_at, entry.ended_at)}
                  </div>
                  {entry.source && (
                    <div className="text-[11px] text-text-tertiary mt-0.5">
                      {labelSource(entry.source, entry.status) || entry.source}
                    </div>
                  )}
                </li>
              ))}
            </ol>
          )}
        </div>
      </aside>
    </div>
  );
}
