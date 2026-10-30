"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { CheckCircle2, Ban, MessageSquareQuote, Plus, Ticket as TicketIcon, Users } from "lucide-react";

import { TagPill } from "@/components/ticketing/TagPill";
import { NewTicketDialog } from "@/components/tickets/NewTicketDialog";
import { ago } from "@/components/tickets/TicketBits";
import {
  TicketDateRange,
  dayKey,
  rangeFor,
  rangePhrase,
  type CustomDays,
  type RangePreset,
} from "@/components/tickets/TicketDateRange";
import { TicketDrawer } from "@/components/tickets/TicketDrawer";
import { apiFailure } from "@/lib/employees";
import { useSocketEvent } from "@/lib/realtime";
import {
  TICKETS_CHANGED_EVENT,
  getTicketCounts,
  getTicketingConfig,
  listTickets,
  type Ticket,
  type TicketCounts,
  type TicketRange,
  type TicketView,
} from "@/lib/ticketing";

const TABS: { view: TicketView; label: string }[] = [
  { view: "mine", label: "Open · Mine" },
  { view: "open", label: "Open · All" },
  { view: "closed", label: "Done" },
];

/**
 * /tickets — WhatsApp tickets. One opens when an employee replies "checking"
 * from the portal to a client's message in a tagged group, and closes when
 * they reply "done" (or someone presses Done here). Everyone sees every
 * ticket; nothing here ever shows in the chat or is sent to WhatsApp.
 */
