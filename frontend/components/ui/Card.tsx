import clsx from "clsx";

export function Card({
  className,
  children,
  as: As = "div",
  hover = false,
}: {
  className?: string;
  children: React.ReactNode;
  as?: any;
  hover?: boolean;
}) {
  return (
    <As
      className={clsx(
        "bg-bg-surface border border-border-subtle rounded-xl",
        hover && "transition-colors hover:border-text-tertiary/40",
        className,
      )}
    >
      {children}
    </As>
  );
}

export function CardHeader({
  title,
  subtitle,
  right,
  className,
}: {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  right?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={clsx("flex items-start justify-between gap-4 px-5 pt-5 pb-3", className)}>
      <div className="min-w-0">
        <div className="text-base font-semibold text-text-primary tracking-tight truncate">{title}</div>
        {subtitle && <div className="text-xs text-text-tertiary mt-0.5 truncate">{subtitle}</div>}
      </div>
      {right && <div className="shrink-0">{right}</div>}
    </div>
  );
}

export function CardBody({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return <div className={clsx("px-5 pb-5", className)}>{children}</div>;
}
