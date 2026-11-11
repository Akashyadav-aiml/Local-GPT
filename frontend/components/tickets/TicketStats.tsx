import type { CSSProperties } from "react";
import clsx from "clsx";
import { AlarmClock, CheckCircle2, Hourglass, Inbox } from "lucide-react";

import type { TicketSummary, TicketTab } from "@/lib/ticketing";

type Tile = {
  label: string;
  count: (s: TicketSummary) => number;
  icon: typeof Inbox;
  /** The list that shows exactly these tickets (Done = closed today). */
  tab: TicketTab;
  /**
   * The tile's colour, a theme token. Same meaning as the pills in TicketBits:
   * gold = open, red = past SLA, grey = waiting, green = done.
   */
  tone: string;
  /** Turns the number the tile's colour and deepens the tint while it is above zero. */
  alert?: boolean;
};

const TILES: Tile[] = [
  { label: "Open now", count: (s) => s.openNow, icon: Inbox, tab: "open", tone: "var(--text-accent)" },
  { label: "Past SLA", count: (s) => s.pastSla, icon: AlarmClock, tab: "overdue", tone: "var(--status-offline)", alert: true },
  { label: "Waiting on client", count: (s) => s.waiting, icon: Hourglass, tab: "waiting", tone: "var(--status-away)" },
  { label: "Closed today", count: (s) => s.closedToday, icon: CheckCircle2, tab: "done", tone: "var(--status-online)" },
];

// Every colour below is the tile's `--tone` mixed into the theme's surface or
// text colour, so both themes stay readable.
const TONED_TEXT = "text-[color-mix(in_srgb,var(--tone)_80%,var(--text-primary))]";

/**
 * The four headline numbers from /tickets/summary. Each tile is a button that
 * shows its tickets in the list below (`onPick`); `active` marks the tile
 * whose list is showing.
 */
export function TicketStats({
  summary,
  active,
  onPick,
}: {
  summary: TicketSummary | null;
  active: TicketTab | null;
  onPick: (tab: TicketTab) => void;
}) {
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      {TILES.map((t) => {
        const Icon = t.icon;
        const n = summary ? t.count(summary) : null;
        const alert = Boolean(t.alert && n);
        const on = active === t.tab;
        return (
          <button
            key={t.label}
            type="button"
            onClick={() => onPick(t.tab)}
            aria-pressed={on}
            title={`Show ${t.label.toLowerCase()}`}
            style={{ "--tone": t.tone } as CSSProperties}
            className={clsx(
              "relative overflow-hidden rounded-xl border pl-5 pr-4 py-3 min-w-0 text-left transition-colors",
              "border-[color-mix(in_srgb,var(--tone)_28%,transparent)] hover:border-[color-mix(in_srgb,var(--tone)_55%,transparent)]",
              alert
                ? "bg-[linear-gradient(135deg,color-mix(in_srgb,var(--tone)_24%,var(--bg-surface)),color-mix(in_srgb,var(--tone)_8%,var(--bg-surface)))]"
                : "bg-[linear-gradient(135deg,color-mix(in_srgb,var(--tone)_13%,var(--bg-surface)),var(--bg-surface)_70%)]",
              on && "ring-2 ring-[color-mix(in_srgb,var(--tone)_60%,transparent)]"
            )}
          >
            <span className="absolute inset-y-0 left-0 w-1 bg-[color:var(--tone)]" aria-hidden />
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium leading-snug text-text-tertiary">{t.label}</div>
                {n != null ? (
                  <div
                    className={clsx(
                      "mt-1 text-2xl font-semibold tabular-nums tracking-tight",
                      alert ? TONED_TEXT : "text-text-primary"
                    )}
                  >
                    {n}
                  </div>
                ) : (
                  <div className="mt-1.5 h-7 w-12 rounded bg-bg-elevated animate-pulse" aria-hidden />
                )}
              </div>
              <span
                className={clsx(
                  "shrink-0 w-9 h-9 rounded-lg flex items-center justify-center bg-[color-mix(in_srgb,var(--tone)_16%,transparent)]",
                  TONED_TEXT
                )}
                aria-hidden
              >
                <Icon size={18} />
              </span>
            </div>
          </button>
        );
      })}
    </div>
  );
}
