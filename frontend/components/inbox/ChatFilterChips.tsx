"use client";

/**
 * WhatsApp-style chips under the chat search: All, Unread, Groups, then the
 * user's own lists and "+" to make one. Counts are unread chats, as in
 * WhatsApp (Groups counts groups with unread messages). The active custom
 * list shows a pencil to edit it; right-click works too.
 */

import { Pencil, Plus } from "lucide-react";
import clsx from "clsx";

import type { ChatList } from "@/lib/chat-lists";

export type ChipFilter = { kind: "all" } | { kind: "unread" } | { kind: "groups" } | { kind: "list"; id: number };

const chip =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[13px] font-medium transition-colors";
const idle = "border-wa-divider text-wa-text-muted hover:bg-wa-hover hover:text-wa-text";
const active =
  "border-transparent bg-[color-mix(in_srgb,var(--wa-primary)_20%,transparent)] text-wa-text";

export function ChatFilterChips({
  value,
  onChange,
  unreadCount,
  unreadGroupCount,
  lists,
  listUnread,
  onNewList,
  onEditList,
}: {
  value: ChipFilter;
  onChange: (next: ChipFilter) => void;
  unreadCount: number;
  unreadGroupCount: number;
  lists: ChatList[];
  listUnread: (list: ChatList) => number;
  onNewList: () => void;
  onEditList: (list: ChatList) => void;
}) {
  const base: { kind: "all" | "unread" | "groups"; label: string; count: number }[] = [
    { kind: "all", label: "All", count: 0 },
    { kind: "unread", label: "Unread", count: unreadCount },
    { kind: "groups", label: "Groups", count: unreadGroupCount },
  ];

  return (
    <div
      role="toolbar"
      aria-label="Chat filters"
      className="flex items-center gap-2 overflow-x-auto px-3 pb-2 bg-wa-panel border-b border-wa-divider [scrollbar-width:none]"
    >
      {base.map((b) => {
        const on = value.kind === b.kind;
        return (
          <button
            key={b.kind}
            type="button"
            aria-pressed={on}
            onClick={() => onChange({ kind: b.kind })}
            className={clsx(chip, on ? active : idle)}
          >
            {b.label}
            {b.count > 0 && <span className="text-[12px] text-wa-text-muted">{b.count}</span>}
          </button>
        );
      })}
      {lists.map((l) => {
        const on = value.kind === "list" && value.id === l.id;
        const count = listUnread(l);
        return (
          <button
            key={l.id}
            type="button"
            aria-pressed={on}
            onClick={() => (on ? onEditList(l) : onChange({ kind: "list", id: l.id }))}
            onContextMenu={(e) => {
              e.preventDefault();
              onEditList(l);
            }}
            title={on ? `Edit ${l.name}` : l.name}
            className={clsx(chip, "max-w-[180px]", on ? active : idle)}
          >
            <span className="truncate">{l.name}</span>
            {count > 0 && <span className="text-[12px] text-wa-text-muted">{count}</span>}
            {on && <Pencil size={12} className="shrink-0 text-wa-text-muted" aria-hidden />}
          </button>
        );
      })}
      <button
        type="button"
        onClick={onNewList}
        aria-label="New list"
        title="New list"
        className={clsx(chip, idle, "w-8 justify-center px-0")}
      >
        <Plus size={16} />
      </button>
    </div>
  );
}
