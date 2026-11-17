"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { CheckCircle2, Inbox, Plus, SearchX, Ticket as TicketIcon } from "lucide-react";
import { toast } from "sonner";

import { NewTicketDialog } from "@/components/tickets/NewTicketDialog";
import { dayStartOf } from "@/components/tickets/TicketBits";
import {
  TicketDateRange,
  dayKey,
  rangeFor,
  rangePhrase,
  type CustomDays,
  type RangePreset,
} from "@/components/tickets/TicketDateRange";
import { TicketDrawer } from "@/components/tickets/TicketDrawer";
import { TicketFilters } from "@/components/tickets/TicketFilters";
import { HOVER_WASH, TONE, type Tone } from "@/components/tickets/TicketBits";
import { TicketStats } from "@/components/tickets/TicketStats";
import { TicketTable, TicketTableSkeleton } from "@/components/tickets/TicketTable";
import { apiFailure } from "@/lib/employees";
import { useSocketEvent } from "@/lib/realtime";
import {
  OPEN_TICKET_NOTES_EVENT,
  TICKETS_CHANGED_EVENT,
  announceTicketsChanged,
  getTicketCounts,
  getTicketingConfig,
  getTicketFilterOptions,
  listTickets,
  updateTicket,
  type Ticket,
  type TicketFilterOptions,
  type TicketPriority,
  type TicketSource,
  type TicketSummary,
  type TicketTab,
} from "@/lib/ticketing";

// `tone` colours the tab's count while it is above zero (same meanings as the pills).
const TABS: { tab: TicketTab; label: string; tone: Tone }[] = [
  { tab: "open", label: "All open", tone: "accent" },
  { tab: "mine", label: "My open", tone: "accent" },
  { tab: "tagged", label: "Tagged me", tone: "accent" },
  { tab: "waiting", label: "Waiting", tone: "away" },
  { tab: "overdue", label: "Overdue", tone: "danger" },
  { tab: "done", label: "Done", tone: "success" },
];

const EMPTY: Record<TicketTab, string> = {
  mine: "You have no open tickets.",
  tagged: "Nobody has tagged you on an open ticket.",
  open: "No open tickets.",
  waiting: "No tickets are waiting on the client.",
  overdue: "Nothing is past its SLA.",
  done: "No tickets closed",
};

/**
 * /tickets — support tickets. They open only by hand (Open ticket in a chat
 * message's menu, or New ticket) and close only with Close ticket. Everyone
 * sees every ticket; clients never see any of this.
 */
