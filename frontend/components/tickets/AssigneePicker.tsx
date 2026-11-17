"use client";

// Who works a ticket: a trigger (the assignee, or "Assign") that opens a
// searchable list of everyone who can take tickets: enabled admins and
// operators from the presence roster (viewers can't work tickets, and the
// backend refuses them). Used in the Tickets table and the ticket panel.
// The list is portalled to <body> with fixed positioning, so the table's
// rounded overflow-hidden frame can't clip it; clicks inside it stop at the
// popover, so a table row behind it doesn't open the ticket.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Check, ChevronDown, Loader2, Search, UserMinus, UserPlus } from "lucide-react";

import Avatar from "@/components/Avatar";
import { HOVER_WASH } from "@/components/tickets/TicketBits";
import { mediaUrl } from "@/lib/api";
import { listPresence, type PresenceRow } from "@/lib/presence";
import type { TicketPerson } from "@/lib/ticketing";

type Person = { id: number; name: string; detail: string; photoUrl: string | null; online: boolean; search: string };
type Option = { key: string; person: Person | null };

const ROLE_LABEL: Record<PresenceRow["role"], string> = { admin: "Admin", operator: "Employee", viewer: "Viewer" };
const WIDTH = 296;
const GAP = 6;
const LIST_MAX_H = 320;

// One roster for every picker on the page; each open refreshes it in the
// background (presence dots move), showing the last copy meanwhile.
let cache: Person[] | null = null;
let inflight: Promise<Person[]> | null = null;

function toPerson(r: PresenceRow): Person {
  const name = r.employee_name || r.username;
  return {
    id: r.user_id,
    name,
    detail: [r.job_title, r.department_name].filter(Boolean).join(" · ") || ROLE_LABEL[r.role],
    photoUrl: r.photo_url,
    online: r.status === "online",
    search: [name, r.username, r.job_title, r.department_name].filter(Boolean).join(" ").toLowerCase(),
  };
}

