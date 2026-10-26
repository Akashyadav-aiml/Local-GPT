export function ProjectTags({ tags, className }: { tags: string[]; className?: string }) {
  if (tags.length === 0) return null;
  return (
    <ul className={`flex flex-wrap gap-1.5 ${className ?? ""}`} aria-label="Modules">
      {tags.map((t) => (
        <li
          key={t}
          className="rounded-md px-2 py-0.5 text-[12px] font-medium bg-[color-mix(in_srgb,var(--text-accent)_14%,transparent)] text-text-accent"
        >
          {t}
        </li>
      ))}
    </ul>
  );
}
