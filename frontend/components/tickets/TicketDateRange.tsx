"use client";

import clsx from "clsx";

import { dayStartOf } from "@/components/tickets/TicketBits";
import type { TicketRange } from "@/lib/ticketing";

export type RangePreset = "today" | "7d" | "30d" | "all";

const PRESETS: { value: RangePreset; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "all", label: "All" },
];

const DAYS: Record<Exclude<RangePreset, "all">, number> = { today: 1, "7d": 7, "30d": 30 };

/** Local calendar days ending today: from midnight N-1 days ago (inclusive) to tomorrow's midnight (exclusive). */
export function rangeFor(preset: RangePreset, now: number): TicketRange {
  if (preset === "all") return { from: null, to: null };
  const today = new Date(dayStartOf(now));
  const from = new Date(today);
  from.setDate(from.getDate() - (DAYS[preset] - 1));
  const to = new Date(today);
  to.setDate(to.getDate() + 1);
  return { from: from.getTime(), to: to.getTime() };
}

/** "today", "in the last 7 days", … for empty states. */
export function rangePhrase(preset: RangePreset): string {
  return preset === "today" ? "today" : preset === "all" ? "yet" : `in the last ${DAYS[preset]} days`;
}

/** Closed-date presets for the Done tab. */
export function TicketDateRange({ value, onChange }: { value: RangePreset; onChange: (p: RangePreset) => void }) {
  return (
    <div role="group" aria-label="Closed" className="inline-flex p-1 rounded-lg bg-bg-surface border border-border-subtle">
      {PRESETS.map((p) => (
        <button
          key={p.value}
          type="button"
          aria-pressed={value === p.value}
          onClick={() => onChange(p.value)}
          className={clsx(
            "px-2.5 py-1 rounded-md text-xs font-medium transition-colors",
            value === p.value ? "bg-bg-elevated text-text-primary" : "text-text-tertiary hover:text-text-primary"
          )}
        >
          {p.label}
        </button>
      ))}
    </div>
  );
}
