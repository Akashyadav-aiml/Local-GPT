"use client";

/**
 * WhatsApp-style chips under the chat search: All, Unread, Groups, then the
 * user's own lists and "+" to make one. Counts are unread chats, as in
 * WhatsApp (Groups counts groups with unread messages).
 *
 * A list chip selects on a tap. A double tap (or double-click) shows a pencil
 * on it, and the pencil opens the edit dialog; right-click opens it directly.
 * Double taps are detected from click timing because mobile browsers don't
 * reliably send dblclick.
 */

import { useRef, useState } from "react";
import { Pencil, Plus } from "lucide-react";
import clsx from "clsx";

import type { ChatList } from "@/lib/chat-lists";

const DOUBLE_TAP_MS = 350;

export type ChipFilter = { kind: "all" } | { kind: "unread" } | { kind: "groups" } | { kind: "list"; id: number };

const chip =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[14px] font-semibold transition-colors";
const idle = "border-wa-divider text-wa-text-muted hover:bg-wa-hover hover:text-wa-text";
const active =
  "border-transparent bg-[color-mix(in_srgb,var(--wa-primary)_20%,transparent)] text-wa-text light:bg-[var(--wa-chip-on-bg)] light:text-[var(--wa-chip-on-fg)]";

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

  // The list chip that was double-tapped and now shows its pencil.
  const [editingId, setEditingId] = useState<number | null>(null);
  const lastTap = useRef<{ id: number; at: number } | null>(null);

  function tapList(l: ChatList) {
    const now = Date.now();
    const prev = lastTap.current;
    lastTap.current = { id: l.id, at: now };
    onChange({ kind: "list", id: l.id });
    if (prev && prev.id === l.id && now - prev.at < DOUBLE_TAP_MS) {
      setEditingId(l.id);
      lastTap.current = null;
    } else if (editingId !== l.id) {
      setEditingId(null);
    }
  }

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
            onClick={() => {
              setEditingId(null);
              onChange({ kind: b.kind });
            }}
            className={clsx(chip, on ? active : idle)}
          >
            {b.label}
            {b.count > 0 && <span className="text-[12px] text-wa-text-muted">{b.count}</span>}
          </button>
        );
      })}
      {lists.map((l) => {
        const on = value.kind === "list" && value.id === l.id;
        const editing = on && editingId === l.id;
        const count = listUnread(l);
        return (
          <span key={l.id} className={clsx(chip, "max-w-[200px]", on ? active : idle, editing && "!pr-1.5")}>
            <button
              type="button"
              aria-pressed={on}
              onClick={() => tapList(l)}
              onContextMenu={(e) => {
                e.preventDefault();
                onEditList(l);
              }}
              title={l.name}
              className="flex min-w-0 items-center gap-1.5"
            >
              <span className="truncate">{l.name}</span>
              {count > 0 && <span className="text-[12px] text-wa-text-muted">{count}</span>}
            </button>
            {editing && (
              <button
                type="button"
                onClick={() => {
                  setEditingId(null);
                  onEditList(l);
                }}
                aria-label={`Edit ${l.name}`}
                title={`Edit ${l.name}`}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-wa-text-muted transition-colors hover:bg-wa-hover hover:text-wa-text"
              >
                <Pencil size={13} />
              </button>
            )}
          </span>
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
