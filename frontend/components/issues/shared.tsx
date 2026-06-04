import { IssueStatus, ISSUE_STATUS_LABEL } from "@/lib/issues";

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function IssueStatusBadge({ status }: { status: IssueStatus }) {
  // Token-only colors (no hex in components, per design-system rules).
  const cls: Record<IssueStatus, string> = {
    open: "bg-[var(--gold-hover)] text-text-accent border-border-subtle",
    in_progress: "bg-bg-elevated text-text-secondary border-border-subtle",
    solved: "bg-status-online/15 text-status-online border-status-online/30",
  };
  return (
    <span
      className={`inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded-full border whitespace-nowrap ${cls[status]}`}
    >
      {status === "solved" && <span aria-hidden>✅</span>}
      {ISSUE_STATUS_LABEL[status]}
    </span>
  );
}

// Deterministic avatar tint from a name — purely cosmetic, token-based.
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).slice(0, 2);
  return parts.map((p) => p[0]?.toUpperCase() ?? "").join("") || "?";
}
