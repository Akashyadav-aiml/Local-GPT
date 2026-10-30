"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";

const LINKS = [
  { href: "/ticketing/tags", label: "Group tags" },
  { href: "/ticketing/settings", label: "Settings" },
];

/** The two admin pages of Ticketing, as a segmented switch above each. */
export function TicketingAdminNav() {
  const path = usePathname() || "";
  return (
    <nav aria-label="Ticketing" className="inline-flex p-1 mb-5 rounded-lg bg-bg-surface border border-border-subtle">
      {LINKS.map((l) => {
        const active = path === l.href || path.startsWith(`${l.href}/`);
        return (
          <Link
            key={l.href}
            href={l.href}
            aria-current={active ? "page" : undefined}
            className={clsx(
              "px-3 py-1.5 rounded-md text-sm font-medium transition-colors",
              active ? "bg-bg-elevated text-text-primary" : "text-text-tertiary hover:text-text-primary"
            )}
          >
            {l.label}
          </Link>
        );
      })}
    </nav>
  );
}
