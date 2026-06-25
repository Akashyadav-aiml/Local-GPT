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

// Per-session presentation: flag, title, the canonical UAE send-time hint.
const SESSION_META: Record<
  SessionKey,
  { flag: string; title: string; short: string; sendHint: string }
> = {
  london: {
    flag: "🇬🇧",
    title: "London Session News",
    short: "London",
    sendHint: "auto-sends ~11:00 AM UAE",
  },
  us: {
    flag: "🇺🇸",
    title: "US Session News",
    short: "US",
    sendHint: "auto-sends ~05:00 PM UAE",
  },
};

function fmtTime(ms: number) {
  return new Date(ms).toLocaleTimeString("en-GB", {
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
                London &amp; US sessions · separate delivery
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

      {/* Body — two session panels */}
      <div className="flex-1 overflow-y-auto bg-bg-base">
        <div className="max-w-3xl mx-auto p-4 md:p-6 space-y-5">
          <SessionPanel
            sessionKey="london"
            canSend={canSend}
            groups={groups}
            reloadKey={reloadKey}
            onGroupsChanged={loadGroups}
          />
          <SessionPanel
            sessionKey="us"
            canSend={canSend}
            groups={groups}
            reloadKey={reloadKey}
            onGroupsChanged={loadGroups}
          />
        </div>
      </div>

      {showManage && isAdmin && (
        <ManageGroupsModal
          groups={groups}
          onClose={() => setShowManage(false)}
          onChanged={loadGroups}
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

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await getSession(sessionKey));
    } catch (e: any) {
      setError(e?.body?.error || e?.message || "Failed to load session");
    }
  }, [sessionKey]);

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
      await Promise.all([load(), onGroupsChanged()]);
    } catch (e: any) {
      toast.error(e?.body?.error || e?.message || "Failed to send");
    } finally {
      setSending(false);
    }
  }

  const events = data?.events ?? [];
  const status = data?.status;
  // Manual send dispatches today's session news (what's shown), so the button is
  // live whenever there's news today + at least one group selected.
  const canSendNow = canSend && events.length > 0 && selectedCount > 0;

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
            No {meta.short} session news today.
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
                return (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => toggleGroup(g)}
                    disabled={togglingId === g.id}
                    className={`px-2.5 py-1 rounded-full text-xs font-medium border transition-colors disabled:opacity-50 ${
                      on
                        ? "bg-text-accent/10 text-text-accent border-text-accent/30"
                        : "bg-bg-base text-text-secondary border-border-subtle hover:bg-bg-elevated"
                    }`}
                  >
                    {on ? "✓ " : ""}
                    {g.displayName}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Send action */}
        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-[11px] text-text-tertiary">{meta.sendHint}</span>
          {canSend && (
            <button
              type="button"
              onClick={send}
              disabled={!canSendNow || sending}
              title={
                events.length === 0
                  ? "No eligible news"
                  : selectedCount === 0
                    ? "Select at least one group"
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

// Per-session schedule controls for one group. Local draft state + a Save that
// PATCHes only when something changed. Times are UAE; the bot sends at the exact
// minute and scrapes `scrapeBeforeMin` ahead of it.
function GroupScheduleEditor({
  group,
  onSaved,
}: {
  group: NewsGroup;
  onSaved: () => Promise<void> | void;
}) {
  const [london, setLondon] = useState<NewsSessionConfig>(group.london);
  const [us, setUs] = useState<NewsSessionConfig>(group.us);
  const [saving, setSaving] = useState(false);

  const dirty =
    london.enabled !== group.london.enabled ||
    london.sendTime !== group.london.sendTime ||
    london.scrapeBeforeMin !== group.london.scrapeBeforeMin ||
    us.enabled !== group.us.enabled ||
    us.sendTime !== group.us.sendTime ||
    us.scrapeBeforeMin !== group.us.scrapeBeforeMin;

  async function save() {
    setSaving(true);
    try {
      await updateGroupSchedule(group.id, { london, us });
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
      <SessionRow label="London" hint="EUR · GBP · CHF" cfg={london} onChange={setLondon} />
      <SessionRow label="US" hint="USD · CAD" cfg={us} onChange={setUs} />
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
