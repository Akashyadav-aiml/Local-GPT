"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import {
  Search,
  Activity as ActivityIcon,
  Clock,
  MessageSquare,
  Paperclip,
  KeyRound,
  LogIn,
  LogOut,
  Shield,
  UserCog,
  CircleAlert,
  RefreshCcw,
} from "lucide-react";
import { useAuth } from "@/components/AuthGate";
import { Skeleton } from "@/components/ui/Skeleton";
import { getJSON } from "@/lib/api";
import { getSocket } from "@/lib/socket";
import type { Employee, EmployeePage } from "@/lib/types";
import {
  getEmployeeActivity,
  type ActivityEvent,
  type ActivityResponse,
  type ActivityBroadcast,
} from "@/lib/activity";
import type { PresenceBroadcast } from "@/lib/presence";

function fmtTime(ms: number | null | undefined) {
  if (!ms) return "—";
  const d = new Date(ms);
  return d.toLocaleString();
}

function fmtAgo(ms: number | null | undefined) {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return new Date(ms).toLocaleDateString();
}

const KIND_META: Record<
  string,
  { label: string; Icon: typeof MessageSquare; tone: "online" | "away" | "offline" | "accent" | "neutral" | "danger" }
> = {
  "message.text.sent":      { label: "Text message sent",   Icon: MessageSquare, tone: "accent" },
  "message.media.sent":     { label: "Media sent",          Icon: Paperclip,     tone: "accent" },
  "presence.online":        { label: "Came online",         Icon: ActivityIcon,  tone: "online" },
  "presence.away":          { label: "Marked away",         Icon: Clock,         tone: "away" },
  "presence.offline":       { label: "Went offline",        Icon: Clock,         tone: "offline" },
  "login.success":          { label: "Signed in",           Icon: LogIn,         tone: "accent" },
  "login.failure":          { label: "Failed sign-in",      Icon: CircleAlert,   tone: "danger" },
  "login.locked":           { label: "Locked attempt",      Icon: CircleAlert,   tone: "danger" },
  "account.locked":         { label: "Account locked",      Icon: CircleAlert,   tone: "danger" },
  "logout":                 { label: "Signed out",          Icon: LogOut,        tone: "neutral" },
  "user.password_changed":  { label: "Password changed",    Icon: KeyRound,      tone: "accent" },
  "user.password_reset":    { label: "Password reset by admin", Icon: KeyRound,  tone: "accent" },
  "user.role_changed":      { label: "Role changed",        Icon: Shield,        tone: "accent" },
  "user.disabled":          { label: "User disabled",       Icon: CircleAlert,   tone: "danger" },
  "user.created":           { label: "User created",        Icon: UserCog,       tone: "accent" },
  "role.denied":            { label: "Permission denied",   Icon: Shield,        tone: "danger" },
  "csrf.denied":            { label: "CSRF denied",         Icon: Shield,        tone: "danger" },
  "employee.photo_uploaded":{ label: "Photo updated",       Icon: UserCog,       tone: "neutral" },
  "audit.viewed":           { label: "Audit log viewed",    Icon: Shield,        tone: "neutral" },
};

const TONE_DOT: Record<string, string> = {
  online: "bg-status-online",
  away: "bg-status-away",
  offline: "bg-status-offline",
  accent: "bg-text-accent",
  neutral: "bg-text-tertiary",
  danger: "bg-status-offline",
};