export default function TicketsPage() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [canWrite, setCanWrite] = useState(false);
  const [tab, setTab] = useState<TicketTab>("open");
  const [tickets, setTickets] = useState<Ticket[] | null>(null);
  const [limited, setLimited] = useState(false);
  const [summary, setSummary] = useState<TicketSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  // Opened from a tag alert: the panel starts on its Notes tab.
  const [openOnNotes, setOpenOnNotes] = useState(false);
  const [creating, setCreating] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [priority, setPriority] = useState<TicketPriority | "">("");
  const [openedBy, setOpenedBy] = useState<number | null>(null);
  // Only done tickets have a closer, so this filter shows and applies on Done only.
  const [closedBy, setClosedBy] = useState<number | null>(null);
  const [tagId, setTagId] = useState<number | null>(null);
  const [source, setSource] = useState<TicketSource | "">("");
  const [preset, setPreset] = useState<RangePreset>("today");
  // Custom range starts as the last 7 days, so picking "Custom" shows something sensible.
  const [custom, setCustom] = useState<CustomDays>(() => {
    const to = new Date();
    const from = new Date(to);
    from.setDate(from.getDate() - 6);
    return { from: dayKey(from), to: dayKey(to) };
  });
  const [options, setOptions] = useState<TicketFilterOptions>({ users: [], closers: [], tags: [] });

  // Rolls over at local midnight (the minute tick updates `now`).
  const dayStart = dayStartOf(now);
  const range = useMemo(() => rangeFor(preset, dayStart, custom), [preset, dayStart, custom]);

  // Search waits for a pause in typing.
  useEffect(() => {
    const id = window.setTimeout(() => setQ(search.trim()), 300);
    return () => window.clearTimeout(id);
  }, [search]);

  // A tag alert opens its ticket on the Notes tab, where the tag is:
  // `?ticket=<id>` when the page loads (read once, then dropped from the URL),
  // or OPEN_TICKET_NOTES_EVENT when the page is already showing. Runs before
  // the Employees deep link below reads the URL.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const linked = Number(params.get("ticket"));
    if (params.has("ticket")) {
      if (Number.isInteger(linked) && linked > 0) {
        setOpenOnNotes(true);
        setOpenId(linked);
      }
      params.delete("ticket");
      const rest = params.toString();
      window.history.replaceState(null, "", rest ? `${window.location.pathname}?${rest}` : window.location.pathname);
    }
    function onOpen(e: Event) {
      const ticketId = Number((e as CustomEvent<number>).detail);
      if (!Number.isInteger(ticketId) || ticketId <= 0) return;
      setOpenOnNotes(true);
      setOpenId(ticketId);
    }
    window.addEventListener(OPEN_TICKET_NOTES_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_TICKET_NOTES_EVENT, onOpen);
  }, []);

  // Deep link from the Employees page: `?openedBy=<userId>&tab=open` (their
  // pending tickets) or `?closedBy=<userId>&tab=done[&range=today|7d|30d|all|custom[&from=&to=]]`
  // (the tickets they closed). Done opens on the range that was clicked (All
  // when none), so the list matches the count. Read once on mount (before the
  // config fetch enables loading), then stripped so a refresh shows the
  // page's normal defaults.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const person = (key: string) => {
      const id = Number(params.get(key));
      return Number.isInteger(id) && id > 0 ? id : null;
    };
    const owner = person("openedBy");
    const closer = person("closedBy");
    if (owner == null && closer == null) return;
    setOpenedBy(owner);
    setClosedBy(closer);
    const linkTab = params.get("tab");
    if (linkTab === "done") {
      setTab("done");
      const linkRange = params.get("range");
      const from = params.get("from") ?? "";
      const to = params.get("to") ?? "";
      const day = /^\d{4}-\d{2}-\d{2}$/;
      if (linkRange === "custom" && day.test(from) && day.test(to)) {
        setCustom({ from, to });
        setPreset("custom");
      } else if (linkRange === "today" || linkRange === "7d" || linkRange === "30d") {
        setPreset(linkRange);
      } else {
        setPreset("all");
      }
    } else if (linkTab === "open") {
      setTab("open");
    }
    window.history.replaceState(null, "", window.location.pathname);
  }, []);

  const seq = useRef(0);
  // Which view the rows on screen belong to. A tap that changes the view
  // (tab, stat tile, filter, search, Done's dates) shows the skeleton until
  // its own rows arrive, so stale rows never pose as the new answer; a
  // background refresh of the same view (socket, minute tick) keeps the rows.
  const viewKey = JSON.stringify([
    tab,
    q,
    priority,
    openedBy,
    tab === "done" ? closedBy : null,
    tagId,
    source,
    tab === "done" ? range : null,
  ]);
  const [shownKey, setShownKey] = useState<string | null>(null);
  const load = useCallback(async () => {
    const mySeq = ++seq.current;
    const key = viewKey;
    try {
      const [list, s] = await Promise.all([
        listTickets(tab, {
          q,
          priority: priority || null,
          openedBy,
          closedBy: tab === "done" ? closedBy : null,
          tagId,
          source: source || null,
          ...range,
        }),
        getTicketCounts({ dayStart, ...range }),
      ]);
      if (mySeq !== seq.current) return;
      setTickets(list.tickets);
      setLimited(list.limited);
      setSummary(s);
      setShownKey(key);
      setError(null);
    } catch (e) {
      if (mySeq !== seq.current) return;
      setError(apiFailure(e, "Couldn't load the tickets.").message);
    }
  }, [tab, q, priority, openedBy, closedBy, tagId, source, range, dayStart, viewKey]);

  const loadOptions = useCallback(() => {
    getTicketFilterOptions()
      .then(setOptions)
      .catch(() => {});
  }, []);

  useEffect(() => {
    getTicketingConfig()
      .then((c) => {
        setEnabled(c.enabled);
        setCanWrite(c.canWrite);
      })
      .catch((e) => setError(apiFailure(e, "Couldn't reach the server.").message));
  }, []);

  useEffect(() => {
    if (enabled) loadOptions();
  }, [enabled, loadOptions]);

  useEffect(() => {
    if (!enabled) return;
    void load();
  }, [enabled, load]);

  function chooseTab(t: TicketTab) {
    if (t === tab) return;
    setLimited(false);
    setTab(t);
  }

  // Keep times and SLA current.
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const timer = useRef<number | null>(null);
  const reloadSoon = useCallback(() => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setNow(Date.now());
      void load();
      // A first ticket opened or closed by someone adds them to "Opened by" / "Closed by".
      loadOptions();
    }, 300);
  }, [load, loadOptions]);
  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current);
  }, []);
  useSocketEvent("ticketing:changed", reloadSoon, [reloadSoon]);
  useEffect(() => {
    window.addEventListener(TICKETS_CHANGED_EVENT, reloadSoon);
    return () => window.removeEventListener(TICKETS_CHANGED_EVENT, reloadSoon);
  }, [reloadSoon]);

  // The table's Assigned to picker. The row updates at once; the refetch that
  // announceTicketsChanged triggers (and other tabs' ticketing:changed) confirms it.
  const assign = useCallback(async (t: Ticket, userId: number | null) => {
    const toastId = `ticket-${t.id}`;
    try {
      const { ticket } = await updateTicket(t.id, { assigneeUserId: userId });
      setTickets((cur) => cur?.map((x) => (x.id === t.id ? { ...x, assignee: ticket.assignee } : x)) ?? cur);
      toast.success(ticket.assignee ? `${t.key} assigned to ${ticket.assignee.name}` : `${t.key} unassigned`, { id: toastId });
      announceTicketsChanged();
    } catch (e) {
      toast.error(apiFailure(e, "Couldn't assign the ticket.").message, { id: toastId });
    }
  }, []);

  if (enabled === false) {
    return (
      <div className="max-w-2xl mx-auto px-6 py-10 text-sm text-text-secondary">
        Ticketing is turned off. An admin sets <code className="text-text-primary">TICKETING_ENABLED=1</code> in{" "}
        <code className="text-text-primary">backend/.env</code> and restarts the backend.
      </div>
    );
  }

  const filtered = Boolean(q || priority || openedBy != null || (tab === "done" && closedBy != null) || tagId != null || source);
  function clearFilters() {
    setSearch("");
    setQ("");
    setPriority("");
    setOpenedBy(null);
    setClosedBy(null);
    setTagId(null);
    setSource("");
  }
  const emptyText =
    (tab === "done" ? `${EMPTY.done} ${rangePhrase(preset, custom)}.` : EMPTY[tab]) + (filtered ? " Try clearing the filters." : "");

  return (
    <div className="h-full overflow-y-auto bg-bg-base">
      <div className="max-w-7xl mx-auto px-3 sm:px-6 py-5 sm:py-8 space-y-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0 flex items-center gap-3">
            <span
              className={clsx("shrink-0 w-10 h-10 rounded-xl border flex items-center justify-center", TONE.accent)}
              aria-hidden
            >
              <TicketIcon size={20} />
            </span>
            <div className="min-w-0">
              <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Tickets</h1>
              <p className="text-sm text-text-tertiary mt-0.5">Client issues the team is working on. Clients never see this.</p>
            </div>
          </div>
          {canWrite && (
            <button
              type="button"
              onClick={() => setCreating(true)}
              className="inline-flex items-center gap-1.5 bg-text-accent hover:opacity-90 text-bg-base font-semibold px-3 py-2 rounded-lg text-sm transition-opacity"
            >
              <Plus size={15} /> New ticket
            </button>
          )}
        </div>

        <TicketStats
          summary={summary}
          // A tile counts every ticket, so it is "showing" only when the list
          // is unfiltered (and, for Closed today, on Done with today's range).
          active={!filtered && (tab !== "done" || preset === "today") ? tab : null}
          onPick={(t) => {
            // Show exactly the tickets the tile counts: no filters, and Done
            // limited to today.
            clearFilters();
            if (t === "done") setPreset("today");
            chooseTab(t);
          }}
        />

        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="max-w-full overflow-x-auto">
            <div role="tablist" aria-label="Tickets" className="inline-flex p-1 rounded-lg bg-bg-surface border border-border-subtle">
              {TABS.map((t) => {
                const n = summary?.tabs[t.tab];
                const active = tab === t.tab;
                return (
                  <button
                    key={t.tab}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => chooseTab(t.tab)}
                    className={clsx(
                      "px-2.5 sm:px-3 py-1.5 rounded-md border text-sm font-medium transition-colors inline-flex items-center gap-1.5 whitespace-nowrap",
                      active
                        ? "text-text-primary bg-[color-mix(in_srgb,var(--text-accent)_14%,transparent)] border-[color-mix(in_srgb,var(--text-accent)_40%,transparent)]"
                        : clsx("border-transparent text-text-tertiary hover:text-text-primary", HOVER_WASH)
                    )}
                  >
                    {t.label}
                    {n != null && (
                      <span
                        className={clsx(
                          "min-w-5 px-1.5 rounded-full border text-[11px] leading-[18px] font-semibold tabular-nums text-center",
                          TONE[n > 0 ? t.tone : "tertiary"]
                        )}
                      >
                        {n}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
          {tab === "done" && (
            <TicketDateRange value={preset} onChange={setPreset} custom={custom} onCustom={setCustom} now={now} />
          )}
        </div>

        <TicketFilters
          search={search}
          onSearch={setSearch}
          priority={priority}
          onPriority={setPriority}
          openedBy={openedBy}
          onOpenedBy={setOpenedBy}
          closedBy={tab === "done" ? closedBy : undefined}
          onClosedBy={setClosedBy}
          tagId={tagId}
          onTagId={setTagId}
          source={source}
          onSource={setSource}
          options={options}
          onClear={filtered ? clearFilters : undefined}
        />

        {error && (
          <div
            role="alert"
            className="text-sm text-text-primary bg-[color-mix(in_srgb,var(--status-offline)_10%,transparent)] border border-[color-mix(in_srgb,var(--status-offline)_35%,transparent)] rounded-md px-3 py-2"
          >
            {error}
          </div>
        )}

        {tab === "done" && limited && shownKey === viewKey && (
          <p className="text-xs text-text-tertiary">Showing the latest 200. Narrow the dates or filters to see older ones.</p>
        )}

        {!tickets || (shownKey !== viewKey && !error) ? (
          !error && <TicketTableSkeleton />
        ) : tickets.length === 0 ? (
          <div className="rounded-xl bg-bg-surface border border-border-subtle px-6 py-12 flex flex-col items-center gap-3 text-center text-sm text-text-tertiary">
            <span
              className={clsx(
                "w-11 h-11 rounded-xl border flex items-center justify-center",
                // Nothing left to do on an open tab is good news; an empty Done tab or search is just empty.
                TONE[filtered || tab === "done" ? "tertiary" : "success"]
              )}
              aria-hidden
            >
              {filtered ? <SearchX size={20} /> : tab === "done" ? <Inbox size={20} /> : <CheckCircle2 size={20} />}
            </span>
            {emptyText}
          </div>
        ) : (
          <TicketTable
            tickets={tickets}
            canAssign={canWrite}
            onAssign={assign}
            onOpen={(id) => {
              setOpenOnNotes(false);
              setOpenId(id);
            }}
          />
        )}
      </div>

      {openId != null && (
        <TicketDrawer
          key={`${openId}-${openOnNotes}`}
          id={openId}
          initialTab={openOnNotes ? "notes" : "message"}
          canWrite={canWrite}
          onClose={() => {
            setOpenId(null);
            setOpenOnNotes(false);
          }}
          onChanged={reloadSoon}
        />
      )}
      {creating && (
        <NewTicketDialog
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            setOpenId(id);
            reloadSoon();
            loadOptions();
          }}
        />
      )}
    </div>
  );
}
