const chip =
  "rounded-md border border-border-subtle bg-bg-elevated px-2 py-0.5 text-xs font-semibold text-text-secondary";

/** Module chips. `max` shows the first few and folds the rest into "+N". */
export function ProjectTags({ tags, className, max }: { tags: string[]; className?: string; max?: number }) {
  if (tags.length === 0) return null;
  const shown = max ? tags.slice(0, max) : tags;
  const rest = tags.length - shown.length;
  return (
    <ul className={`flex flex-wrap gap-1.5 ${className ?? ""}`} aria-label="Modules">
      {shown.map((t) => (
        <li key={t} className={chip}>
          {t}
        </li>
      ))}
      {rest > 0 && (
        <li className={`${chip} text-text-tertiary`} title={tags.slice(shown.length).join(", ")}>
          +{rest}
        </li>
      )}
    </ul>
  );
}
