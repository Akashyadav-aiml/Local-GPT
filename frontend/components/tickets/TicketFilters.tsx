"use client";

import { Search, X } from "lucide-react";

import { HOVER_WASH } from "@/components/tickets/TicketBits";

import {
  PRIORITIES,
  PRIORITY_LABEL,
  type TicketFilterOptions,
  type TicketPriority,
  type TicketSource,
} from "@/lib/ticketing";

const SELECT =
  "min-w-0 text-sm rounded-md bg-bg-surface border border-border-subtle text-text-primary px-2.5 py-2 outline-none focus:border-text-accent";

/**
 * Search + priority / tag (client) / source / opened-by filters, plus
 * closed-by while `closedBy` is given (the page passes it on the Done tab
 * only). The search box is controlled; the page debounces it. `onClear`
 * (shown while any filter is set) resets them all.
 */
export function TicketFilters({
  search,
  onSearch,
  priority,
  onPriority,
  openedBy,
  onOpenedBy,
  closedBy,
  onClosedBy,
  tagId,
  onTagId,
  source,
  onSource,
  options,
  onClear,
}: {
  search: string;
  onSearch: (v: string) => void;
  priority: TicketPriority | "";
  onPriority: (v: TicketPriority | "") => void;
  openedBy: number | null;
  onOpenedBy: (v: number | null) => void;
  /** undefined = hide the "Closed by" select. */
  closedBy?: number | null;
  onClosedBy: (v: number | null) => void;
  tagId: number | null;
  onTagId: (v: number | null) => void;
  source: TicketSource | "";
  onSource: (v: TicketSource | "") => void;
  options: TicketFilterOptions;
  onClear?: () => void;
}) {
  return (
    <div className="flex flex-col lg:flex-row lg:flex-wrap gap-2">
      <div className="relative flex-1 min-w-0 lg:min-w-[220px]">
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
      <div className="grid grid-cols-2 sm:flex sm:flex-wrap gap-2">
        <select
          value={tagId ?? ""}
          onChange={(e) => onTagId(e.target.value ? Number(e.target.value) : null)}
          aria-label="Tag"
          className={SELECT}
        >
          <option value="">All tags</option>
          {options.tags.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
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
          value={source}
          onChange={(e) => onSource(e.target.value as TicketSource | "")}
          aria-label="Source"
          className={SELECT}
        >
          <option value="">Chat and manual</option>
          <option value="chat">From chat</option>
          <option value="manual">Manual</option>
        </select>
        <select
          value={openedBy ?? ""}
          onChange={(e) => onOpenedBy(e.target.value ? Number(e.target.value) : null)}
          aria-label="Opened by"
          className={SELECT}
        >
          <option value="">Opened by anyone</option>
          {options.users.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name}
            </option>
          ))}
        </select>
        {closedBy !== undefined && (
          <select
            value={closedBy ?? ""}
            onChange={(e) => onClosedBy(e.target.value ? Number(e.target.value) : null)}
            aria-label="Closed by"
            className={SELECT}
          >
            <option value="">Closed by anyone</option>
            {options.closers.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
        )}
        {onClear && (
          <button
            type="button"
            onClick={onClear}
            className={`inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-md text-sm text-text-tertiary hover:text-text-primary transition-colors ${HOVER_WASH}`}
          >
            <X size={14} aria-hidden /> Clear filters
          </button>
        )}
      </div>
    </div>
  );
}
