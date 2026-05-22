import clsx from "clsx";
import type { LucideIcon } from "lucide-react";

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={clsx(
        "flex flex-col items-center justify-center text-center px-6 py-12 bg-bg-surface border border-border-subtle rounded-xl",
        className,
      )}
    >
      <div className="w-14 h-14 rounded-full bg-bg-elevated flex items-center justify-center mb-4">
        <Icon size={24} className="text-text-tertiary" strokeWidth={1.5} />
      </div>
      <h3 className="text-base font-semibold text-text-primary mb-1">{title}</h3>
      {description && (
        <p className="text-sm text-text-tertiary max-w-sm">{description}</p>
      )}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}