export default function AdminActivityPage() {
  const { user } = useAuth();
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [filter, setFilter] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [data, setData] = useState<ActivityResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const selectedIdRef = useRef<number | null>(null);
  selectedIdRef.current = selectedId;

  useEffect(() => {
    if (user?.role !== "admin") return;
    let alive = true;
    getJSON<EmployeePage>("/api/employees?page_size=200&status=active,on_leave,terminated")
      .then((r) => {
        if (!alive) return;
        setEmployees(r.items);
        if (r.items.length && selectedIdRef.current === null) {
          setSelectedId(r.items[0].id);
        }
      })
      .catch((e: any) => setErr(e?.body?.error || e?.message || "load failed"));
    return () => {
      alive = false;
    };
  }, [user?.role]);

  async function reload(id: number) {
    setLoading(true);
    setErr(null);
    try {
      const r = await getEmployeeActivity(id, { limit: 100 });
      // Race guard: a fast second click can land the wrong response. Only
      // apply this fetch if the user is still looking at the same employee.
      if (selectedIdRef.current !== id) return;
      setData(r);
    } catch (e: any) {
      if (selectedIdRef.current === id) {
        setErr(e?.body?.error || e?.message || "load failed");
      }
    } finally {
      if (selectedIdRef.current === id) setLoading(false);
    }
  }

  useEffect(() => {
    if (selectedId == null) return;
    // Drop the previous employee's data immediately so the panel doesn't
    // show stale numbers for someone else while the fetch is in flight.
    setData(null);
    setErr(null);
    reload(selectedId);
  }, [selectedId]);

  // Real-time: prepend new activity events + flip presence pills.
  useEffect(() => {
    if (user?.role !== "admin") return;
    const s = getSocket();
    const onActivity = (p: ActivityBroadcast) => {
      const sid = selectedIdRef.current;
      if (sid == null) return;
      setData((cur) => {
        if (!cur || cur.employee.user_id !== p.user_id) return cur;
        const ev: ActivityEvent = {
          ts: p.ts,
          kind: p.kind,
          source: "activity",
          detail: p.detail || null,
        };
        const events = [ev, ...cur.events].slice(0, cur.window.limit);
        const isMessage = p.kind === "message.text.sent" || p.kind === "message.media.sent";
        const isToday = (() => {
          const start = new Date();
          start.setHours(0, 0, 0, 0);
          return p.ts >= start.getTime();
        })();
        return {
          ...cur,
          events,
          aggregates: {
            ...cur.aggregates,
            messagesSentToday: cur.aggregates.messagesSentToday + (isMessage && isToday ? 1 : 0),
            messagesSentWeek: cur.aggregates.messagesSentWeek + (isMessage ? 1 : 0),
            eventsLast7Days: cur.aggregates.eventsLast7Days + 1,
            lastSendAt: isMessage ? p.ts : cur.aggregates.lastSendAt,
            bySource: {
              text: cur.aggregates.bySource.text + (p.kind === "message.text.sent" ? 1 : 0),
              media: cur.aggregates.bySource.media + (p.kind === "message.media.sent" ? 1 : 0),
            },
          },
        };
      });
    };
    const onPresence = (p: PresenceBroadcast) => {
      setData((cur) => {
        if (!cur || cur.employee.user_id !== p.user_id) return cur;
        const ev: ActivityEvent = {
          ts: p.since || Date.now(),
          kind: `presence.${p.status}`,
          source: "presence",
          detail: { status: p.status, started_at: p.since, ended_at: null, source: "live" },
        };
        return {
          ...cur,
          events: [ev, ...cur.events].slice(0, cur.window.limit),
        };
      });
    };
    s.on("activity:update", onActivity);
    s.on("presence:update", onPresence);
    return () => {
      s.off("activity:update", onActivity);
      s.off("presence:update", onPresence);
    };
  }, [user?.role]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return employees;
    return employees.filter((e) => {
      const hay = [e.name, e.username, e.email, e.department_name, e.job_title]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [employees, filter]);

  if (user && user.role !== "admin") {
    return <div className="max-w-2xl mx-auto px-6 py-8 text-text-accent">Admin only.</div>;
  }

  return (
    <div className="max-w-7xl mx-auto px-6 py-8">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Employee activity</h1>
          <p className="text-sm text-text-tertiary mt-1">
            Real-time timeline + work signals per employee. History window: 7 days.
          </p>
        </div>
        {selectedId != null && (
          <button
            onClick={() => reload(selectedId)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-border-subtle rounded-md text-sm font-medium text-text-secondary bg-transparent hover:bg-bg-elevated hover:text-text-primary transition-colors disabled:opacity-60"
          >
            <RefreshCcw size={14} className={loading ? "animate-spin" : ""} />
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        )}
      </div>

      {err && (
        <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md p-3 mb-4">
          {err}
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-[280px_1fr] gap-4">
        <aside className="bg-bg-surface border border-border-subtle rounded-lg flex flex-col min-h-0 max-h-[70vh]">
          <div className="px-3 py-2 border-b border-border-subtle flex items-center bg-bg-base rounded-t-lg">
            <Search size={14} className="text-text-tertiary" />
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Search employees"
              className="bg-transparent flex-1 px-2 py-1 text-sm text-text-primary outline-none placeholder:text-text-disabled"
            />
          </div>
          <ul className="flex-1 overflow-y-auto">
            {visible.map((e) => {
              const active = e.id === selectedId;
              return (
                <li key={e.id}>
                  <button
                    onClick={() => setSelectedId(e.id)}
                    className={clsx(
                      "w-full text-left px-3 py-2.5 border-b border-border-subtle transition-colors",
                      active
                        ? "bg-bg-elevated"
                        : "hover:bg-bg-elevated"
                    )}
                  >
                    <div className="font-medium text-text-primary text-sm">{e.name}</div>
                    <div className="text-xs text-text-tertiary truncate">
                      @{e.username} · {e.department_name || "no dept"}
                    </div>
                  </button>
                </li>
              );
            })}
            {visible.length === 0 && (
              <li className="px-3 py-6 text-center text-text-tertiary text-sm">No matches.</li>
            )}
          </ul>
        </aside>

        <main className="min-w-0">
          {!data && loading && (
            <div className="space-y-4">
              {/* Skeleton mirrors the Detail layout: identity card + aggregate
                  tiles, then the events list. */}
              <div className="bg-bg-surface border border-border-subtle rounded-lg p-5 space-y-3">
                <Skeleton className="h-6 w-48" />
                <Skeleton className="h-3 w-32" />
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <Skeleton key={i} className="h-16 w-full rounded-md" />
                  ))}
                </div>
              </div>
              <div className="bg-bg-surface border border-border-subtle rounded-lg divide-y divide-border-subtle overflow-hidden">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="flex items-center gap-3 px-4 py-3">
                    <Skeleton className="h-3.5 flex-1" />
                    <Skeleton className="h-3 w-24 shrink-0" />
                  </div>
                ))}
              </div>
            </div>
          )}
          {!data && !loading && (
            <div className="bg-bg-surface border border-border-subtle rounded-lg p-12 text-center text-text-tertiary">
              Pick an employee on the left.
            </div>
          )}
          {data && <Detail data={data} />}
        </main>
      </div>
    </div>
  );
}

