import type { EmployeeRoleColor } from "@/lib/types";

// Class maps live here, not in lib/: tailwind.config.js scans only app/ and
// components/, so classes written under lib/ are never generated.

/**
 * Pill colours per role colour. Tailwind palette classes (as the yellow/
 * purple/pink tag pills use): the theme's own tokens are `var(--…)` colours,
 * which Tailwind 3 can't give an opacity modifier, and it has no
 * status-error/status-warning token at all.
 */
export const ROLE_PILL_CLASS: Record<EmployeeRoleColor, string> = {
  gray: "bg-bg-elevated text-text-tertiary border-border-subtle",
  red: "bg-red-500/15 text-red-500 border-red-500/40",
  orange: "bg-orange-500/15 text-orange-500 border-orange-500/40",
  yellow: "bg-yellow-500/15 text-yellow-500 border-yellow-500/40",
  green: "bg-green-500/15 text-green-500 border-green-500/40",
  blue: "bg-blue-500/15 text-blue-500 border-blue-500/40",
  purple: "bg-purple-500/15 text-purple-500 border-purple-500/40",
  pink: "bg-pink-500/15 text-pink-500 border-pink-500/40",
};

/** A role without a colour: neutral dark badge. */
export const ROLE_PILL_NEUTRAL = "bg-bg-elevated text-text-secondary border-border-subtle";

/** Solid swatch per colour for the colour picker. */
export const ROLE_SWATCH: Record<EmployeeRoleColor, string> = {
  gray: "bg-text-tertiary",
  red: "bg-red-500",
  orange: "bg-orange-500",
  yellow: "bg-yellow-500",
  green: "bg-green-500",
  blue: "bg-blue-500",
  purple: "bg-purple-500",
  pink: "bg-pink-500",
};

/** Role badge, shaped like the Employees status pill. `—` when unassigned. */
export function RolePill({ name, color }: { name: string | null; color: EmployeeRoleColor | null }) {
  if (!name) return <span className="text-text-disabled">—</span>;
  const cls = color ? ROLE_PILL_CLASS[color] : ROLE_PILL_NEUTRAL;
  return (
    <span
      className={`inline-block max-w-[160px] truncate align-middle text-xs font-medium px-2 py-0.5 rounded-full border ${cls}`}
      title={name}
    >
      {name}
    </span>
  );
}
