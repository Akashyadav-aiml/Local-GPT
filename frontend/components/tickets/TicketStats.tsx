import clsx from "clsx";
import { AlarmClock, CheckCircle2, Hourglass, Inbox } from "lucide-react";

import type { TicketSummary, TicketTab } from "@/lib/ticketing";

type Tile = {
  label: string;
  value: (s: TicketSummary) => string;
  icon: typeof Inbox;
  /** The list that shows exactly these tickets (Done = closed today). */
  tab: TicketTab;
  /** Highlights the tile when it needs attention. */
  alert?: (s: TicketSummary) => boolean;
};

const TILES: Tile[] = [
  { label: "Open now", value: (s) => String(s.openNow), icon: Inbox, tab: "open" },
  { label: "Past SLA", value: (s) => String(s.pastSla), icon: AlarmClock, tab: "overdue", alert: (s) => s.pastSla > 0 },
  { label: "Waiting on client", value: (s) => String(s.waiting), icon: Hourglass, tab: "waiting" },
  { label: "Closed today", value: (s) => String(s.closedToday), icon: CheckCircle2, tab: "done" },
];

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
        const alert = summary != null && t.alert?.(summary);
        const on = active === t.tab;
        return (
          <button
            key={t.label}
            type="button"
            onClick={() => onPick(t.tab)}
            aria-pressed={on}
            title={`Show ${t.label.toLowerCase()}`}
            className={clsx(
              "rounded-xl border px-4 py-3 min-w-0 text-left transition-colors",
              alert
                ? "bg-[color-mix(in_srgb,var(--status-offline)_8%,var(--bg-surface))] border-[color-mix(in_srgb,var(--status-offline)_35%,transparent)] hover:bg-[color-mix(in_srgb,var(--status-offline)_12%,var(--bg-surface))]"
                : "bg-bg-surface border-border-subtle hover:bg-[color-mix(in_srgb,var(--text-primary)_5%,var(--bg-surface))]",
              on && "ring-2 ring-text-accent/60"
            )}
          >
            <div className="flex items-start gap-2 text-xs text-text-tertiary">
              <Icon
                size={14}
                className={clsx(
                  "shrink-0 mt-px",
                  alert && "text-[color-mix(in_srgb,var(--status-offline)_80%,var(--text-primary))]"
                )}
                aria-hidden
              />
              <span className="leading-snug">{t.label}</span>
            </div>
            {summary ? (
              <div
                className={clsx(
                  "mt-1.5 text-2xl font-semibold tabular-nums tracking-tight",
                  alert ? "text-[color-mix(in_srgb,var(--status-offline)_80%,var(--text-primary))]" : "text-text-primary"
                )}
              >
                {t.value(summary)}
              </div>
            ) : (
              <div className="mt-2 h-7 w-12 rounded bg-bg-elevated animate-pulse" aria-hidden />
            )}
          </button>
        );
      })}
    </div>
  );
}