function Detail({ data }: { data: ActivityResponse }) {
  const { employee, session, aggregates, events } = data;

  return (
    <div className="space-y-4">
      <div className="bg-bg-surface border border-border-subtle rounded-lg p-5">
        <div className="flex items-baseline justify-between gap-4 flex-wrap">
          <div>
            <h2 className="text-xl font-semibold text-text-primary">{employee.name}</h2>
            <div className="text-xs text-text-tertiary mt-1">
              @{employee.username}
              {employee.department_name ? ` · ${employee.department_name}` : ""}
              {" · "}
              <span className="text-text-secondary">{employee.role}</span>
            </div>
          </div>
          <div className="text-xs text-text-tertiary">
            Last seen{" "}
            <span className="text-text-secondary">
              {aggregates.lastSendAt
                ? fmtAgo(aggregates.lastSendAt)
                : session.last_login_at
                  ? fmtAgo(session.last_login_at)
                  : "—"}
            </span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-3">
        <Stat label="Messages today"      value={aggregates.messagesSentToday} />
        <Stat label="Online today"        value={aggregates.onlineMinutesToday} suffix="min" />
        <Stat label="Last login"          value={session.last_login_at ? fmtAgo(session.last_login_at) : "—"} />
      </div>

      <div className="bg-bg-surface border border-border-subtle rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-border-subtle text-xs font-semibold uppercase tracking-wider text-text-secondary">
          Recent activity
        </div>
        {events.length === 0 ? (
          <div className="p-8 text-center text-text-tertiary text-sm">
            No activity in the last 7 days.
          </div>
        ) : (
          <ol className="divide-y divide-border-subtle">
            {events.map((e, i) => (
              <EventRow key={`${e.source}-${e.ts}-${i}`} ev={e} />
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

function Stat({
  label,
  value,
  suffix,
}: {
  label: string;
  value: number | string;
  suffix?: string;
}) {
  return (
    <div className="bg-bg-surface border border-border-subtle rounded-lg p-4">
      <div className="text-xs font-semibold uppercase tracking-wider text-text-secondary">
        {label}
      </div>
      <div className="text-2xl font-semibold mt-1.5 text-text-primary tabular-nums">
        {value}
        {suffix ? <span className="text-sm font-medium text-text-tertiary ml-1">{suffix}</span> : null}
      </div>
    </div>
  );
}

function EventRow({ ev }: { ev: ActivityEvent }) {
  const meta = KIND_META[ev.kind] || {
    label: ev.kind,
    Icon: ActivityIcon,
    tone: "neutral" as const,
  };
  const Icon = meta.Icon;
  const detailText = renderDetail(ev);
  const failed = ev.outcome === "failure";
  return (
    <li className="px-4 py-3 flex items-start gap-3">
      <div className="relative mt-1">
        <span className={clsx("w-2 h-2 rounded-full block", TONE_DOT[meta.tone])} />
      </div>
      <Icon size={16} className="text-text-tertiary mt-0.5 shrink-0" />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-text-primary truncate">
            {meta.label}
          </span>
          {failed && (
            <span className="text-[10px] font-semibold uppercase tracking-wider text-status-offline">
              failure
            </span>
          )}
          <span className="ml-auto text-xs text-text-tertiary shrink-0 tabular-nums">
            {fmtAgo(ev.ts)}
          </span>
        </div>
        {detailText && (
          <div className="text-xs text-text-tertiary mt-0.5 break-words">{detailText}</div>
        )}
      </div>
    </li>
  );
}

function renderDetail(ev: ActivityEvent): string {
  const d = ev.detail || {};
  if (ev.kind === "message.text.sent") {
    return `${d.length ?? 0} chars → ${d.chatId || "?"}`;
  }
  if (ev.kind === "message.media.sent") {
    const kb = d.bytes ? Math.round(d.bytes / 1024) + " KB" : "";
    return `${d.kind || "file"}${kb ? " · " + kb : ""}${d.filename ? " · " + d.filename : ""} → ${d.chatId || "?"}`;
  }
  if (ev.source === "presence") {
    const raw = (d.source || "").toString().toLowerCase();
    const status = ev.kind.replace(/^presence\./, "");
    if (raw.includes("manual")) {
      return status === "online" ? "Toggled online" : "Toggled offline";
    }
    if (raw.includes("socket-connect")) return "Tab opened";
    if (raw.includes("socket-disconnect")) return "Tab closed";
    if (raw.includes("logout")) return "Signed out";
    if (raw.includes("server-restart")) return "Server restart";
    return d.source ? `via ${d.source}` : "";
  }
  if (ev.source === "audit") {
    const bits: string[] = [];
    if (d.source_ip) bits.push(`ip ${d.source_ip}`);
    if (d.reason) bits.push(`reason: ${d.reason}`);
    if (d.from && d.to) bits.push(`${d.from} → ${d.to}`);
    if (d.target_username && d.target_user_id !== d.actor_user_id) {
      bits.push(`target @${d.target_username}`);
    }
    if (d.actor_username && d.actor_user_id !== ev.detail?.target_user_id) {
      bits.push(`by @${d.actor_username}`);
    }
    return bits.join(" · ");
  }
  return "";
}
