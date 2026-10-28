"use client";

/**
 * Shared header and empty/error panel for the Activity and Access pages.
 * Weight stays at 600 (design-system ceiling); emphasis comes from size and
 * colour.
 */

export function PageHeader({
  eyebrow,
  title,
  subtitle,
  actions,
}: {
  eyebrow: string;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <header className="mb-8 flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="min-w-0">
        <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-text-accent">{eyebrow}</p>
        <h1 className="mt-2 text-3xl md:text-[2.5rem] font-semibold leading-[1.1] tracking-[-0.02em] text-text-primary break-words">
          {title}
        </h1>
        {subtitle && <p className="mt-2 max-w-2xl text-[15px] text-text-tertiary">{subtitle}</p>}
      </div>
      {actions && <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">{actions}</div>}
    </header>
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
