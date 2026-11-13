"use client";

import clsx from "clsx";

import { HOVER_WASH, dayStartOf } from "@/components/tickets/TicketBits";
import type { TicketRange } from "@/lib/ticketing";

export type RangePreset = "today" | "7d" | "30d" | "all" | "custom";
/** Custom range: local calendar days "YYYY-MM-DD", both inclusive. */
export type CustomDays = { from: string; to: string };

const PRESETS: { value: RangePreset; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "all", label: "All" },
  { value: "custom", label: "Custom" },
];

const DAYS: Record<"today" | "7d" | "30d", number> = { today: 1, "7d": 7, "30d": 30 };

/** "YYYY-MM-DD" of a local date. */
export function dayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Local midnight of a "YYYY-MM-DD" day (epoch ms), or null when malformed. */
function dayStartOfKey(key: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

/**
 * The closed-date range for a preset, in local calendar days: from midnight of
 * the first day (inclusive) to midnight after the last day (exclusive).
 */
export function rangeFor(preset: RangePreset, now: number, custom: CustomDays): TicketRange {
  if (preset === "all") return { from: null, to: null };
  if (preset === "custom") {
    const from = dayStartOfKey(custom.from);
    const last = dayStartOfKey(custom.to);
    if (from == null || last == null) return { from: null, to: null };
    const to = new Date(last);
    to.setDate(to.getDate() + 1);
    return { from, to: to.getTime() };
  }
  const today = new Date(dayStartOf(now));
  const from = new Date(today);
  from.setDate(from.getDate() - (DAYS[preset] - 1));
  const to = new Date(today);
  to.setDate(to.getDate() + 1);
  return { from: from.getTime(), to: to.getTime() };
}

/** "today", "in the last 7 days", "from 1 Nov to 3 Nov", … for empty states. */
export function rangePhrase(preset: RangePreset, custom: CustomDays): string {
  if (preset === "today") return "today";
  if (preset === "all") return "yet";
  if (preset === "custom") {
    const fmt = (k: string) => {
      const t = dayStartOfKey(k);
      return t == null ? k : new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short" });
    };
    return custom.from === custom.to ? `on ${fmt(custom.from)}` : `from ${fmt(custom.from)} to ${fmt(custom.to)}`;
  }
  return `in the last ${DAYS[preset]} days`;
}

// Native date pickers follow `color-scheme`; the portal is dark unless <html data-theme="light">.
const DATE_INPUT =
  "text-xs rounded-md bg-bg-surface border border-border-subtle text-text-primary px-2 py-1.5 outline-none focus:border-text-accent [color-scheme:dark] [html[data-theme=light]_&]:[color-scheme:light]";

/**
 * Day-range presets (Today, 7 days, 30 days, All) plus a Custom from–to day
 * range. Tickets and Employees filter by closed date (the default `label`);
 * the Development board passes "Added" and filters by creation date.
 */
export function TicketDateRange({
  value,
  onChange,
  custom,
  onCustom,
  now,
  label = "Closed",
  idPrefix = "tickets",
}: {
  value: RangePreset;
  onChange: (p: RangePreset) => void;
  custom: CustomDays;
  onCustom: (c: CustomDays) => void;
  now: number;
  /** What the dates are, for screen readers: "Closed", "Added", … */
  label?: string;
  /** Keeps the two date inputs' ids unique when a page shows more than one picker. */
  idPrefix?: string;
}) {
  const today = dayKey(new Date(now));
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1.5">
        {PRESETS.map((p) => (
          <button
            key={p.value}
            type="button"
            aria-pressed={value === p.value}
            onClick={() => onChange(p.value)}
            className={clsx(
              "px-3 py-1.5 rounded-md border text-xs font-medium transition-colors",
              value === p.value
                ? "text-text-accent bg-[color-mix(in_srgb,var(--text-accent)_12%,transparent)] border-[color-mix(in_srgb,var(--text-accent)_45%,transparent)] font-semibold"
                : clsx("bg-bg-surface border-border-subtle text-text-secondary hover:text-text-primary", HOVER_WASH)
            )}
          >
            {p.label}
          </button>
        ))}
      </div>
      {value === "custom" && (
        <div className="inline-flex items-center gap-1.5 text-xs text-text-tertiary">
          <label className="sr-only" htmlFor={`${idPrefix}-from`}>
            {label} from
          </label>
          <input
            id={`${idPrefix}-from`}
            type="date"
            value={custom.from}
            max={custom.to || today}
            onChange={(e) => e.target.value && onCustom({ ...custom, from: e.target.value })}
            className={DATE_INPUT}
          />
          <span aria-hidden>to</span>
          <label className="sr-only" htmlFor={`${idPrefix}-to`}>
            {label} to
          </label>
          <input
            id={`${idPrefix}-to`}
            type="date"
            value={custom.to}
            min={custom.from}
            max={today}
            onChange={(e) => e.target.value && onCustom({ ...custom, to: e.target.value })}
            className={DATE_INPUT}
          />
        </div>
      )}
    </div>
  );
}