export default function TicketsPage() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [canWrite, setCanWrite] = useState(false);
  const [view, setView] = useState<TicketView>("mine");
  const [tickets, setTickets] = useState<Ticket[] | null>(null);
  const [counts, setCounts] = useState<TicketCounts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [, setTick] = useState(0);
  // Default Today; the open tabs filter on when a ticket opened, Done on when it closed.
  const [preset, setPreset] = useState<RangePreset>("today");
  const [custom, setCustom] = useState<CustomDays>(() => {
    const t = dayKey(new Date());
    return { from: t, to: t };
  });
  // Changes at midnight (the minute tick re-renders), so "Today" rolls over.
  const today = dayKey(new Date());
  const range = useMemo(
    () => rangeFor(preset, custom, new Date()),
    // `today` is a dependency only so the range rolls over at midnight.
    [preset, custom.from, custom.to, today]
  );

  const load = useCallback(async (v: TicketView, r: TicketRange) => {
    try {
      const [list, c] = await Promise.all([listTickets(v, r), getTicketCounts(r)]);
      setTickets(list);
      setCounts(c);
      setError(null);
    } catch (e) {
      setError(apiFailure(e, "Couldn't load the tickets.").message);
    }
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
    if (!enabled) return;
    setTickets(null);
    void load(view, range);
  }, [enabled, view, range, load]);

  // Keep "12m ago" honest.
  useEffect(() => {
    const id = window.setInterval(() => setTick((n) => n + 1), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const timer = useRef<number | null>(null);
  const reloadSoon = useCallback(() => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void load(view, range), 300);
  }, [load, view, range]);
  useSocketEvent("ticketing:changed", reloadSoon, [reloadSoon]);
  useEffect(() => {
    window.addEventListener(TICKETS_CHANGED_EVENT, reloadSoon);
    return () => window.removeEventListener(TICKETS_CHANGED_EVENT, reloadSoon);
  }, [reloadSoon]);

  if (enabled === false) {
    return (
      <div className="max-w-2xl mx-auto px-6 py-10 text-sm text-text-secondary">
        Ticketing is turned off. An admin sets <code className="text-text-primary">TICKETING_ENABLED=1</code> in{" "}
        <code className="text-text-primary">backend/.env</code> and restarts the backend.
      </div>
    );
  }

  const tabCount = (v: TicketView) => (v === "mine" ? counts?.mine : v === "open" ? counts?.open : counts?.closed);
  const phrase = rangePhrase(preset, custom);

  return (
    <div className="h-full overflow-y-auto bg-bg-base">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
        <div className="flex items-start justify-between gap-4 flex-wrap mb-5">
          <div>
            <h1 className="text-2xl font-semibold text-text-primary tracking-tight">Tickets</h1>
            <p className="text-sm text-text-tertiary mt-1 max-w-2xl">
              A ticket opens when someone replies &ldquo;checking&rdquo; from the portal to a client&apos;s message in a
              tagged group, and closes on &ldquo;done&rdquo;. Clients never see any of this.
            </p>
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

        <div className="flex items-center justify-between gap-3 flex-wrap mb-4">
          <div role="tablist" aria-label="Tickets" className="inline-flex p-1 rounded-lg bg-bg-surface border border-border-subtle">
            {TABS.map((t) => {
              const n = tabCount(t.view);
              return (
                <button
                  key={t.view}
                  type="button"
                  role="tab"
                  aria-selected={view === t.view}
                  onClick={() => setView(t.view)}
                  className={clsx(
                    "px-3 py-1.5 rounded-md text-sm font-medium transition-colors inline-flex items-center gap-1.5",
                    view === t.view ? "bg-bg-elevated text-text-primary" : "text-text-tertiary hover:text-text-primary"
                  )}
                >
                  {t.label}
                  {n != null && <span className="text-xs tabular-nums text-text-tertiary">{n}</span>}
                </button>
              );
            })}
          </div>
          <TicketDateRange preset={preset} custom={custom} onPreset={setPreset} onCustom={setCustom} />
        </div>

        {view !== "closed" && counts && counts.openBefore > 0 && (
          <div className="mb-3 flex items-center gap-2 flex-wrap text-sm text-text-secondary">
            <span>
              {counts.openBefore} more open ticket{counts.openBefore === 1 ? "" : "s"} opened before this range.
            </span>
            <button type="button" onClick={() => setPreset("all")} className="text-text-accent hover:underline">
              Show all time
            </button>
          </div>
        )}

        {error && (
          <div className="mb-4 text-sm text-text-accent bg-[var(--gold-hover)] border border-border-subtle rounded-md px-3 py-2">
            {error}
          </div>
        )}

        {!tickets ? (
          !error && (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-hidden>
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-[196px] rounded-xl bg-bg-surface border border-border-subtle animate-pulse" />
              ))}
            </div>
          )
        ) : tickets.length === 0 ? (
          <div className="rounded-xl bg-bg-surface border border-border-subtle px-6 py-12 text-center text-sm text-text-tertiary">
            {view === "mine"
              ? `No open tickets of yours ${phrase}.`
              : view === "open"
                ? `No open tickets ${phrase}.`
                : `No tickets closed ${phrase}.`}
          </div>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {tickets.map((t) => (
              <li key={t.id} className="min-w-0">
                <TicketCard ticket={t} onOpen={() => setOpenId(t.id)} />
              </li>
            ))}
          </ul>
        )}
      </div>

      {openId != null && (
        <TicketDrawer id={openId} canWrite={canWrite} onClose={() => setOpenId(null)} onChanged={reloadSoon} />
      )}
      {creating && (
        <NewTicketDialog
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            setOpenId(id);
            reloadSoon();
          }}
        />
      )}
    </div>
  );
}

function initials(name: string | null | undefined): string {
  const parts = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  return (parts.slice(0, 2).map((p) => p[0]!.toUpperCase()).join("") || "?");
}

// Bold colour per state: gold = open (needs work), green = done, grey = not a ticket.
const TONE = {
  open: {
    label: "Open",
    band: "bg-text-accent",
    head: "bg-[color-mix(in_srgb,var(--text-accent)_14%,transparent)]",
    key: "text-text-accent",
    pill: "bg-text-accent text-bg-base",
  },
  done: {
    label: "Done",
    band: "bg-green-500",
    head: "bg-green-500/15",
    key: "text-green-500",
    pill: "bg-green-500 text-white",
  },
  notTicket: {
    label: "Not a ticket",
    band: "bg-zinc-500",
    head: "bg-zinc-500/15",
    key: "text-text-secondary",
    pill: "bg-zinc-500 text-white",
  },
} as const;

/** A punched hole on each side of the tear line, cut out of the card in the page colour. */
function Notches() {
  const hole = "absolute top-1/2 -translate-y-1/2 w-5 h-5 rounded-full bg-bg-base border border-border-subtle";
  return (
    <>
      <span className={clsx(hole, "-left-2.5")} aria-hidden />
      <span className={clsx(hole, "-right-2.5")} aria-hidden />
    </>
  );
}

