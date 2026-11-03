"use client";

import { Search, X } from "lucide-react";

import { PRIORITIES, PRIORITY_LABEL, type TicketPerson, type TicketPriority } from "@/lib/ticketing";

const SELECT =
  "min-w-0 text-sm rounded-md bg-bg-surface border border-border-subtle text-text-primary px-2.5 py-2 outline-none focus:border-text-accent";

/** Search + priority / opened-by filters. The search box is controlled; the page debounces it. */
export function TicketFilters({
  search,
  onSearch,
  priority,
  onPriority,
  openedBy,
  onOpenedBy,
  openers,
}: {
  search: string;
  onSearch: (v: string) => void;
  priority: TicketPriority | "";
  onPriority: (v: TicketPriority | "") => void;
  openedBy: number | null;
  onOpenedBy: (v: number | null) => void;
  openers: TicketPerson[];
}) {
  return (
    <div className="flex flex-col sm:flex-row sm:flex-wrap gap-2">
      <div className="relative flex-1 min-w-0 sm:min-w-[220px]">
        <Search size={15} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-text-tertiary pointer-events-none" aria-hidden />
        <input
          type="search"
          value={search}
          onChange={(e) => onSearch(e.target.value)}
          placeholder="Search ticket no, client, MT5 login, subject"
          aria-label="Search tickets"
          className="w-full text-sm rounded-md bg-bg-surface border border-border-subtle text-text-primary pl-8 pr-8 py-2 outline-none focus:border-text-accent placeholder:text-text-disabled [&::-webkit-search-cancel-button]:hidden"
        />
        {search && (
          <button
            type="button"
            onClick={() => onSearch("")}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded text-text-tertiary hover:text-text-primary"
            aria-label="Clear search"
          >
            <X size={14} />
          </button>
        )}
      </div>
      <div className="grid grid-cols-2 sm:flex gap-2">
        <select
          value={priority}
          onChange={(e) => onPriority(e.target.value as TicketPriority | "")}
          aria-label="Priority"
          className={SELECT}
        >
          <option value="">All priorities</option>
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {PRIORITY_LABEL[p]}
            </option>
          ))}
        </select>
        <select
          value={openedBy ?? ""}
          onChange={(e) => onOpenedBy(e.target.value ? Number(e.target.value) : null)}
          aria-label="Opened by"
          className={SELECT}
        >
          <option value="">Opened by anyone</option>
          {openers.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
