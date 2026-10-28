"use client";
import clsx from "clsx";
import { RotateCcw, Search, Trash2 } from "lucide-react";
import { secondaryButton } from "./Modal";

/**
 * Shared building blocks for the Credentials section, so every page carries
 * the same header, stat strip, section titles and empty states. Weight stays
 * at 600 (design-system ceiling); emphasis comes from size and colour.
 */

export type Stat = { label: string; value: React.ReactNode; accent?: boolean };

export function PageHeader({
  eyebrow,
  title,
  badge,
  subtitle,
  leading,
  actions,
  stats,
  children,
}: {
  eyebrow: string;
  title: React.ReactNode;
  badge?: React.ReactNode;
  subtitle?: React.ReactNode;
  leading?: React.ReactNode;
  actions?: React.ReactNode;
  stats?: Stat[];
  children?: React.ReactNode;
}) {
  return (
    <header className="mb-8">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
        <div className="flex min-w-0 items-start gap-4">
          {leading}
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-text-accent">{eyebrow}</p>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
              <h1 className="min-w-0 text-3xl md:text-[2.5rem] font-semibold leading-[1.1] tracking-[-0.02em] text-text-primary break-words">
                {title}
              </h1>
              {badge}
            </div>
            {subtitle && <p className="mt-2 max-w-2xl text-[15px] text-text-tertiary">{subtitle}</p>}
            {children}
          </div>
        </div>
        {actions && <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">{actions}</div>}
      </div>
      {stats && stats.length > 0 && <StatStrip stats={stats} />}
    </header>
  );
}

/** Big numerals in one bordered block; the 1px gaps draw the dividers. */
export function StatStrip({ stats }: { stats: Stat[] }) {
  return (
    <dl
      className="mt-6 grid gap-px overflow-hidden rounded-2xl border border-border-subtle bg-[var(--border-subtle)]"
      style={{ gridTemplateColumns: `repeat(${stats.length}, minmax(0, 1fr))` }}
    >
      {stats.map((s) => (
        <div key={s.label} className="min-w-0 bg-bg-surface px-3.5 py-3.5 sm:px-5 sm:py-4">
          <dt className="text-[10px] font-semibold uppercase leading-tight tracking-[0.12em] text-text-tertiary sm:text-[11px] sm:tracking-[0.16em]">
            {s.label}
          </dt>
          <dd
            className={clsx(
              "mt-2 truncate text-2xl font-semibold leading-none tabular-nums tracking-tight sm:text-[2.25rem]",
              s.accent ? "text-text-accent" : "text-text-primary",
            )}
          >
            {s.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function SectionTitle({
  title,
  count,
  trailing,
}: {
  title: string;
  count?: number;
  trailing?: React.ReactNode;
}) {
  return (
    <div className="mb-4 flex items-center gap-3">
      <h2 className="text-[13px] font-semibold uppercase tracking-[0.16em] text-text-secondary">{title}</h2>
      {count !== undefined && <CountChip>{count}</CountChip>}
      <span aria-hidden className="h-px flex-1 bg-[var(--border-subtle)]" />
      {trailing}
    </div>
  );
}

export function CountChip({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex min-w-[1.5rem] justify-center rounded-md border border-border-subtle bg-bg-elevated px-1.5 py-0.5 text-xs font-semibold tabular-nums text-text-primary">
      {children}
    </span>
  );
}

/** Two-letter tile standing in for a client logo. */
export function ProjectMonogram({ name, size = "md" }: { name: string; size?: "md" | "lg" }) {
  return (
    <span
      aria-hidden
      className={clsx(
        "inline-flex shrink-0 items-center justify-center rounded-xl border border-border-subtle bg-bg-elevated font-semibold tracking-tight text-text-primary transition-colors duration-200 group-hover:bg-bg-base",
        size === "lg" ? "h-14 w-14 text-xl" : "h-11 w-11 text-base",
      )}
    >
      {initials(name)}
    </span>
  );
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  if (words.length === 0) return "?";
  const letters = words.length === 1 ? [...words[0]].slice(0, 2) : [[...words[0]][0], [...words[1]][0]];
  return letters.join("").toUpperCase();
}

export function StatusPill({ inactive }: { inactive: boolean }) {
  return (
    <span
      className={clsx(
        "inline-flex items-center gap-1.5 rounded-full border border-border-subtle px-2.5 py-0.5 text-xs font-semibold tracking-normal",
        inactive ? "text-text-tertiary" : "text-text-secondary",
      )}
    >
      <span
        aria-hidden
        className={clsx("h-1.5 w-1.5 rounded-full", inactive ? "bg-[var(--text-disabled)]" : "bg-status-online")}
      />
      {inactive ? "Inactive" : "Active"}
    </span>
  );
}

export function SearchField({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <label className="flex h-10 flex-1 items-center gap-2 rounded-lg border border-border-subtle bg-bg-surface px-3 transition-colors focus-within:border-[color-mix(in_srgb,var(--text-accent)_55%,transparent)] sm:w-72 sm:flex-none">
      <Search size={15} className="shrink-0 text-text-tertiary" aria-hidden />
      <input
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="min-w-0 flex-1 bg-transparent text-sm text-text-primary outline-none focus-visible:shadow-none placeholder:text-text-disabled"
      />
    </label>
  );
}

/** Empty, error and no-access states. */
export function Panel({
  icon,
  title,
  body,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  body?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border-subtle bg-bg-surface px-6 py-12 text-center">
      <span
        aria-hidden
        className="mb-2 inline-flex h-12 w-12 items-center justify-center rounded-xl border border-border-subtle bg-bg-elevated text-text-secondary"
      >
        {icon}
      </span>
      <p className="text-lg font-semibold tracking-tight text-text-primary">{title}</p>
      {body && <p className="max-w-md text-sm text-text-tertiary break-words">{body}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

/** "Recently deleted" style disclosure heading. */
export function DisclosureTitle({
  title,
  count,
  open,
  onToggle,
}: {
  title: string;
  count: number;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      className="group flex w-full items-center gap-3 text-left"
    >
      <span className="text-[13px] font-semibold uppercase tracking-[0.16em] text-text-tertiary transition-colors group-hover:text-text-primary">
        {title}
      </span>
      <CountChip>{count}</CountChip>
      <span aria-hidden className="h-px flex-1 bg-[var(--border-subtle)]" />
      <span className="text-xs font-semibold text-text-tertiary transition-colors group-hover:text-text-primary">
        {open ? "Hide" : "Show"}
      </span>
    </button>
  );
}

/** One soft-deleted item with its Restore button. */
export function DeletedRow({ title, meta, onRestore }: { title: string; meta: string; onRestore: () => void }) {
  return (
    <li className="flex items-center gap-4 rounded-2xl border border-dashed border-border-subtle bg-bg-surface px-4 py-3.5">
      <span
        aria-hidden
        className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border-subtle bg-bg-base text-text-disabled"
      >
        <Trash2 size={16} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-semibold text-text-secondary">{title}</p>
        <p className="text-xs text-text-tertiary">{meta}</p>
      </div>
      <button type="button" onClick={onRestore} aria-label={`Restore ${title}`} className={secondaryButton}>
        <RotateCcw size={14} aria-hidden /> Restore
      </button>
    </li>
  );
}