function loadPeople(): Promise<Person[]> {
  if (!inflight) {
    inflight = listPresence()
      .then((rows) => {
        cache = rows
          .filter((r) => r.enabled && r.role !== "viewer")
          .map(toPerson)
          .sort((a, b) => a.name.localeCompare(b.name));
        return cache;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** The roster (null until loaded), for the trigger's avatar photo. */
function usePeople(enabled: boolean): Person[] | null {
  const [people, setPeople] = useState<Person[] | null>(cache);
  useEffect(() => {
    if (!enabled || cache) return;
    let alive = true;
    loadPeople()
      .then((list) => {
        if (alive) setPeople(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [enabled]);
  return people;
}

export function AssigneePicker({
  assignee,
  canAssign,
  onAssign,
  className,
}: {
  assignee: TicketPerson | null;
  /** false: shows the assignee (or a dash) read-only. */
  canAssign: boolean;
  /** Saves the choice (null = unassign); the caller reports errors. */
  onAssign: (userId: number | null) => Promise<unknown>;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const people = usePeople(canAssign);
  const photoUrl = assignee ? (people?.find((p) => p.id === assignee.id)?.photoUrl ?? null) : null;

  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  const choose = useCallback(
    async (userId: number | null) => {
      close();
      if (userId === (assignee?.id ?? null)) return;
      setSaving(true);
      try {
        await onAssign(userId);
      } finally {
        setSaving(false);
      }
    },
    [assignee, onAssign, close]
  );

  if (!canAssign) {
    return assignee ? (
      <span className={clsx("inline-flex items-center gap-2 min-w-0", className)}>
        <PersonAvatar name={assignee.name} size={22} />
        <span className="truncate text-text-secondary">{assignee.name}</span>
      </span>
    ) : (
      <span className={clsx("text-text-tertiary", className)}>—</span>
    );
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={saving}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={assignee ? `Assigned to ${assignee.name}. Change` : "Assign this ticket"}
        title={assignee ? `Assigned to ${assignee.name}` : "Assign to an employee"}
        onClick={(e) => {
          // The table row behind opens the ticket on click.
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className={clsx(
          "group inline-flex items-center gap-2 max-w-full min-w-0 rounded-full text-sm transition-colors disabled:opacity-60",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-accent/60",
          assignee
            ? clsx("pl-0.5 pr-2 py-0.5 -ml-0.5 text-text-secondary hover:text-text-primary", HOVER_WASH)
            : "px-2.5 py-1 border border-dashed border-border-subtle text-text-tertiary hover:text-text-primary hover:border-text-tertiary/60",
          className
        )}
      >
        {assignee ? (
          <>
            <PersonAvatar name={assignee.name} photoUrl={photoUrl} size={22} />
            <span className="truncate">{assignee.name}</span>
          </>
        ) : (
          <>
            <UserPlus size={14} aria-hidden className="shrink-0" />
            <span>Assign</span>
          </>
        )}
        {saving ? (
          <Loader2 size={13} className="animate-spin shrink-0" aria-hidden />
        ) : (
          <ChevronDown size={13} aria-hidden className="shrink-0 opacity-0 group-hover:opacity-70 group-focus-visible:opacity-70" />
        )}
      </button>
      {open && <Popover anchor={triggerRef} current={assignee} onPick={(id) => void choose(id)} onClose={close} />}
    </>
  );
}

function Popover({
  anchor,
  current,
  onPick,
  onClose,
}: {
  anchor: RefObject<HTMLButtonElement>;
  current: TicketPerson | null;
  onPick: (userId: number | null) => void;
  onClose: () => void;
}) {
  const [people, setPeople] = useState<Person[] | null>(cache);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useRef(`assignee-${Math.random().toString(36).slice(2, 8)}`).current;

  useEffect(() => {
    let alive = true;
    loadPeople()
      .then((list) => {
        if (alive) setPeople(list);
      })
      .catch(() => {
        if (alive && !cache) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  // Below the trigger, or above it when the viewport has no room below.
  useLayoutEffect(() => {
    const r = anchor.current?.getBoundingClientRect();
    if (!r) return;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - WIDTH - 8));
    const below = window.innerHeight - r.bottom;
    setPos(
      below < LIST_MAX_H + 80 && r.top > below ? { left, bottom: window.innerHeight - r.top + GAP } : { left, top: r.bottom + GAP }
    );
  }, [anchor]);

  // An outside click, a resize or a page scroll closes it (a fixed popover would drift off its row).
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!boxRef.current?.contains(t) && !anchor.current?.contains(t)) onClose();
    };
    const onScroll = (e: Event) => {
      if (!boxRef.current?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
    };
  }, [anchor, onClose]);

  const options = useMemo<Option[]>(() => {
    const q = query.trim().toLowerCase();
    const matches = (people ?? []).filter((p) => !q || p.search.includes(q));
    // The current assignee first, then everyone else by name.
    matches.sort((a, b) => Number(b.id === current?.id) - Number(a.id === current?.id));
    const list: Option[] = matches.map((p) => ({ key: `u:${p.id}`, person: p }));
    // Last, so Enter on a fresh list keeps the current assignee instead of clearing it.
    if (current && !q) list.push({ key: "none", person: null });
    return list;
  }, [people, query, current]);

  useEffect(() => {
    setActive(0);
  }, [query]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active]);

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!options.length) return;
      setActive((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const o = options[active];
      if (o) onPick(o.person?.id ?? null);
    } else if (e.key === "Escape") {
      // Closes the list only; the ticket panel's window-level Escape skips a handled key.
      e.preventDefault();
      onClose();
    } else if (e.key === "Tab") {
      onClose();
    }
  }

  if (!pos) return null;
  return createPortal(
    <div
      ref={boxRef}
      // React events bubble through portals: keep clicks off the table row.
      onClick={(e) => e.stopPropagation()}
      style={{ position: "fixed", left: pos.left, top: pos.top, bottom: pos.bottom, width: WIDTH }}
      className="z-[60] rounded-xl border border-border-subtle bg-bg-surface shadow-xl overflow-hidden"
    >
      <div className="p-2 border-b border-border-subtle">
        <label className="relative block">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-tertiary" aria-hidden />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-activedescendant={options[active] ? `${listId}-${options[active].key}` : undefined}
            aria-label="Search employees"
            className="w-full bg-bg-base border border-border-subtle rounded-lg pl-8 pr-3 py-1.5 text-sm text-text-primary outline-none focus:border-text-accent/50"
          />
        </label>
      </div>
      <ul
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label="Employees"
        className="overflow-y-auto py-1"
        style={{ maxHeight: LIST_MAX_H }}
      >
        {!people &&
          !failed &&
          [0, 1, 2, 3].map((i) => (
            <li key={i} className="flex items-center gap-2.5 px-3 py-2" aria-hidden>
              <span className="w-7 h-7 rounded-full bg-bg-elevated animate-pulse" />
              <span className="h-3 w-32 rounded bg-bg-elevated animate-pulse" />
            </li>
          ))}
        {failed && <li className="px-3 py-4 text-sm text-text-tertiary text-center">Couldn&apos;t load the employees.</li>}
        {people && options.length === 0 && <li className="px-3 py-4 text-sm text-text-tertiary text-center">No one matches.</li>}
        {options.map((o, i) => {
          const selected = !!o.person && o.person.id === current?.id;
          return (
            <li
              key={o.key}
              id={`${listId}-${o.key}`}
              role="option"
              aria-selected={selected}
              data-active={i === active ? "true" : undefined}
              onMouseEnter={() => setActive(i)}
              // mousedown, so the pick lands before the search box blurs.
              onMouseDown={(e) => {
                e.preventDefault();
                onPick(o.person?.id ?? null);
              }}
              className={clsx("flex items-center gap-2.5 px-3 py-1.5 cursor-pointer", i === active && "bg-bg-elevated")}
            >
              {o.person ? (
                <>
                  <span className="relative shrink-0">
                    <PersonAvatar name={o.person.name} photoUrl={o.person.photoUrl} size={28} />
                    <span
                      className={clsx(
                        "absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-bg-surface",
                        o.person.online ? "bg-status-online" : "bg-text-tertiary/50"
                      )}
                      aria-hidden
                    />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-text-primary truncate">{o.person.name}</span>
                    <span className="block text-[11px] text-text-tertiary truncate">
                      {o.person.detail}
                      {o.person.online ? " · online" : ""}
                    </span>
                  </span>
                  {selected && <Check size={15} className="shrink-0 text-text-accent" aria-hidden />}
                </>
              ) : (
                <>
                  <span className="w-7 h-7 shrink-0 rounded-full border border-dashed border-border-subtle flex items-center justify-center text-text-tertiary">
                    <UserMinus size={14} aria-hidden />
                  </span>
                  <span className="text-sm text-text-secondary">Unassign</span>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </div>,
    document.body
  );
}

function PersonAvatar({ name, photoUrl = null, size }: { name: string; photoUrl?: string | null; size: number }) {
  return <Avatar src={photoUrl ? mediaUrl(photoUrl) : null} alt={name} initials={name} size={size} className="shrink-0" />;
}
