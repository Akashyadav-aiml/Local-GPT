import clsx from "clsx";

import type { Ticket } from "@/lib/ticketing";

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

export function fullTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** Open (green) · Done · Not a ticket. */
export function StatusPill({ ticket }: { ticket: Pick<Ticket, "status" | "closeReason"> }) {
  const open = ticket.status === "open";
  const label = open ? "Open" : ticket.closeReason === "not_a_ticket" ? "Not a ticket" : "Done";
  return (
    <span
      className={clsx(
        "inline-flex items-center gap-1.5 shrink-0 text-xs font-semibold px-2 py-0.5 rounded-full border",
        open
          ? "bg-green-500/15 text-green-500 border-green-500/40"
          : "bg-bg-elevated text-text-tertiary border-border-subtle"
      )}
    >
      <span className={clsx("w-1.5 h-1.5 rounded-full", open ? "bg-green-500" : "bg-text-tertiary")} aria-hidden />
      {label}
    </span>
  );
}
