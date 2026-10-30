"use client";

import { CalendarDays } from "lucide-react";

import type { TicketRange } from "@/lib/ticketing";

export type RangePreset = "today" | "yesterday" | "7d" | "30d" | "month" | "all" | "custom";
/** Custom range: local calendar days "YYYY-MM-DD", both inclusive. */
export type CustomDays = { from: string; to: string };

const PRESETS: { value: RangePreset; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "month", label: "This month" },
  { value: "all", label: "All time" },
  { value: "custom", label: "Custom range…" },
];

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const plusDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const fromDayKey = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
};

/** Local "YYYY-MM-DD". */
export function dayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The epoch-ms range a preset means on the browser's local calendar, as of `now`. */
export function rangeFor(preset: RangePreset, custom: CustomDays, now: Date): TicketRange {
  const today = startOfDay(now);
  const tomorrow = plusDays(today, 1);
  const r = (from: Date, to: Date) => ({ from: from.getTime(), to: to.getTime() });
  switch (preset) {
    case "today":
      return r(today, tomorrow);
    case "yesterday":
      return r(plusDays(today, -1), today);
    case "7d":
      return r(plusDays(today, -6), tomorrow);
    case "30d":
      return r(plusDays(today, -29), tomorrow);
    case "month":
      return r(new Date(today.getFullYear(), today.getMonth(), 1), tomorrow);
    case "all":
      return { from: null, to: null };
    case "custom": {
      const [a, b] = custom.from <= custom.to ? [custom.from, custom.to] : [custom.to, custom.from];
      return r(fromDayKey(a), plusDays(fromDayKey(b), 1));
    }
  }
}

const short = (d: Date) => d.toLocaleDateString(undefined, { day: "numeric", month: "short" });

/** The range as words after "No tickets closed …": "today", "in the last 7 days", "between 24 Oct and 30 Oct". */
export function rangePhrase(preset: RangePreset, custom: CustomDays): string {
  switch (preset) {
    case "today":
    case "yesterday":
      return preset;
    case "7d":
      return "in the last 7 days";
    case "30d":
      return "in the last 30 days";
    case "month":
      return "this month";
    case "all":
      return "yet";
    case "custom": {
      const [a, b] = custom.from <= custom.to ? [custom.from, custom.to] : [custom.to, custom.from];
      return a === b ? `on ${short(fromDayKey(a))}` : `between ${short(fromDayKey(a))} and ${short(fromDayKey(b))}`;
    }
  }
}

const FIELD =
  "text-sm rounded-md bg-bg-surface border border-border-subtle text-text-primary px-2.5 py-1.5 outline-none focus:border-text-accent";

/** Preset menu, plus From / To day pickers for a custom range. */
export function TicketDateRange({
  preset,
  custom,
  onPreset,
  onCustom,
}: {
  preset: RangePreset;
  custom: CustomDays;
  onPreset: (p: RangePreset) => void;
  onCustom: (c: CustomDays) => void;
}) {
  const today = dayKey(new Date());
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <CalendarDays size={15} className="text-text-tertiary shrink-0" aria-hidden />
      <select
        value={preset}
        onChange={(e) => onPreset(e.target.value as RangePreset)}
        aria-label="Date range"
        className={FIELD}
      >
        {PRESETS.map((p) => (
          <option key={p.value} value={p.value}>
            {p.label}
          </option>
        ))}
      </select>
      {preset === "custom" && (
        <>
          <input
            type="date"
            value={custom.from}
            max={today}
            onChange={(e) => e.target.value && onCustom({ ...custom, from: e.target.value })}
            aria-label="From"
            className={FIELD}
          />
          <span className="text-sm text-text-tertiary">to</span>
          <input
            type="date"
            value={custom.to}
            max={today}
            onChange={(e) => e.target.value && onCustom({ ...custom, to: e.target.value })}
            aria-label="To"
            className={FIELD}
          />
        </>
      )}
    </div>
  );
}
