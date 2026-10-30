import clsx from "clsx";

import { ROLE_PILL_CLASS } from "@/components/employees/RolePill";
import type { TagColor } from "@/lib/ticketing";

/** A Group tag's name in its colour (the chat-tag palette). */
export function TagPill({ tag, className }: { tag: { name: string; color: TagColor }; className?: string }) {
  return (
    <span
      className={clsx(
        "inline-block max-w-full truncate align-middle text-xs font-medium px-2 py-0.5 rounded-full border",
        ROLE_PILL_CLASS[tag.color],
        className
      )}
      title={tag.name}
    >
      {tag.name}
    </span>
  );
}
