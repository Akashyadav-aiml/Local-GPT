"use client";

/**
 * Create or edit one of the user's own chat lists: a name plus the chats in
 * it, picked from a searchable checklist. Edit mode also offers Delete.
 */

import { useEffect, useMemo, useState } from "react";
import { Check, Search, Trash2, Users } from "lucide-react";
import clsx from "clsx";

import { Modal, primaryButton, secondaryButton, textInput } from "@/components/credentials/Modal";
import { CHAT_LIST_NAME_MAX, type ChatList } from "@/lib/chat-lists";
import type { Chat } from "@/lib/types";

export function ChatListDialog({
  open,
  list,
  chats,
  onClose,
  onSave,
  onDelete,
}: {
  open: boolean;
  /** null = create a new list. */
  list: ChatList | null;
  chats: Chat[];
  onClose: () => void;
  onSave: (name: string, chatIds: string[]) => Promise<void>;
  onDelete: (list: ChatList) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(list?.name ?? "");
    setSelected(new Set(list?.chatIds ?? []));
    setQuery("");
    setError(null);
    setBusy(false);
  }, [open, list]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...chats]
      .filter((c) => !q || (c.name || c.id).toLowerCase().includes(q))
      .sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id, undefined, { sensitivity: "base" }));
  }, [chats, query]);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function save() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSave(name.trim(), [...selected]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save the list.");
      setBusy(false);
    }
  }

  async function remove() {
    if (!list || busy) return;
    setBusy(true);
    try {
      await onDelete(list);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      title={list ? "Edit list" : "New list"}
      onClose={onClose}
      footer={
        <>
          {list && (
            <button
              type="button"
              onClick={() => void remove()}
              disabled={busy}
              className={clsx(secondaryButton, "mr-auto hover:text-status-offline")}
            >
              <Trash2 size={15} aria-hidden /> Delete list
            </button>
          )}
          <button type="button" onClick={onClose} className={secondaryButton}>
            Cancel
          </button>
          <button type="button" onClick={() => void save()} disabled={busy || !name.trim()} className={primaryButton}>
            {list ? "Save" : "Create list"}
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        className="space-y-4"
      >
        <label className="block">
          <span className="mb-1.5 block text-sm font-medium text-text-secondary">List name</span>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={CHAT_LIST_NAME_MAX}
            placeholder="e.g. VIP clients"
            className={textInput}
          />
        </label>

        <div>
          <div className="mb-1.5 flex items-baseline justify-between">
            <span className="text-sm font-medium text-text-secondary">Chats</span>
            <span className="text-xs text-text-tertiary">{selected.size} selected</span>
          </div>
          <div className="flex items-center gap-2 rounded-lg border border-border-subtle bg-bg-base px-3">
            <Search size={14} className="shrink-0 text-text-tertiary" aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search chats"
              aria-label="Search chats"
              className="min-w-0 flex-1 bg-transparent py-2 text-sm text-text-primary outline-none focus-visible:shadow-none placeholder:text-text-disabled"
            />
          </div>
          <ul className="mt-2 max-h-72 overflow-y-auto rounded-lg border border-border-subtle" aria-label="Chats">
            {shown.length === 0 ? (
              <li className="px-3 py-6 text-center text-sm text-text-tertiary">No chats match.</li>
            ) : (
              shown.map((c) => {
                const on = selected.has(c.id);
                const group = c.isGroup || c.id.endsWith("@g.us");
                return (
                  <li key={c.id}>
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={on}
                      onClick={() => toggle(c.id)}
                      className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm transition-colors hover:bg-bg-elevated"
                    >
                      <span
                        aria-hidden
                        className={clsx(
                          "inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                          on ? "border-transparent bg-text-accent text-bg-base" : "border-border-subtle",
                        )}
                      >
                        {on && <Check size={12} strokeWidth={3} />}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-text-primary">{c.name || c.id}</span>
                      {group && <Users size={14} className="shrink-0 text-text-tertiary" aria-label="Group" />}
                    </button>
                  </li>
                );
              })
            )}
          </ul>
        </div>

        {error && (
          <p role="alert" className="text-sm text-status-offline">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
