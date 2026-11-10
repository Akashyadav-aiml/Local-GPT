import clsx from "clsx";

import {
  PRIORITY_LABEL,
  STATUS_LABEL,
  type Ticket,
  type TicketPriority,
  type TicketStatus,
} from "@/lib/ticketing";

/** "now", "12m ago", "3h ago", "4d ago", then the date. */
export function ago(ms: number, now = Date.now()): string {
  const m = Math.max(0, Math.floor((now - ms) / 60_000));
  if (m < 1) return "now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** "3 Nov 2026, 14:05". */
export function fullTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** "45s", "12m", "3h 05m", "2d 4h". Negative counts as 0. */
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Local midnight of `now`'s day (epoch ms). */
export function dayStartOf(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// One colour meaning everywhere (tokens only; text mixed toward the primary
// text colour so it stays readable on both themes).
export const TONE = {
  accent:
    "text-text-accent bg-[color-mix(in_srgb,var(--text-accent)_12%,transparent)] border-[color-mix(in_srgb,var(--text-accent)_35%,transparent)]",
  success:
    "text-[color-mix(in_srgb,var(--status-online)_70%,var(--text-primary))] bg-[color-mix(in_srgb,var(--status-online)_12%,transparent)] border-[color-mix(in_srgb,var(--status-online)_35%,transparent)]",
  danger:
    "text-[color-mix(in_srgb,var(--status-offline)_80%,var(--text-primary))] bg-[color-mix(in_srgb,var(--status-offline)_12%,transparent)] border-[color-mix(in_srgb,var(--status-offline)_35%,transparent)]",
  away: "text-text-tertiary bg-[color-mix(in_srgb,var(--status-away)_14%,transparent)] border-[color-mix(in_srgb,var(--status-away)_40%,transparent)]",
  secondary: "text-text-secondary bg-[color-mix(in_srgb,var(--text-primary)_8%,transparent)] border-border-subtle",
  tertiary: "text-text-tertiary bg-[color-mix(in_srgb,var(--text-primary)_6%,transparent)] border-border-subtle",
} as const;
export type Tone = keyof typeof TONE;

// Hover and selected fills for buttons, tabs and rows. A wash of the text
// colour over whatever is underneath, so it shows on both themes: the light
// theme's bg-elevated (#F0F0EE) is almost the same as its surfaces, which made
// hover and the selected tab invisible there.
export const HOVER_WASH = "hover:bg-[color-mix(in_srgb,var(--text-primary)_7%,transparent)]";
export const SELECTED_WASH = "bg-[color-mix(in_srgb,var(--text-primary)_10%,transparent)]";

export const STATUS_TONE: Record<TicketStatus, Tone> = {
  open: "accent",
  waiting_client: "away",
  done: "success",
};
export const PRIORITY_TONE: Record<TicketPriority, Tone> = {
  urgent: "danger",
  high: "accent",
  normal: "secondary",
  low: "tertiary",
};

const PILL = "inline-flex items-center gap-1.5 shrink-0 whitespace-nowrap text-xs font-semibold px-2 py-0.5 rounded-full border";

export function Pill({ tone, children, className }: { tone: Tone; children: React.ReactNode; className?: string }) {
  return (
    <span className={clsx(PILL, TONE[tone], className)}>
      <span className="w-1.5 h-1.5 rounded-full bg-current" aria-hidden />
      {children}
    </span>
  );
}

/** Open · Waiting on client · Done (or "Not a ticket"). */
export function StatusPill({ ticket }: { ticket: Pick<Ticket, "status" | "closeReason"> }) {
  const notTicket = ticket.status === "done" && ticket.closeReason === "not_a_ticket";
  return (
    <Pill tone={notTicket ? "tertiary" : STATUS_TONE[ticket.status]}>
      {notTicket ? "Not a ticket" : STATUS_LABEL[ticket.status]}
    </Pill>
  );
}

export function PriorityPill({ priority }: { priority: TicketPriority }) {
  return <Pill tone={PRIORITY_TONE[priority]}>{PRIORITY_LABEL[priority]}</Pill>;
}
