"use client";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { useAuth } from "@/components/AuthGate";
import {
  Newspaper,
  DownloadCloud,
  Send,
  Settings2,
  Plus,
  Trash2,
  X,
  Loader2,
  Clock,
} from "lucide-react";
import {
  listNewsGroups,
  listAvailableGroups,
  addNewsGroup,
  removeNewsGroup,
  updateGroupSchedule,
  refreshNews,
  getSession,
  sendSession,
  type NewsEvent,
  type NewsGroup,
  type NewsImpact,
  type NewsSessionConfig,
  type AvailableGroup,
  type SessionKey,
  type SessionData,
} from "@/lib/news";

const POLL_MS = 60_000;

// Impact-dot color — token-only (no hardcoded hex; house convention). These
// tokens resolve to the requested values exactly: low → #FFFFFF (white,
// --text-primary), medium → #FACC15 (--text-accent), high → #EF4444
// (--status-offline). A missing/invalid impact falls back to white at the call site.
const IMPACT_DOT: Record<NewsImpact, string> = {
  high: "bg-status-offline",
  medium: "bg-text-accent",
  low: "bg-text-primary",
  holiday: "bg-text-primary",
};

// Per-session presentation: flag, title, short label.
const SESSION_META: Record<SessionKey, { flag: string; title: string; short: string }> = {
  london: {
    flag: "📊",
    title: "Forex News Today",
    short: "Daily",
  },
  us: {
    flag: "🇺🇸",
    title: "US Session News",
    short: "US",
  },
};