/**
 * One ticket, drawn as a ticket: a coloured header with the number and state,
 * the client's message, then a dashed tear line with punched holes and a stub
 * saying who opened it and who closed it.
 */
function TicketCard({ ticket: t, onOpen }: { ticket: Ticket; onOpen: () => void }) {
  const notTicket = t.closeReason === "not_a_ticket";
  const tone = t.status === "open" ? TONE.open : notTicket ? TONE.notTicket : TONE.done;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="relative w-full h-full flex flex-col text-left rounded-2xl bg-bg-surface border border-border-subtle shadow-sm overflow-hidden hover:shadow-lg hover:-translate-y-0.5 transition-[box-shadow,transform]"
    >
      <span className={clsx("absolute inset-y-0 left-0 w-1.5", tone.band)} aria-hidden />

      <div className={clsx("flex items-center gap-2 pl-5 pr-4 py-3", tone.head)}>
        <TicketIcon size={18} strokeWidth={2.25} className={clsx("shrink-0", tone.key)} aria-hidden />
        <span className={clsx("text-lg font-extrabold tracking-tight tabular-nums", tone.key)}>{t.key}</span>
        <span
          className={clsx(
            "ml-auto shrink-0 text-[11px] font-bold uppercase tracking-wider px-2.5 py-1 rounded-full",
            tone.pill
          )}
        >
          {tone.label}
        </span>
      </div>

      <div className="flex-1 flex flex-col pl-5 pr-4 pt-3">
        <div className="flex items-center gap-2 min-w-0">
          {t.tag && <TagPill tag={t.tag} className="max-w-[45%] shrink-0 font-semibold" />}
          <span className="inline-flex items-center gap-1 min-w-0 text-xs text-text-tertiary">
            <Users size={12} className="shrink-0" aria-hidden />
            <span className="truncate">{t.groupName}</span>
          </span>
        </div>

        <div className="mt-3 flex-1 rounded-lg bg-bg-base border border-border-subtle px-3 py-2.5 min-w-0">
          <div className="flex items-center gap-1.5 text-xs text-text-tertiary mb-1 min-w-0">
            <MessageSquareQuote size={13} className="shrink-0" aria-hidden />
            <span className="truncate font-semibold text-text-secondary">{t.sourceSenderName ?? "Client"}</span>
          </div>
          <p className="text-[15px] font-medium text-text-primary line-clamp-3 break-words">
            {t.sourceText || <span className="italic font-normal text-text-tertiary">(no text)</span>}
          </p>
        </div>

        {t.category && (
          <span className="mt-3 self-start text-xs font-semibold px-2 py-0.5 rounded-full bg-bg-elevated text-text-secondary">
            {t.category}
          </span>
        )}
      </div>

      <div className="relative my-3" aria-hidden>
        <div className="mx-5 border-t-2 border-dashed border-[color-mix(in_srgb,var(--text-primary)_22%,transparent)]" />
        <Notches />
      </div>

      <div className="pl-5 pr-4 pb-3.5 space-y-1.5 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={clsx(
              "w-6 h-6 shrink-0 rounded-full text-[10px] font-bold inline-flex items-center justify-center",
              tone.pill
            )}
            aria-hidden
          >
            {initials(t.openedBy?.name)}
          </span>
          <span className="min-w-0 truncate text-text-tertiary">
            Opened by <span className="text-text-primary font-semibold">{t.openedBy?.name ?? "—"}</span>
          </span>
          <span className="ml-auto shrink-0 text-text-tertiary">{ago(t.openedAt)}</span>
        </div>
        {t.status === "closed" && t.closedAt != null && (
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-6 h-6 shrink-0 inline-flex items-center justify-center" aria-hidden>
              {notTicket ? (
                <Ban size={15} className="text-text-tertiary" />
              ) : (
                <CheckCircle2 size={15} strokeWidth={2.5} className="text-green-500" />
              )}
            </span>
            <span className="min-w-0 truncate text-text-tertiary">
              {notTicket ? "Not a ticket, by" : "Done by"}{" "}
              <span className="text-text-primary font-semibold">{t.closedBy?.name ?? "—"}</span>
            </span>
            <span className="ml-auto shrink-0 text-text-tertiary">{ago(t.closedAt)}</span>
          </div>
        )}
      </div>
    </button>
  );
}
