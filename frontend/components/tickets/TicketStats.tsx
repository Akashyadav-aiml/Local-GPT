import clsx from "clsx";
import { AlarmClock, CheckCircle2, Hourglass, Inbox, MessageSquareReply } from "lucide-react";

import { fmtDuration } from "@/components/tickets/TicketBits";
import type { TicketSummary } from "@/lib/ticketing";

type Tile = {
  label: string;
  value: (s: TicketSummary) => string;
  icon: typeof Inbox;
  /** Highlights the tile when it needs attention. */
  alert?: (s: TicketSummary) => boolean;
};

const TILES: Tile[] = [
  { label: "Open now", value: (s) => String(s.openNow), icon: Inbox },
  { label: "Past SLA", value: (s) => String(s.pastSla), icon: AlarmClock, alert: (s) => s.pastSla > 0 },
  { label: "Waiting on client or finance", value: (s) => String(s.waiting), icon: Hourglass },
  {
    label: "Avg time to reply \u201cchecking\u201d (today)",
    value: (s) => (s.avgReplyMs == null ? "—" : fmtDuration(s.avgReplyMs)),
    icon: MessageSquareReply,
  },
  { label: "Closed today", value: (s) => String(s.closedToday), icon: CheckCircle2 },
];

/** The five headline numbers from /tickets/summary. */
export function TicketStats({ summary }: { summary: TicketSummary | null }) {
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
      {TILES.map((t, i) => {
        const Icon = t.icon;
        const alert = summary != null && t.alert?.(summary);
        return (
          <div
            key={t.label}
            className={clsx(
              "rounded-xl border px-4 py-3 min-w-0",
              i === TILES.length - 1 && "col-span-2 sm:col-span-1",
              alert
                ? "bg-[color-mix(in_srgb,var(--status-offline)_8%,var(--bg-surface))] border-[color-mix(in_srgb,var(--status-offline)_35%,transparent)]"
                : "bg-bg-surface border-border-subtle"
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
          </div>
        );
      })}
    </div>
  );
}