// "HH:MM" (24h UAE send time) → "08:00 AM", the same 12-hour form the message's
// *Time* line uses. Unparseable input is returned as-is.
function fmtSendTime(hhmm: string) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return hhmm;
  const h = Number(m[1]);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, "0")}:${m[2]} ${h >= 12 ? "PM" : "AM"}`;
}

// UAE 24h time for status lines ("Sent 14:30 · 3 today") — every news-facing
// time renders in Dubai time, never the browser's local zone.
function fmtTime(ms: number) {
  return new Date(ms).toLocaleTimeString("en-GB", {
    timeZone: "Asia/Dubai",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// UAE 12-hour time for event rows (matches the message format).
function fmtUaeTime(iso: string) {
  return new Date(iso).toLocaleTimeString("en-US", {
    timeZone: "Asia/Dubai",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

// "Mon 19" for an event whose UAE date isn't today, else "" — a news window
// that starts at the send time can begin yesterday or run into tomorrow.
function fmtUaeOtherDay(iso: string) {
  const key = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Dubai" });
  const d = new Date(iso);
  if (key(d) === key(new Date())) return "";
  return d.toLocaleDateString("en-GB", { timeZone: "Asia/Dubai", weekday: "short", day: "2-digit" });
}

export default function ForexNewsConsole() {
  const { user } = useAuth();
  const canSend = user?.role === "admin" || user?.role === "operator";
  const isAdmin = user?.role === "admin";

  const [groups, setGroups] = useState<NewsGroup[]>([]);
  const [fetching, setFetching] = useState(false);
  const [showManage, setShowManage] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const loadGroups = useCallback(async () => {
    try {
      setGroups(await listNewsGroups());
    } catch {
      /* non-fatal — the session panels still render their own data */
    }
  }, []);

  useEffect(() => {
    loadGroups();
  }, [loadGroups]);

  // A group's opt-in or send time changes which news windows exist, so refresh
  // the panel (reloadKey) along with the group list.
  const groupsChanged = useCallback(async () => {
    await loadGroups();
    setReloadKey((k) => k + 1);
  }, [loadGroups]);

  const fetchLatest = useCallback(async () => {
    setFetching(true);
    try {
      const r = await refreshNews();
      if (r.ok) {
        const bits: string[] = [];
        if (r.inserted) bits.push(`${r.inserted} new`);
        if (r.updated) bits.push(`${r.updated} updated`);
        toast.success(
          bits.length ? `Calendar refreshed — ${bits.join(" · ")}` : "Calendar is up to date",
        );
        setReloadKey((k) => k + 1);
        loadGroups();
      } else if (r.reason === "overlap") {
        toast.info("A refresh is already in progress — try again in a moment");
      } else if (r.reason === "fetch_failed") {
        toast.error("Couldn't reach the calendar — it's rate-limited. Try again in a minute.");
      } else {
        toast.error("Could not fetch the latest news");
      }
    } catch (e: any) {
      toast.error(e?.body?.error || e?.message || "Could not fetch the latest news");
    } finally {
      setFetching(false);
    }
  }, [loadGroups]);

  // RBAC: Forex News is an admin-only module — the sidebar item is hidden for
  // non-admins and every /api/news route is admin-gated server-side. Block here
  // too (mirrors the admin pages, e.g. /admin/users) so a direct visit to
  // /news-bot shows "Admin only." instead of the console.
  if (user && user.role !== "admin") {
    return <div className="max-w-2xl mx-auto px-6 py-8 text-text-accent">Admin only.</div>;
  }

  return (
    <div className="h-full flex flex-col">
      {/* Header */}
      <div className="shrink-0 border-b border-border-subtle bg-bg-surface px-4 md:px-6 py-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-text-accent/10 flex items-center justify-center shrink-0">
              <Newspaper size={18} className="text-text-accent" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold text-text-primary tracking-tight">Forex News</h1>
              <p className="text-xs text-text-tertiary truncate">
                Daily market news · all currencies · high · medium · holidays
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {canSend && (
              <button
                type="button"
                onClick={fetchLatest}
                disabled={fetching}
                title="Fetch the latest news from the calendar now"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium bg-text-accent text-bg-base hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity"
              >
                {fetching ? (
                  <Loader2 size={15} className="animate-spin" />
                ) : (
                  <DownloadCloud size={15} />
                )}
                {fetching ? "Fetching…" : "Fetch latest"}
              </button>
            )}
            {isAdmin && (
              <button
                type="button"
                onClick={() => setShowManage(true)}
                title="Manage groups & schedule"
                aria-label="Manage groups"
                className="p-2 rounded-lg text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
              >
                <Settings2 size={16} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Body — single daily panel */}
      <div className="flex-1 overflow-y-auto bg-bg-base">
        <div className="max-w-3xl mx-auto p-4 md:p-6 space-y-5">
          <SessionPanel
            sessionKey="london"
            canSend={canSend}
            groups={groups}
            reloadKey={reloadKey}
            onGroupsChanged={groupsChanged}
          />
        </div>
      </div>

      {showManage && isAdmin && (
        <ManageGroupsModal
          groups={groups}
          onClose={() => setShowManage(false)}
          onChanged={groupsChanged}
        />
      )}
    </div>
  );
}

function SessionPanel({
  sessionKey,
  canSend,
  groups,
  reloadKey,
  onGroupsChanged,
}: {
  sessionKey: SessionKey;
  canSend: boolean;
  groups: NewsGroup[];
  reloadKey: number;
  onGroupsChanged: () => Promise<void> | void;
}) {
  const meta = SESSION_META[sessionKey];
  const [data, setData] = useState<SessionData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [togglingId, setTogglingId] = useState<number | null>(null);
  // Which send time's news day the table shows; null → the server's default
  // (the first opted-in group's time).
  const [viewAt, setViewAt] = useState<string | null>(null);
  // Group whose send time is being edited via its clock icon.
  const [timeEdit, setTimeEdit] = useState<{ id: number; value: string } | null>(null);
  const [savingTime, setSavingTime] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const d = await getSession(sessionKey, viewAt ?? undefined);
      setData(d);
      // The viewed time no longer belongs to any opted-in group → back to default.
      if (viewAt && !d.times.includes(viewAt)) setViewAt(null);
    } catch (e: any) {
      setError(e?.body?.error || e?.message || "Failed to load session");
    }
  }, [sessionKey, viewAt]);

  useEffect(() => {
    load();
  }, [load, reloadKey]);

  // Poll + refetch on focus.
  useEffect(() => {
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      load();
    }, POLL_MS);
    const onVisible = () => {
      if (typeof document !== "undefined" && !document.hidden) load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  // Groups opted into THIS session (london_enabled / us_enabled).
  const selectedCount = groups.filter((g) => g[sessionKey].enabled).length;

  async function toggleGroup(g: NewsGroup) {
    setTogglingId(g.id);
    const next = !g[sessionKey].enabled;
    const cfg =
      sessionKey === "london" ? { london: { enabled: next } } : { us: { enabled: next } };
    try {
      await updateGroupSchedule(g.id, cfg);
      await onGroupsChanged();
    } catch (e: any) {
      toast.error(e?.body?.error || e?.message || "Failed to update group");
    } finally {
      setTogglingId(null);
    }
  }

  async function saveTime() {
    if (!timeEdit) return;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(timeEdit.value)) {
      toast.error("Pick a valid time");
      return;
    }
    setSavingTime(true);
    const block = { sendTime: timeEdit.value };
    const cfg = sessionKey === "london" ? { london: block } : { us: block };
    try {
      await updateGroupSchedule(timeEdit.id, cfg);
      toast.success(`Send time set to ${fmtSendTime(timeEdit.value)} UAE`);
      setTimeEdit(null);
      await onGroupsChanged();
    } catch (e: unknown) {
      // lib/api.ts throws an Error whose message is the server's `error` field.
      toast.error(e instanceof Error && e.message ? e.message : "Failed to save send time");
    } finally {
      setSavingTime(false);
    }
  }

  async function send() {
    setSending(true);
    try {
      const r = await sendSession(sessionKey);
      const s = r.summary;
      if (s.sent > 0) {
        toast.success(`${meta.short} News: sent ${r.count} item(s) to ${s.sent} group(s)`);
      } else if (s.skipped > 0) {
        toast.info("Already sent to those groups");
      } else {
        toast.error("Nothing was sent");
      }
      await onGroupsChanged();
    } catch (e: any) {
      toast.error(e?.body?.error || e?.message || "Failed to send");
    } finally {
      setSending(false);
    }
  }

  const events = data?.events ?? [];
  const status = data?.status;
  const times = data?.times ?? [];
  const dayStart = data?.dayStart;
  // Manual send dispatches each group's current news day. The table shows one
  // send time's window, so with several times another window may still have news.
  const canSendNow = canSend && selectedCount > 0 && (events.length > 0 || times.length > 1);
  const editingGroup = timeEdit ? groups.find((g) => g.id === timeEdit.id) : undefined;

  return (
    <section className="rounded-xl border border-border-subtle bg-bg-surface overflow-hidden">
      {/* Section header + status */}
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border-subtle">
        <h2 className="text-sm font-semibold text-text-primary flex items-center gap-2">
          <span className="text-base">{meta.flag}</span>
          {meta.title}
        </h2>
        <span className="text-xs text-text-tertiary text-right shrink-0">
          {status?.lastSentAt
            ? `Sent ${fmtTime(status.lastSentAt)} · ${status.sentCount} today`
            : "Not sent yet today"}
        </span>
      </div>

      {/* News window: the viewed send time → the same time tomorrow (UAE). */}
      {dayStart && (
        <div className="flex items-center gap-2 flex-wrap px-4 py-2 border-b border-border-subtle text-xs text-text-secondary">
          <Clock size={13} className="text-text-tertiary shrink-0" />
          <span>
            News window{" "}
            <span className="font-medium text-text-primary">
              {fmtSendTime(dayStart)} → {fmtSendTime(dayStart)}
            </span>{" "}
            UAE
          </span>
          {times.length > 1 && (
            <label className="inline-flex items-center gap-1.5 ml-auto">
              <span className="text-text-tertiary">Show for</span>
              <select
                value={dayStart}
                onChange={(e) => setViewAt(e.target.value)}
                className="bg-bg-surface border border-border-subtle rounded-md px-1.5 py-1 text-text-primary"
              >
                {times.map((t) => (
                  <option key={t} value={t}>
                    {fmtSendTime(t)}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      <div className="p-4 space-y-4">
        {error && (
          <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-lg p-3">
            {error}
          </div>
        )}

        {/* News table */}
        {!data && !error ? (
          <div className="space-y-2">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-8 rounded bg-bg-elevated animate-pulse" />
            ))}
          </div>
        ) : events.length === 0 ? (
          <p className="text-sm text-text-tertiary py-2">
            No {meta.short} news in this window yet.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[11px] uppercase tracking-wide text-text-tertiary text-left">
                  <th className="font-medium py-1.5 pr-2">Time</th>
                  <th className="font-medium py-1.5 pr-2">Impact</th>
                  <th className="font-medium py-1.5 pr-2">Cur.</th>
                  <th className="font-medium py-1.5 pr-2">Event</th>
                  <th className="font-medium py-1.5 whitespace-nowrap">Forecast · Prev</th>
                </tr>
              </thead>
              <tbody>
                {events.map((e) => (
                  <tr key={e.id} className="border-t border-border-subtle align-top">
                    <td className="py-1.5 pr-2 whitespace-nowrap text-text-secondary">
                      {fmtUaeTime(e.eventTime)}
                      {fmtUaeOtherDay(e.eventTime) && (
                        <span className="text-text-tertiary"> · {fmtUaeOtherDay(e.eventTime)}</span>
                      )}
                    </td>
                    <td className="py-1.5 pr-2">
                      <span className="flex h-5 items-center">
                        <span className={`w-2 h-2 rounded-full ${IMPACT_DOT[e.impact] || "bg-text-primary"}`} />
                      </span>
                    </td>
                    <td className="py-1.5 pr-2 whitespace-nowrap">
                      {e.currency || "—"}
                    </td>
                    <td className="py-1.5 pr-2 text-text-primary">{e.title}</td>
                    {/* Forecast · Prev — Actual is never shown in the session cards. */}
                    <td className="py-1.5 text-text-tertiary whitespace-nowrap">
                      {e.forecast != null ? e.forecast : "—"} ·{" "}
                      {e.previous != null ? e.previous : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Group selection (toggling persists london_enabled / us_enabled) */}
        <div>
          <div className="text-xs font-medium text-text-secondary mb-1.5">
            Send to {meta.short} groups
            {selectedCount > 0 && <span className="text-text-tertiary"> ({selectedCount})</span>}
          </div>
          {groups.length === 0 ? (
            <p className="text-xs text-text-tertiary">
              No groups yet — add some from Manage groups (gear icon).
            </p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {groups.map((g) => {
                const on = g[sessionKey].enabled;
                const sendTime = g[sessionKey].sendTime;
                const editing = timeEdit?.id === g.id;
                return (
                  <div
                    key={g.id}
                    className={`inline-flex items-stretch rounded-full text-xs font-medium border overflow-hidden ${
                      on
                        ? "bg-text-accent/10 text-text-accent border-text-accent/30"
                        : "bg-bg-base text-text-secondary border-border-subtle"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => toggleGroup(g)}
                      disabled={togglingId === g.id}
                      className="pl-2.5 pr-2 py-1 hover:bg-bg-elevated transition-colors disabled:opacity-50"
                    >
                      {on ? "✓ " : ""}
                      {g.displayName}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setTimeEdit(editing ? null : { id: g.id, value: sendTime })
                      }
                      title={`Send time for ${g.displayName} (UAE) — click to change`}
                      aria-label={`Set send time for ${g.displayName}`}
                      aria-expanded={editing}
                      className={`inline-flex items-center gap-1 pl-1.5 pr-2.5 py-1 border-l border-border-subtle hover:bg-bg-elevated transition-colors ${
                        editing ? "bg-bg-elevated" : ""
                      }`}
                    >
                      <Clock size={12} />
                      {fmtSendTime(sendTime)}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Inline send-time editor for the group whose clock was clicked. */}
          {timeEdit && editingGroup && (
            <div className="mt-2 flex items-center gap-2 flex-wrap rounded-lg border border-border-subtle bg-bg-base px-3 py-2 text-xs">
              <Clock size={13} className="text-text-tertiary shrink-0" />
              <span className="text-text-secondary">
                Send time for{" "}
                <span className="font-medium text-text-primary">{editingGroup.displayName}</span>
              </span>
              <input
                type="time"
                value={timeEdit.value}
                autoFocus
                onChange={(e) => setTimeEdit({ id: timeEdit.id, value: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter") saveTime();
                  if (e.key === "Escape") setTimeEdit(null);
                }}
                aria-label="Send time (UAE)"
                className="bg-bg-surface border border-border-subtle rounded-md px-1.5 py-1 text-text-primary"
              />
              <span className="text-text-tertiary">
                UAE · news {fmtSendTime(timeEdit.value)} → {fmtSendTime(timeEdit.value)}
              </span>
              <div className="ml-auto flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setTimeEdit(null)}
                  disabled={savingTime}
                  className="px-2.5 py-1 rounded-md text-text-secondary hover:bg-bg-elevated transition-colors disabled:opacity-40"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={saveTime}
                  disabled={savingTime || timeEdit.value === editingGroup[sessionKey].sendTime}
                  className="px-2.5 py-1 rounded-md font-medium bg-text-accent text-bg-base hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
                >
                  {savingTime ? "Saving…" : "Save"}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Send action */}
        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-[11px] text-text-tertiary">
            {times.length
              ? `Auto-sends at ${times.map(fmtSendTime).join(", ")} UAE`
              : "Auto-sends at each group's send time (UAE)"}
          </span>
          {canSend && (
            <button
              type="button"
              onClick={send}
              disabled={!canSendNow || sending}
              title={
                selectedCount === 0
                  ? "Select at least one group"
                  : !canSendNow
                    ? "No eligible news"
                    : undefined
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium bg-text-accent text-bg-base hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
            >
              {sending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
              Send {meta.short} News
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

function ManageGroupsModal({
  groups,
  onClose,
  onChanged,
}: {
  groups: NewsGroup[];
  onClose: () => void;
  onChanged: () => Promise<void> | void;
}) {
  const [available, setAvailable] = useState<AvailableGroup[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const loadAvailable = useCallback(async () => {
    try {
      setAvailable(await listAvailableGroups());
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "Failed to load groups");
    }
  }, []);

  useEffect(() => {
    loadAvailable();
  }, [loadAvailable]);

  async function add(g: AvailableGroup) {
    setBusy(true);
    setErr(null);
    try {
      await addNewsGroup({ groupJid: g.groupJid, displayName: g.displayName });
      await Promise.all([onChanged(), loadAvailable()]);
      toast.success(`Added ${g.displayName}`);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "Failed to add group");
    } finally {
      setBusy(false);
    }
  }

  async function remove(g: NewsGroup) {
    setBusy(true);
    setErr(null);
    try {
      await removeNewsGroup(g.id);
      await Promise.all([onChanged(), loadAvailable()]);
      toast.message(`Removed ${g.displayName}`);
    } catch (e: any) {
      setErr(e?.body?.error || e?.message || "Failed to remove group");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-[var(--scrim)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="manage-groups-title"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-lg bg-bg-surface border border-border-subtle rounded-t-2xl sm:rounded-xl shadow-2xl p-5 max-h-[85vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <h2 id="manage-groups-title" className="text-lg font-semibold text-text-primary">
            Manage groups
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {err && (
          <div className="text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-lg p-3 mb-3">
            {err}
          </div>
        )}

        <div className="overflow-y-auto space-y-5">
          <div>
            <h3 className="text-xs font-medium text-text-secondary mb-2">
              Current groups ({groups.length})
            </h3>
            {groups.length === 0 ? (
              <p className="text-sm text-text-tertiary">None yet.</p>
            ) : (
              <ul className="space-y-2">
                {groups.map((g) => (
                  <li
                    key={g.id}
                    className="bg-bg-base border border-border-subtle rounded-lg px-3 py-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-text-primary truncate">
                        {g.displayName}
                      </span>
                      <button
                        type="button"
                        onClick={() => remove(g)}
                        disabled={busy}
                        aria-label={`Remove ${g.displayName}`}
                        className="p-1.5 rounded-md text-text-tertiary hover:bg-bg-elevated hover:text-text-primary transition-colors disabled:opacity-50"
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                    <GroupScheduleEditor group={g} onSaved={onChanged} />
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <h3 className="text-xs font-medium text-text-secondary mb-2">
              Available WhatsApp groups
            </h3>
            {!available ? (
              <p className="text-sm text-text-tertiary">Loading…</p>
            ) : available.length === 0 ? (
              <p className="text-sm text-text-tertiary">No more groups to add.</p>
            ) : (
              <ul className="space-y-1.5">
                {available.map((g) => (
                  <li
                    key={g.groupJid}
                    className="flex items-center justify-between gap-2 bg-bg-base border border-border-subtle rounded-lg px-3 py-2"
                  >
                    <span className="text-sm text-text-primary truncate">{g.displayName}</span>
                    <button
                      type="button"
                      onClick={() => add(g)}
                      disabled={busy}
                      aria-label={`Add ${g.displayName}`}
                      className="inline-flex items-center gap-1 text-xs font-medium text-text-accent hover:underline disabled:opacity-50"
                    >
                      <Plus size={14} /> Add
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// Per-group daily schedule. Local draft + a Save that PATCHes only when changed.
// Time is UAE; the bot sends at the exact minute and scrapes `scrapeBeforeMin`
// ahead of it. Backed by the london_* columns (the single daily broadcast slot).
function GroupScheduleEditor({
  group,
  onSaved,
}: {
  group: NewsGroup;
  onSaved: () => Promise<void> | void;
}) {
  const [daily, setDaily] = useState<NewsSessionConfig>(group.london);
  const [saving, setSaving] = useState(false);

  const dirty =
    daily.enabled !== group.london.enabled ||
    daily.sendTime !== group.london.sendTime ||
    daily.scrapeBeforeMin !== group.london.scrapeBeforeMin;

  async function save() {
    setSaving(true);
    try {
      await updateGroupSchedule(group.id, { london: daily });
      toast.success("Schedule saved");
      await onSaved();
    } catch (e: any) {
      toast.error(e?.body?.error || e?.message || "Failed to save schedule");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mt-2.5 pt-2.5 border-t border-border-subtle space-y-2">
      <SessionRow label="Daily" hint="all currencies" cfg={daily} onChange={setDaily} />
      <div className="flex justify-end">
        <button
          type="button"
          onClick={save}
          disabled={!dirty || saving}
          className="px-2.5 py-1 rounded-md text-xs font-medium bg-text-accent text-bg-base hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed transition-opacity"
        >
          {saving ? "Saving…" : "Save schedule"}
        </button>
      </div>
    </div>
  );
}

function SessionRow({
  label,
  hint,
  cfg,
  onChange,
}: {
  label: string;
  hint: string;
  cfg: NewsSessionConfig;
  onChange: (c: NewsSessionConfig) => void;
}) {
  return (
    <div className="flex items-center gap-2 flex-wrap text-xs">
      <label className="inline-flex items-center gap-1.5 min-w-[112px] cursor-pointer text-text-secondary">
        <input
          type="checkbox"
          checked={cfg.enabled}
          onChange={(e) => onChange({ ...cfg, enabled: e.target.checked })}
          className="accent-[var(--gold)]"
        />
        <span className="font-medium text-text-primary">{label}</span>
        <span className="text-text-tertiary">{hint}</span>
      </label>
      <input
        type="time"
        value={cfg.sendTime}
        disabled={!cfg.enabled}
        onChange={(e) => onChange({ ...cfg, sendTime: e.target.value })}
        title="Send time (UAE)"
        className="bg-bg-surface border border-border-subtle rounded-md px-1.5 py-1 text-text-primary disabled:opacity-40"
      />
      <span className="text-text-tertiary">scrape</span>
      <input
        type="number"
        min={0}
        max={180}
        value={cfg.scrapeBeforeMin}
        disabled={!cfg.enabled}
        onChange={(e) =>
          onChange({
            ...cfg,
            scrapeBeforeMin: Math.max(0, Math.min(180, Number(e.target.value) || 0)),
          })
        }
        title="Scrape this many minutes before the send time"
        className="w-14 bg-bg-surface border border-border-subtle rounded-md px-1.5 py-1 text-text-primary disabled:opacity-40"
      />
      <span className="text-text-tertiary">min before</span>
    </div>
  );
}
